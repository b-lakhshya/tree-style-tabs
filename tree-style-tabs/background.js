// Maintains the parent/child relationships between tabs.
// Live state (keyed by tab id) lives in chrome.storage.session:
//   parents:   { [tabId]: parentTabId }
//   collapsed: { [tabId]: true }
// Because tab ids change when Chrome restarts, a durable snapshot keyed by
// URL + position is kept in chrome.storage.local and re-matched on startup.

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

const SNAP_KEY = "snapshot";
const tabUrl = (t) => t.url || t.pendingUrl || "";

let queue = Promise.resolve();
// Every parent link that disappears, and the events that can wipe or rebuild them, are logged with
// a reason (last 200 entries in chrome.storage.local "parentLog"). Only tab ids, counts and
// timestamps are recorded, never URLs or titles.
let logBuf = [];
let logTimer;
function logEvent(why, info) {
  logBuf.push({ at: new Date().toISOString(), why, ...info });
  clearTimeout(logTimer);
  logTimer = setTimeout(async () => {
    const { parentLog = [] } = await chrome.storage.local.get("parentLog");
    const next = parentLog.concat(logBuf).slice(-200);
    logBuf = [];
    chrome.storage.local.set({ parentLog: next });
  }, 300);
}
function mutate(fn, why = "unknown") {
  queue = queue.then(async () => {
    const { parents = {} } = await chrome.storage.session.get("parents");
    const before = { ...parents };
    const changed = await fn(parents);
    const lost = Object.entries(before).filter(([k, v]) => parents[k] !== v).map(([k, v]) => `${k}->${v}${parents[k] != null ? ` (now ${parents[k]})` : ""}`);
    if (lost.length) logEvent(why, { lost });
    if (changed !== false) await chrome.storage.session.set({ parents });
  }).catch(console.error);
  return queue;
}

function detach(parents, tabId) {
  for (const [child, p] of Object.entries(parents)) if (p === tabId) delete parents[child];
  delete parents[tabId];
}

// ---------- live tracking ----------
// Ctrl+T / "new tab" buttons give the new tab an opener, but those should be top-level.
// Browser-internal pages (new tab, settings, extensions, history, ...) are never nested under the
// tab you were on when you opened them.
const isNewTabUrl = (u) => /^(chrome|chrome-search|chrome-untrusted):\/\//.test(u || "");
const isNewTabPage = (t) => isNewTabUrl(t.pendingUrl || t.url);

// ---------- reopening closed tabs restores their place in the tree ----------
// Closed tabs are remembered (url, parent, children) in session storage. When a tab with the
// same url appears without an opener (Ctrl+Shift+T), it takes over the closed tab's relations.
// Tab ids are not kept by Chrome, so the removed tab's url comes from a cache.
const urls = {};
const awaiting = new Set(); // new opener-less tabs whose url wasn't known yet
let urlTimer;
const ready = (async () => {
  Object.assign(urls, (await chrome.storage.session.get("urls")).urls || {});
  for (const t of await chrome.tabs.query({})) if (tabUrl(t)) urls[t.id] = tabUrl(t);
})();
function persistUrls() {
  clearTimeout(urlTimer);
  urlTimer = setTimeout(() => chrome.storage.session.set({ urls }), 300);
}
function trackUrl(tab) {
  const u = tabUrl(tab);
  if (u) ready.then(() => { if (urls[tab.id] !== u) { urls[tab.id] = u; persistUrls(); } });
}

async function resolveLive(oldId, tab, idMap) {
  if (oldId == null) return null;
  const id = idMap[oldId] ?? oldId;
  const t = await chrome.tabs.get(id).catch(() => null);
  return t && t.windowId === tab.windowId && !t.pinned ? id : null;
}

async function restoreFromClosed(parents, tab, url) {
  if (tab.pinned) return false;
  const { closed = [], idMap = {}, orphans = {} } = await chrome.storage.session.get(["closed", "idMap", "orphans"]);
  const i = closed.map((c) => c.url).lastIndexOf(url);
  if (i < 0) return false;
  const [rec] = closed.splice(i, 1);
  idMap[rec.oldId] = tab.id;

  // Parent (it may itself have been reopened with a new id).
  const parent = await resolveLive(rec.parentId, tab, idMap);
  if (parent != null && parent !== tab.id) parents[tab.id] = parent;
  else if (rec.parentId != null) orphans[tab.id] = rec.parentId; // parent not back yet

  // Children that were reparented to the grandparent when this tab closed.
  for (const c of rec.children) {
    const n = await resolveLive(c, tab, idMap);
    const cur = parents[n];
    if (n != null && n !== tab.id && (cur === rec.grand || (cur === undefined && rec.grand == null))) parents[n] = tab.id;
  }
  // Tabs reopened earlier that were waiting for this one to come back.
  for (const [child, oldParent] of Object.entries(orphans)) {
    if (Number(oldParent) !== rec.oldId) continue;
    if (await chrome.tabs.get(Number(child)).catch(() => null)) parents[Number(child)] = tab.id;
    delete orphans[child];
  }
  const keys = Object.keys(orphans);
  for (const k of keys.slice(0, Math.max(0, keys.length - 100))) delete orphans[k];
  await chrome.storage.session.set({ closed, idMap, orphans });
  return true;
}

// New children go directly under their parent, so the newest child is the first child.
async function placeAfter(tabId, parent) {
  try {
    const [t, p] = await Promise.all([chrome.tabs.get(tabId), chrome.tabs.get(parent.id)]);
    if (t.windowId !== p.windowId || t.pinned) return;
    const index = t.index < p.index ? p.index : p.index + 1;
    if (index !== t.index) await chrome.tabs.move(tabId, { index });
  } catch (err) {
    console.error(err);
  }
}

chrome.tabs.onCreated.addListener((tab) => {
  scheduleSave();
  trackUrl(tab);
  if (isNewTabPage(tab)) return;
  if (tab.openerTabId == null) {
    const url = tabUrl(tab);
    if (url) mutate((parents) => restoreFromClosed(parents, tab, url), "reopen-closed");
    else awaiting.add(tab.id);
    return;
  }
  // A tab with an opener is NOT nested here: Chrome also sets the opener for links opened from
  // other apps. Nesting happens in onCreatedNavigationTarget below, which only fires for
  // navigations that started inside a page.
});

chrome.webNavigation.onCreatedNavigationTarget.addListener((d) => {
  mutate(async (parents) => {
    const [tab, opener] = await Promise.all([
      chrome.tabs.get(d.tabId).catch(() => null),
      chrome.tabs.get(d.sourceTabId).catch(() => null),
    ]);
    if (!tab || !opener || tab.windowId !== opener.windowId || tab.pinned || opener.pinned) return false;
    if (isNewTabUrl(d.url) || isNewTabPage(tab)) return false;
    parents[tab.id] = opener.id;
    await placeAfter(tab.id, opener);
  }, "link-opened");
});

chrome.tabs.onRemoved.addListener((tabId, info) => {
  // On browser/window shutdown keep the snapshot intact.
  if (info.isWindowClosing) return;
  mutate(async (parents) => {
    await ready;
    const url = urls[tabId];
    delete urls[tabId];
    persistUrls();
    const grand = parents[tabId];
    const children = [];
    for (const [child, p] of Object.entries(parents)) {
      if (p === tabId) {
        children.push(Number(child));
        if (grand != null) parents[child] = grand;
        else delete parents[child];
      }
    }
    delete parents[tabId];
    if (url && !isNewTabUrl(url)) {
      const { closed = [] } = await chrome.storage.session.get("closed");
      closed.push({ oldId: tabId, url, parentId: grand, grand, children });
      await chrome.storage.session.set({ closed: closed.slice(-50) });
    }
  }, `closed tab ${tabId}`);
  chrome.storage.session.get("collapsed").then(({ collapsed = {} }) => {
    if (collapsed[tabId]) {
      delete collapsed[tabId];
      chrome.storage.session.set({ collapsed });
    }
  });
  scheduleSave();
});

// Tabs being moved to a new window together keep their relations to each other; only links to
// tabs left behind are cut. (A plain detach drops every relation of the tab.)
const keepTogether = new Set();
chrome.tabs.onDetached.addListener((tabId) => {
  mutate((parents) => {
    if (!keepTogether.has(tabId)) return detach(parents, tabId);
    if (!keepTogether.has(parents[tabId])) delete parents[tabId];
    for (const [child, p] of Object.entries(parents)) if (p === tabId && !keepTogether.has(Number(child))) delete parents[child];
  }, `detached tab ${tabId}`);
});

// Chrome occasionally swaps a tab for a new one with a different id (prerender, instant). Carry the
// relations, collapsed state and url cache over to the new id.
chrome.tabs.onReplaced.addListener((addedId, removedId) => {
  mutate((parents) => {
    for (const [k, v] of Object.entries(parents)) if (v === removedId) parents[k] = addedId;
    if (parents[removedId] != null) { parents[addedId] = parents[removedId]; delete parents[removedId]; }
  }, `replaced ${removedId}->${addedId}`);
  chrome.storage.session.get("collapsed").then(({ collapsed = {} }) => {
    if (collapsed[removedId]) { delete collapsed[removedId]; collapsed[addedId] = true; chrome.storage.session.set({ collapsed }); }
  });
  ready.then(() => { if (urls[removedId]) { urls[addedId] = urls[removedId]; delete urls[removedId]; persistUrls(); } });
  scheduleSave();
});

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.pinned) mutate((parents) => detach(parents, tabId), "pinned");
  if (info.url) {
    scheduleSave();
    trackUrl(tab);
    if (awaiting.delete(tabId) && !isNewTabUrl(info.url)) mutate((parents) => restoreFromClosed(parents, tab, info.url), "reopen-closed-late");
  }
});
chrome.tabs.onMoved.addListener(scheduleSave);
chrome.tabs.onAttached.addListener(scheduleSave);
chrome.storage.onChanged.addListener((c, area) => { if (area === "session" && (c.parents || c.collapsed)) scheduleSave(); });

// The side panel's "new child tab" button asks for an explicit parent.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "keepTree" && Array.isArray(msg.ids)) {
    const ids = msg.ids.filter(Number.isInteger).slice(0, 500);
    ids.forEach((id) => keepTogether.add(id));
    setTimeout(() => ids.forEach((id) => keepTogether.delete(id)), 5000);
  }
  if (msg?.type === "log" && typeof msg.why === "string") logEvent(`panel:${msg.why.slice(0, 40)}`, { info: msg.info ?? null });
  if (msg?.type === "duplicate" && Number.isInteger(msg.tabId)) {
    // The copy joins the original's level: same parent (or top level).
    chrome.tabs.duplicate(msg.tabId).then((copy) => {
      if (!copy) return;
      mutate((parents) => {
        const p = parents[msg.tabId];
        if (p != null) parents[copy.id] = p; else delete parents[copy.id];
      }, "duplicate");
    }).catch(console.error);
  }
  if (msg?.type === "setParent") {
    mutate(async (parents) => {
      parents[msg.tabId] = msg.parentId;
      const parent = await chrome.tabs.get(msg.parentId).catch(() => null);
      if (parent) await placeAfter(msg.tabId, parent);
    }, "setParent");
  }
});

// Keyboard shortcut: a user gesture, so Chrome lets us open the panel.
chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "open-tree" && tab) chrome.sidePanel.open({ windowId: tab.windowId }).catch(console.error);
});

// ---------- snapshot (persisted across restarts) ----------
let restoring = false;
let saveTimer;
let lastSnapshot = "";
let lastLinkCount = 0;

function scheduleSave() {
  if (restoring) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveSnapshot, 500);
}

function groupByWindow(tabs) {
  const byWin = new Map();
  for (const t of [...tabs].sort((a, b) => a.index - b.index)) {
    if (!byWin.has(t.windowId)) byWin.set(t.windowId, []);
    byWin.get(t.windowId).push(t);
  }
  return [...byWin.values()];
}

async function saveSnapshot() {
  if (restoring) return;
  const [{ parents = {}, collapsed = {} }, tabs] = await Promise.all([
    chrome.storage.session.get(["parents", "collapsed"]),
    chrome.tabs.query({ windowType: "normal" }),
  ]);
  if (!tabs.length) return;
  const windows = groupByWindow(tabs).map((list) => {
    const idx = new Map(list.map((t, i) => [t.id, i]));
    return list.map((t) => ({
      url: tabUrl(t),
      parent: idx.get(parents[t.id]) ?? -1,
      collapsed: !!collapsed[t.id],
    }));
  });
  const json = JSON.stringify(windows);
  if (json === lastSnapshot) return;
  const linkCount = windows.reduce((n, w) => n + w.filter((e) => e.parent >= 0).length, 0);
  if (linkCount < lastLinkCount) logEvent("snapshot-fewer-links", { from: lastLinkCount, to: linkCount, tabs: tabs.length });
  lastLinkCount = linkCount; // nothing changed since the last save
  lastSnapshot = json;
  // Keep the last snapshot that had any nesting. If a save with no nesting at all replaces one that
  // had some (e.g. session storage was wiped by an update), restore can still fall back to it.
  const hasLinks = (w) => w.some((l) => l.some((e) => e.parent >= 0));
  const { [SNAP_KEY]: prev } = await chrome.storage.local.get(SNAP_KEY);
  const keep = prev && hasLinks(prev) && !hasLinks(windows) ? { [SNAP_KEY + "Backup"]: prev } : {};
  if (hasLinks(windows)) keep[SNAP_KEY + "Backup"] = null;
  if (keep[SNAP_KEY + "Backup"] === null) await chrome.storage.local.remove(SNAP_KEY + "Backup");
  else if (Object.keys(keep).length) await chrome.storage.local.set(keep);
  await chrome.storage.local.set({ [SNAP_KEY]: windows });
}

function overlap(entries, list) {
  const counts = new Map();
  for (const e of entries) counts.set(e.url, (counts.get(e.url) || 0) + 1);
  let score = 0;
  for (const t of list) {
    const c = counts.get(tabUrl(t));
    if (c > 0) { score++; counts.set(tabUrl(t), c - 1); }
  }
  return score;
}

async function reconcile() {
  try {
    const stored = await chrome.storage.local.get([SNAP_KEY, SNAP_KEY + "Backup"]);
    const hasLinks = (w) => w.some((l) => l.some((e) => e.parent >= 0));
    let saved = stored[SNAP_KEY] || [];
    let source = "main";
    if (!hasLinks(saved) && stored[SNAP_KEY + "Backup"]) { saved = stored[SNAP_KEY + "Backup"]; source = "backup"; }
    const savedLinks = saved.reduce((n, w) => n + w.filter((e) => e.parent >= 0).length, 0);
    let unmatched = 0;
    const tabs = await chrome.tabs.query({ windowType: "normal" });
    const pinned = new Set(tabs.filter((t) => t.pinned).map((t) => t.id));
    const restoredParents = {};
    const restoredCollapsed = {};
    const usedWindows = new Set();

    for (const list of groupByWindow(tabs)) {
      // Pick the saved window that best matches this window's URLs.
      let best = -1, bestScore = 0;
      saved.forEach((entries, si) => {
        if (usedWindows.has(si)) return;
        const score = overlap(entries, list);
        if (score > bestScore) { best = si; bestScore = score; }
      });
      if (best < 0) continue;
      usedWindows.add(best);
      const entries = saved[best];

      // Match tabs to saved entries: same URL, nearest position.
      const used = new Set();
      const matched = new Map(); // saved index -> current tab id
      list.forEach((t, i) => {
        let pick = -1, dist = Infinity;
        entries.forEach((e, j) => {
          if (!used.has(j) && e.url === tabUrl(t) && Math.abs(j - i) < dist) { pick = j; dist = Math.abs(j - i); }
        });
        if (pick >= 0) { used.add(pick); matched.set(pick, t.id); }
      });

      unmatched += list.length - matched.size;
      for (const [j, id] of matched) {
        const e = entries[j];
        const parentId = e.parent >= 0 ? matched.get(e.parent) : null;
        if (parentId != null && !pinned.has(id) && !pinned.has(parentId)) restoredParents[id] = parentId;
        if (e.collapsed) restoredCollapsed[id] = true;
      }
    }

    logEvent("restore", { source, savedWindows: saved.length, savedLinks, restoredLinks: Object.keys(restoredParents).length, collapsed: Object.keys(restoredCollapsed).length, tabsNow: tabs.length, unmatched, usedWindows: usedWindows.size });
    // Live changes made while restoring win over restored data.
    await mutate((parents) => {
      for (const [k, v] of Object.entries(restoredParents)) if (parents[k] === undefined) parents[k] = v;
    }, "restore");
    const { collapsed = {} } = await chrome.storage.session.get("collapsed");
    await chrome.storage.session.set({ collapsed: { ...restoredCollapsed, ...collapsed } });
  } catch (err) {
    console.error("restore failed", err);
    logEvent("restore-failed", { error: String(err) });
  } finally {
    restoring = false;
    await chrome.storage.session.set({ restoring: false });
    saveSnapshot();
  }
}

// Wait until Chrome has finished reopening tabs (tab count stable), then reconcile.
async function startRestore() {
  if (restoring) return;
  restoring = true;
  await chrome.storage.session.set({ restoring: true });
  const t0 = Date.now();
  let last = -1, stable = 0;
  const poll = async () => {
    const n = (await chrome.tabs.query({})).length;
    stable = n === last ? stable + 1 : 0;
    last = n;
    if ((n > 0 && stable >= 3) || Date.now() - t0 > 20000) return reconcile();
    setTimeout(poll, 500);
  };
  poll();
}

chrome.runtime.onStartup.addListener(() => { logEvent("browser-startup", { version: chrome.runtime.getManifest().version }); startRestore(); });
// Extension (re)load wipes session storage but tabs keep their ids; re-matching is harmless.
chrome.runtime.onInstalled.addListener((d) => {
  logEvent("installed", { reason: d.reason, from: d.previousVersion, to: chrome.runtime.getManifest().version });
  startRestore();
});
// If the worker was killed mid-restore, resume.
chrome.storage.session.get("restoring").then((r) => { if (r.restoring) startRestore(); });
