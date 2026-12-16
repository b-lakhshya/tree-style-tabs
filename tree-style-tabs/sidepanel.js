const $tree = document.getElementById("tree");
const $pinned = document.getElementById("pinned");
const $search = document.getElementById("search");
const css = (name) => parseInt(getComputedStyle(document.documentElement).getPropertyValue(name), 10);
const INDENT = css("--indent");
const PAD = css("--pad");

const GROUP_COLORS = {
  grey: "#dadce0", blue: "#8ab4f8", red: "#f28b82", yellow: "#fdd663", green: "#81c995",
  pink: "#ff8bcb", purple: "#d7aefb", cyan: "#78d9ec", orange: "#fcad70",
};

let windowId;
let tabs = [];          // tabs in this window, by index
let groups = new Map(); // groupId -> tab group
let parents = {};       // tabId -> parentId
let collapsed = {};     // tabId -> true
let dragIds = [];       // tab ids being dragged (the whole selection, or just the grabbed row)
let editing = false;        // inline group-title editor is open
let pendingEditGroup = null; // start renaming this group once it renders
let selected = new Set();    // multi-selected tab ids
let anchor = null;           // last clicked tab, for shift-range selection
let visibleOrder = [];       // tab ids in on-screen order
let lastById = new Map();    // tab id -> tree node from the last render
let prevActive = { id: null, at: 0 }; // the tab that was active just before the latest switch
let activeTabId = null;      // the tab currently shown in this window
let lastSig = "";            // fingerprint of what the last render drew
let pointerDown = false;     // mouse button held: don't rebuild rows under the cursor
let dirty = false;           // a refresh was requested while the button was held
let pointerTimer;

// ---------- data ----------
async function load() {
  if (windowId == null) windowId = (await chrome.windows.getCurrent()).id;
  const [t, g, s] = await Promise.all([
    chrome.tabs.query({ windowId }),
    chrome.tabGroups.query({ windowId }),
    chrome.storage.session.get(["parents", "collapsed"]),
  ]);
  tabs = t.sort((a, b) => a.index - b.index);
  groups = new Map(g.map((x) => [x.id, x]));
  activeTabId = tabs.find((x) => x.active)?.id ?? activeTabId;
  parents = s.parents || {};
  collapsed = s.collapsed || {};
  const live = new Set(tabs.filter((x) => !x.pinned).map((x) => x.id));
  for (const id of selected) if (!live.has(id)) selected.delete(id);
  render();
  normalizeOrder();
}

// The panel always draws a tab's descendants right under it. Make Chrome's own tab strip (and
// anything else that reads it) match, so a parent never sits far from its children.
const logBg = (why, info) => chrome.runtime.sendMessage({ type: "log", why, info }).catch(() => {});
let normalizing = false, normSig = "", normTries = 0;
async function normalizeOrder() {
  if (normalizing || dragIds.length || tabs.some((t) => splitOf(t) !== -1)) return;
  const { items } = buildTree();
  const want = tabs.filter((t) => t.pinned).map((t) => t.id);
  const walk = (n) => { want.push(n.tab.id); n.children.forEach(walk); };
  for (const it of items) (it.type === "tab" ? [it.node] : it.nodes).forEach(walk);
  const have = tabs.map((t) => t.id);
  if (want.length !== have.length || want.every((id, i) => id === have[i])) { normTries = 0; return; }
  const sig = want.join();
  normTries = sig === normSig ? normTries + 1 : 0; // give up if a move keeps being undone
  normSig = sig;
  if (normTries >= 3) return;
  normalizing = true;
  logBg("reorder", { tabs: want.length, tries: normTries });
  try {
    const cur = have.slice();
    for (let i = 0; i < want.length; i++) {
      if (cur[i] === want[i]) continue;
      await chrome.tabs.move(want[i], { index: i });
      cur.splice(cur.indexOf(want[i]), 1);
      cur.splice(i, 0, want[i]);
    }
  } catch (err) {
    console.error(err);
  } finally {
    normalizing = false;
  }
}

let pending = false;
function refresh() {
  if (pointerDown) { dirty = true; return; }
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => { pending = false; load(); });
}

// Chrome 140+ reports which split view (two tabs side by side) a tab belongs to; -1/undefined = none.
const splitOf = (t) => (t.splitViewId != null && t.splitViewId !== -1 ? t.splitViewId : -1);
const canSplit = typeof chrome.tabs.createSplit === "function"; // Chrome 155+

const groupOf = (t) => (groups.has(t.groupId) ? t.groupId : -1);

// Returns display items in strip order: single root tabs and groups (with their root tabs).
function buildTree() {
  const byId = new Map(tabs.map((t) => [t.id, { tab: t, children: [] }]));
  const roots = new Set();
  for (const t of tabs) {
    if (t.pinned) continue;
    const node = byId.get(t.id);
    const p = byId.get(parents[t.id]);
    // Nesting never crosses a group boundary.
    if (p && !p.tab.pinned && groupOf(p.tab) === groupOf(t) && !isAncestor(t.id, p.tab.id)) p.children.push(node);
    else roots.add(node);
  }
  const items = [];
  const seen = new Map();
  for (const t of tabs) {
    const node = byId.get(t.id);
    if (!roots.has(node)) continue;
    const gid = groupOf(t);
    if (gid === -1) { items.push({ type: "tab", node }); continue; }
    let item = seen.get(gid);
    if (!item) { item = { type: "group", group: groups.get(gid), nodes: [] }; seen.set(gid, item); items.push(item); }
    item.nodes.push(node);
  }
  return { items, byId };
}

// true if `anc` is an ancestor of (or equal to) `id`, guarding against cycles
function isAncestor(anc, id) {
  for (let cur = id, n = 0; cur != null && n < 1000; cur = parents[cur], n++) if (cur === anc) return true;
  return false;
}

function subtreeIds(node, out = []) {
  out.push(node.tab.id);
  node.children.forEach((c) => subtreeIds(c, out));
  return out;
}

// ---------- render ----------
function render() {
  if (editing) return;
  const q = $search.value.trim().toLowerCase();
  // Tabs fire many events (loading, audio, ...) that change nothing we draw. Rebuilding the rows
  // anyway would flicker, and would swallow clicks whose target was replaced mid-press.
  const sig = JSON.stringify([
    tabs.map((t) => [t.id, t.index, t.pinned, t.active, t.groupId, t.title, t.url, t.favIconUrl, t.discarded, t.splitViewId]),
    [...groups.values()].map((g) => [g.id, g.title, g.color, g.collapsed]),
    parents, collapsed, [...selected], q,
  ]);
  if (sig === lastSig) return;
  lastSig = sig;
  renderPinned();
  const { items, byId } = buildTree();
  lastById = byId;
  visibleOrder = [];
  $tree.replaceChildren();
  const matches = (n) =>
    n.tab.title?.toLowerCase().includes(q) || n.tab.url?.toLowerCase().includes(q) ||
    n.children.some(matches);
  const walk = (node, depth, parent = $tree) => {
    if (q && !matches(node)) return;
    visibleOrder.push(node.tab.id);
    parent.append(makeRow(node, depth, q));
    if (q || !collapsed[node.tab.id]) node.children.forEach((c) => walk(c, depth + 1, parent));
  };
  for (const item of items) {
    if (item.type === "tab") { walk(item.node, 0); continue; }
    if (q && !item.nodes.some(matches) && !item.group.title?.toLowerCase().includes(q)) continue;
    $tree.append(makeGroupRow(item, q));
    if (q || !item.group.collapsed) {
      // One container per group so the colored line is a single unbroken bar.
      const body = document.createElement("div");
      body.className = "group-body";
      body.style.setProperty("--gc", GROUP_COLORS[item.group.color] || GROUP_COLORS.grey);
      $tree.append(body);
      item.nodes.forEach((n) => walk(n, 0, body));
    }
  }
  joinSplitPairs();
}

// The two tabs of a split view sit next to each other in the strip. When their rows are also
// adjacent here, show them the way Chrome does: side by side on one row, as two cards.
// Otherwise each keeps just the small split icon.
function joinSplitPairs() {
  const rows = [...$tree.querySelectorAll(".row[data-split]")];
  for (let i = 0; i < rows.length - 1; i++) {
    const a = rows[i], b = rows[i + 1];
    if (a.dataset.split !== b.dataset.split || a.nextElementSibling !== b) continue;
    const pair = document.createElement("div");
    pair.className = "split-pair";
    // Indent by the tree depth only: a normal row's own left padding (PAD) sits inside its
    // highlight, but the cards are the highlight, so their outer edge must line up with a row's.
    pair.style.paddingLeft = Math.max(0, parseInt(a.style.paddingLeft, 10) - PAD) + "px";
    pair.append(...a.querySelectorAll(":scope > .guide"));  // and its nesting guide lines
    a.before(pair);
    for (const r of [a, b]) {
      r.style.paddingLeft = "";
      r.querySelectorAll(":scope > .guide, :scope > .split-mark").forEach((el) => el.remove());
      pair.append(r);
    }
    i++;
  }
}

function favEl(tab) {
  if (tab.favIconUrl && !tab.favIconUrl.startsWith("chrome://")) {
    const img = document.createElement("img");
    img.className = "fav"; img.src = tab.favIconUrl;
    img.onerror = () => { img.className = "fav blank"; img.removeAttribute("src"); };
    return img;
  }
  const d = document.createElement("div"); d.className = "fav blank"; return d;
}

function renderPinned() {
  $pinned.replaceChildren();
  for (const t of tabs.filter((t) => t.pinned)) {
    const el = document.createElement("div");
    el.className = "pin" + (t.active ? " active" : "");
    el.dataset.id = t.id;
    el.append(favEl(t));
    el.onclick = () => chrome.tabs.update(t.id, { active: true });
    el.onauxclick = (e) => { if (e.button === 1) closeTabs([t.id]); };
    $pinned.append(el);
  }
}

function addGuides(row, depth) {
  for (let d = 0; d < depth; d++) {
    const g = document.createElement("span");
    g.className = "guide"; g.style.left = PAD + d * INDENT + 7 + "px";
    row.append(g);
  }
}

function makeTwisty(has, isCollapsed, onToggle) {
  const tw = document.createElement("span");
  tw.className = "twisty";
  if (has) {
    tw.classList.add("has");
    if (isCollapsed) tw.classList.add("collapsed");
    tw.onclick = (e) => { e.stopPropagation(); onToggle(); };
  }
  return tw;
}

function makeRow(node, depth, q) {
  const t = node.tab;
  const row = document.createElement("div");
  row.className = "row" + (t.active ? " active" : "") + (t.discarded ? " discarded" : "") +
    (selected.has(t.id) ? " selected" : "");
  row.dataset.id = t.id;
  if (splitOf(t) !== -1) row.dataset.split = splitOf(t);
  row.draggable = true;
  row.style.paddingLeft = PAD + depth * INDENT + "px";
  addGuides(row, depth);

  const tw = makeTwisty(node.children.length > 0, collapsed[t.id], () => toggle(t.id));
  const title = document.createElement("span");
  title.className = "title";
  title.textContent = t.title || t.url || "New Tab";
  row.append(tw, favEl(t), title);
  if (splitOf(t) !== -1) {
    const mark = document.createElement("span");
    mark.className = "split-mark";
    mark.title = "In a split view";
    row.append(mark);
  }

  if (collapsed[t.id] && !q && node.children.length) {
    const ids = subtreeIds(node);
    // The tab you're on is hidden inside this collapsed branch: flag it.
    if (tabs.some((x) => x.active && x.id !== t.id && ids.includes(x.id))) {
      row.classList.add("has-active-child");
      const dot = document.createElement("span");
      dot.className = "active-dot"; dot.title = "Current tab is inside this branch";
      row.append(dot);
    }
    const b = document.createElement("span");
    b.className = "badge"; b.textContent = ids.length - 1;
    row.append(b);
  }

  const actions = document.createElement("span");
  actions.className = "actions";
  actions.append(
    btn("+", "New child tab", async () => {
      const nt = await chrome.tabs.create({ openerTabId: t.id, windowId });
      chrome.runtime.sendMessage({ type: "setParent", tabId: nt.id, parentId: t.id });
    }),
    btn("✕", "Close tab", () => closeTabs(multiIds(t.id) || closeIds(t.id))),
  );
  row.append(actions);

  row.onclick = (e) => onRowClick(e, t);
  row.onauxclick = (e) => { if (e.button === 1) { e.preventDefault(); closeTabs(closeIds(t.id)); } };
  row.oncontextmenu = async (e) => {
    e.preventDefault();
    const { clientX, clientY } = e;
    showMenu({ clientX, clientY }, tabMenu(node, await otherWindows()));
  };
  attachDnD(row, { node });
  return row;
}

function makeGroupRow(item, q) {
  const g = item.group;
  const row = document.createElement("div");
  row.className = "row group";
  row.style.paddingLeft = PAD + "px";

  const tw = makeTwisty(true, g.collapsed, () => chrome.tabGroups.update(g.id, { collapsed: !g.collapsed }));
  const chip = document.createElement("span");
  chip.className = "chip" + (g.title ? "" : " empty");
  chip.style.background = GROUP_COLORS[g.color] || GROUP_COLORS.grey;
  chip.textContent = g.title || "Unnamed group";

  const count = document.createElement("span");
  count.className = "badge";
  count.textContent = tabs.filter((t) => t.groupId === g.id).length;

  const actions = document.createElement("span");
  actions.className = "actions";
  actions.append(
    btn("✎", "Rename group", () => startEdit(row.querySelector(".chip"), g)),
    btn("⊘", "Ungroup", () => chrome.tabs.ungroup(tabs.filter((t) => t.groupId === g.id).map((t) => t.id))),
    btn("✕", "Close all tabs in group", () => {
      const ids = tabs.filter((t) => t.groupId === g.id).map((t) => t.id);
      if (confirm(`Close ${ids.length} tab(s) in this group?`)) closeTabs(ids);
    }),
  );
  row.append(tw, chip);
  // Collapsed group that holds the current tab: same marker as a collapsed branch.
  if (g.collapsed && !q && tabs.some((x) => x.active && x.groupId === g.id)) {
    row.classList.add("has-active-child");
    const dot = document.createElement("span");
    dot.className = "active-dot"; dot.title = "Current tab is inside this group";
    row.append(dot);
  }
  row.append(count, Object.assign(document.createElement("span"), { className: "group-spacer" }), actions);

  row.onclick = () => chrome.tabGroups.update(g.id, { collapsed: !g.collapsed });
  row.oncontextmenu = (e) => { e.preventDefault(); showMenu(e, groupMenu(g, row)); };
  row.ondblclick = () => startEdit(row.querySelector(".chip"), g);
  attachDnD(row, { group: g }, false);

  if (pendingEditGroup === g.id) {
    pendingEditGroup = null;
    setTimeout(() => startEdit(row.querySelector(".chip"), g));
  }
  return row;
}

function startEdit(chip, group) {
  if (!chip || editing) return;
  editing = true;
  const input = document.createElement("input");
  input.className = "chip-input";
  input.value = group.title || "";
  input.placeholder = "Group name";
  input.style.background = GROUP_COLORS[group.color] || GROUP_COLORS.grey;
  input.style.color = "#202124";
  const done = async (save) => {
    if (!editing) return;
    editing = false;
    if (save) await chrome.tabGroups.update(group.id, { title: input.value.trim() });
    lastSig = ""; // the input replaced a row; force a real redraw
    render();
  };
  input.onkeydown = (e) => { e.stopPropagation(); if (e.key === "Enter") done(true); else if (e.key === "Escape") done(false); };
  input.onblur = () => done(true);
  input.onclick = (e) => e.stopPropagation();
  input.ondblclick = (e) => e.stopPropagation();
  chip.replaceWith(input);
  input.focus(); input.select();
}

// ---------- multi-select ----------
// Selected tabs, plus hidden descendants of any selected tab that is collapsed.
function selectionIds() {
  const out = new Set();
  for (const id of selected) {
    const n = lastById.get(id);
    if (!n) continue;
    if (collapsed[id]) subtreeIds(n).forEach((i) => out.add(i)); else out.add(id);
  }
  return [...out];
}
// Row actions apply to the whole selection when the row is part of a multi-selection.
// Closing a collapsed parent closes its hidden descendants too.
const closeIds = (id) => {
  const n = lastById.get(id);
  return collapsed[id] && n ? subtreeIds(n) : [id];
};
const multiIds = (id) => (selected.size > 1 && selected.has(id) ? selectionIds() : null);

function onRowClick(e, t) {
  if (e.metaKey || e.ctrlKey) {
    if (selected.has(t.id)) selected.delete(t.id); else selected.add(t.id);
    anchor = t.id; render();
  } else if (e.shiftKey) {
    const a = visibleOrder.indexOf(anchor), b = visibleOrder.indexOf(t.id);
    selected = new Set(a < 0 || b < 0 ? [t.id] : visibleOrder.slice(Math.min(a, b), Math.max(a, b) + 1));
    if (a < 0) anchor = t.id;
    render();
  } else {
    if (selected.size) { selected.clear(); render(); }
    anchor = t.id;
    chrome.tabs.update(t.id, { active: true });
  }
}

function clearSelection() { selected.clear(); render(); }
function closeSelection() { closeTabs(selectionIds()); selected.clear(); }

// Put two tabs side by side in a Chrome split view. They must be adjacent, so the right one is
// brought next to the left one first (with its children, to keep its branch together).
async function splitTabs(x, y) {
  const [left, right] = x.index < y.index ? [x, y] : [y, x];
  try {
    if (right.index !== left.index + 1) {
      await chrome.tabs.move(expandForMove([right.id]), { index: left.index + 1 });
    }
    await chrome.tabs.createSplit([left.id, right.id]);
    selected.clear();
  } catch (err) {
    console.error(err);
  }
}

// The "split view" entry for a tab's right-click menu, or null when Chrome can't do it.
function splitMenuItems(t, multi) {
  if (splitOf(t) !== -1) {
    if (!canSplit) return [];
    return [{ label: "Separate split view", run: () => chrome.tabs.unsplit(splitOf(t)) }];
  }
  if (!canSplit) return [];
  if (!multi) {
    return [{ label: "New tab in split view", run: () => chrome.tabs.create({ windowId, splitWithTabId: t.id }) }];
  }
  const pair = [...selected].map((id) => tabs.find((x) => x.id === id)).filter(Boolean);
  const why = pair.length !== 2 ? "select exactly 2 tabs"
    : pair.some((x) => splitOf(x) !== -1) ? "a tab is already split"
    : groupOf(pair[0]) !== groupOf(pair[1]) ? "tabs must be in the same group" : null;
  if (why) return [{ label: `Open in split view (${why})`, disabled: true }];
  return [{ label: "Open in split view", run: () => splitTabs(pair[0], pair[1]) }];
}

async function groupTabs(ids, groupId) {
  if (!ids.length) return;
  try {
    const gid = await chrome.tabs.group(groupId == null ? { tabIds: ids } : { tabIds: ids, groupId });
    if (groupId == null) pendingEditGroup = gid;
  } catch (err) { console.error(err); }
}

// ---------- context menu ----------
const $menu = document.createElement("div");
$menu.id = "menu";
$menu.hidden = true;
document.body.append($menu);

function hideMenu() { $menu.hidden = true; }

// items: "-" for a separator, or { label, run, disabled, header, danger, color }
function showMenu(e, items) {
  $menu.replaceChildren();
  for (const it of items) {
    if (it === "-") { $menu.append(Object.assign(document.createElement("div"), { className: "sep" })); continue; }
    const el = document.createElement("div");
    el.className = "item" + (it.header ? " header" : "") + (it.disabled ? " disabled" : "") + (it.danger ? " danger" : "");
    if (it.color) {
      const sw = document.createElement("span");
      sw.className = "swatch"; sw.style.background = it.color;
      el.append(sw);
    }
    el.append(it.label);
    if (it.run && !it.disabled) el.onclick = () => { hideMenu(); it.run(); };
    $menu.append(el);
  }
  $menu.hidden = false;
  $menu.style.left = Math.max(4, Math.min(e.clientX, innerWidth - $menu.offsetWidth - 4)) + "px";
  $menu.style.top = Math.max(4, Math.min(e.clientY, innerHeight - $menu.offsetHeight - 4)) + "px";
}

document.addEventListener("mousedown", (e) => { if (!$menu.contains(e.target)) hideMenu(); }, true);
document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideMenu(); }, true);
window.addEventListener("blur", hideMenu);
window.addEventListener("resize", hideMenu);
window.addEventListener("scroll", hideMenu, true);

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Fallback for when the clipboard API is blocked in the panel.
    const ta = document.createElement("textarea");
    ta.value = text; document.body.append(ta); ta.select();
    document.execCommand("copy"); ta.remove();
  }
}

// Cmd/Ctrl+R reloads every selected tab (when the panel has focus).
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === "r" && selected.size > 1 && e.target.tagName !== "INPUT") {
    e.preventDefault();
    selectionIds().forEach((id) => chrome.tabs.reload(id));
  }
});

// Cmd/Ctrl+C copies the selected tabs' URLs, one per line.
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "c" && selected.size && !["INPUT", "TEXTAREA"].includes(e.target.tagName)) {
    e.preventDefault();
    const urls = visibleOrder.filter((i) => selected.has(i)).map((i) => tabs.find((x) => x.id === i)?.url).filter(Boolean);
    if (urls.length) copyText(urls.join("\n"));
  }
});

function tabMenu(node, wins = []) {
  const t = node.tab;
  // Right-clicking inside a multi-selection acts on all of it; otherwise just this tab.
  const multi = selected.size > 1 && selected.has(t.id);
  const ids = multi ? selectionIds() : subtreeIds(node);
  const picked = tabs.filter((x) => ids.includes(x.id));
  const hasChildren = node.children.length > 0;
  const items = [];

  if (multi) {
    items.push({ label: `${selected.size} tabs selected`, header: true });
  } else {
    items.push(
      { label: "New child tab", run: async () => {
        const nt = await chrome.tabs.create({ openerTabId: t.id, windowId });
        chrome.runtime.sendMessage({ type: "setParent", tabId: nt.id, parentId: t.id });
      } },
      { label: "Reload", run: () => chrome.tabs.reload(t.id) },
      { label: "Duplicate", run: () => chrome.runtime.sendMessage({ type: "duplicate", tabId: t.id }) },
    );
    if (hasChildren) {
      items.push({ label: collapsed[t.id] ? "Expand subtree" : "Collapse subtree", run: () => toggle(t.id) });
    }
  }
  // Copy URLs in on-screen order (a single tab copies just itself).
  const copyIds = multi ? visibleOrder.filter((i) => ids.includes(i)).concat(ids.filter((i) => !visibleOrder.includes(i))) : [t.id];
  const copyUrls = () => copyIds.map((i) => tabs.find((x) => x.id === i)?.url).filter(Boolean).join("\n");
  items.push({ label: multi ? `Copy ${copyIds.length} URLs` : "Copy URL", run: () => copyText(copyUrls()) });
  items.push(...splitMenuItems(t, multi));
  if (multi) items.push({ label: `Reload ${ids.length} tabs`, run: () => ids.forEach((i) => chrome.tabs.reload(i)) });
  items.push({ label: multi ? "Pin tabs" : "Pin tab", run: () => picked.forEach((x) => chrome.tabs.update(x.id, { pinned: true })) });

  items.push("-", { label: multi ? "Add to group" : hasChildren ? "Add to group (with descendants)" : "Add to group", header: true });
  const finish = () => { selected.clear(); };
  items.push({ label: "New group", run: async () => { await groupTabs(ids, null); finish(); render(); } });
  for (const g of groups.values()) {
    items.push({
      label: g.title || `Unnamed (${g.color})`, color: GROUP_COLORS[g.color],
      run: async () => { await groupTabs(ids, g.id); finish(); render(); },
    });
  }
  if (picked.some((x) => groupOf(x) !== -1)) {
    items.push({ label: "Remove from group", run: async () => {
      await chrome.tabs.ungroup(picked.filter((x) => groupOf(x) !== -1).map((x) => x.id)).catch(console.error);
      finish(); render();
    } });
  }

  items.push("-", { label: "Move to window", header: true });
  const moving = () => expandForMove(ids);
  for (const w of wins) items.push({ label: w.label, run: () => moveTabsToWindow(moving(), w.id) });
  items.push({ label: "New window", run: () => moveTabsToWindow(moving(), null) });

  items.push("-");
  if (multi) {
    items.push({ label: `Close ${ids.length} tabs`, danger: true, run: () => { closeTabs(ids); selected.clear(); } });
  } else {
    items.push({ label: "Close tab", danger: true, run: () => closeTabs(closeIds(t.id)) });
    if (hasChildren) {
      items.push({ label: `Close tab and ${ids.length - 1} descendant${ids.length > 2 ? "s" : ""}`, danger: true, run: () => closeTabs(ids) });
    }
  }
  return items;
}

function groupMenu(g, row) {
  const ids = tabs.filter((t) => t.groupId === g.id).map((t) => t.id);
  const items = [
    { label: "Rename", run: () => startEdit(row.querySelector(".chip"), g) },
    { label: g.collapsed ? "Expand group" : "Collapse group", run: () => chrome.tabGroups.update(g.id, { collapsed: !g.collapsed }) },
    "-", { label: "Color", header: true },
  ];
  for (const [name, hex] of Object.entries(GROUP_COLORS)) {
    items.push({ label: (g.color === name ? "✓ " : "") + name, color: hex, run: () => chrome.tabGroups.update(g.id, { color: name }) });
  }
  items.push(
    "-",
    { label: "Ungroup", run: () => chrome.tabs.ungroup(ids) },
    { label: `Close group (${ids.length} tab${ids.length === 1 ? "" : "s"})`, danger: true, run: () => closeTabs(ids) },
  );
  return items;
}

// Clicking empty space (not a row, the header, or the menu) clears the selection.
document.addEventListener("click", (e) => {
  if (selected.size && !e.target.closest(".row, #top, #pinned, #menu")) clearSelection();
});

document.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT" || !selected.size) return;
  if (e.key === "Escape") clearSelection();
  else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); closeSelection(); }
});

// Close children before their parents so each close is recorded with its original parent
// (that is what lets "reopen closed tab" put the hierarchy back).
const ownClose = new Set(); // tabs the panel is closing itself (so they aren't mistaken for Cmd+W)
function closeTabs(ids) {
  const depth = (id) => { let d = 0; for (let p = parents[id]; p != null && d < 1000; p = parents[p]) d++; return d; };
  for (const id of ids) ownClose.add(id);
  setTimeout(() => ids.forEach((id) => ownClose.delete(id)), 3000);
  chrome.tabs.remove([...ids].sort((a, b) => depth(b) - depth(a)));
}

function btn(label, title, fn) {
  const b = document.createElement("button");
  b.textContent = label; b.title = title;
  b.onclick = (e) => { e.stopPropagation(); fn(); };
  return b;
}

async function toggle(id, value) {
  collapsed[id] = value ?? !collapsed[id];
  if (!collapsed[id]) delete collapsed[id];
  await chrome.storage.session.set({ collapsed });
}

// ---------- drag & drop ----------
function zoneOf(e, row) {
  const r = row.getBoundingClientRect();
  const y = (e.clientY - r.top) / r.height;
  return y < 0.25 ? "before" : y > 0.75 ? "after" : "child";
}

function clearDrop() {
  document.querySelectorAll(".drop-before,.drop-after,.drop-child")
    .forEach((el) => el.classList.remove("drop-before", "drop-after", "drop-child"));
}

function droppedOutside(e) {
  const { clientX: x, clientY: y, screenX, screenY } = e;
  if (x === 0 && y === 0 && screenX === 0 && screenY === 0) return true; // some platforms report 0,0 for external drops
  return x < 0 || y < 0 || x > innerWidth || y > innerHeight;
}

const TABS_MIME = "application/x-tst-tabs";

// The given tabs plus all their descendants (unpinned), in tab-strip order.
function expandForMove(ids) {
  const set = new Set(ids.flatMap((id) => (lastById.has(id) ? subtreeIds(lastById.get(id)) : [id])));
  return tabs.filter((t) => set.has(t.id) && !t.pinned).sort((a, b) => a.index - b.index).map((t) => t.id);
}

// Move tabs to an existing window (or a new one when windowId is null), keeping their tree.
async function moveTabsToWindow(all, windowId, index = -1) {
  if (!all.length) return;
  try {
    await chrome.runtime.sendMessage({ type: "keepTree", ids: all }).catch(() => {});
    if (windowId == null) {
      const win = await chrome.windows.create({ tabId: all[0], focused: true });
      // Needs a user gesture; the drag/click that got us here may still count. Ignore if Chrome refuses.
      chrome.sidePanel.open({ windowId: win.id }).catch(() => {});
      if (all.length > 1) await chrome.tabs.move(all.slice(1), { windowId: win.id, index: -1 });
    } else {
      await chrome.tabs.move(all, { windowId, index });
    }
    selected.clear();
  } catch (err) {
    console.error(err);
  }
}
const moveToNewWindow = (ids) => moveTabsToWindow(expandForMove(ids), null);

// Other normal windows, for the "Move to window" menu section.
async function otherWindows() {
  const wins = await chrome.windows.getAll({ populate: true, windowTypes: ["normal"] }).catch(() => []);
  return wins.filter((w) => w.id !== windowId).map((w) => {
    const cur = w.tabs.find((t) => t.active) || w.tabs[0];
    const name = (cur?.title || "Window").slice(0, 28);
    return { id: w.id, label: `${name}${w.tabs.length > 1 ? ` (+${w.tabs.length - 1})` : ""}` };
  });
}

// A drag that started in another window's panel (we have no dragIds for it).
const isForeignDrag = (e) => !dragIds.length && [...(e.dataTransfer?.types || [])].includes(TABS_MIME);

// Drop tabs dragged here from another window: move them in, at the drop position.
async function acceptForeign(e, target, zone) {
  let payload;
  try { payload = JSON.parse(e.dataTransfer.getData(TABS_MIME)); } catch { return; }
  if (!payload || payload.win === windowId || !Array.isArray(payload.ids)) return;
  const ids = payload.ids.filter(Number.isInteger).slice(0, 500);
  let index = -1, newParent = null;
  if (target?.node) {
    const n = target.node, sub = subtreeIds(n).map((i) => tabs.find((t) => t.id === i)?.index ?? 0);
    index = zone === "before" ? n.tab.index : Math.max(...sub) + 1;
    newParent = zone === "child" ? n.tab.id : zone === "before" || zone === "after" ? parents[n.tab.id] : null;
  } else if (target?.group) {
    const idx = tabs.filter((t) => t.groupId === target.group.id).map((t) => t.index);
    if (idx.length) index = zone === "before" ? Math.min(...idx) : Math.max(...idx) + 1;
  }
  const pinnedCount = tabs.filter((t) => t.pinned).length;
  if (index >= 0) index = Math.max(index, pinnedCount);
  await moveTabsToWindow(ids, windowId, index);
  // The moved roots take the drop position's parent; relations among moved tabs are kept.
  const { parents: cur = {} } = await chrome.storage.session.get("parents");
  const set = new Set(ids);
  for (const id of ids) {
    if (!set.has(cur[id])) { if (newParent != null) cur[id] = newParent; else delete cur[id]; }
  }
  await chrome.storage.session.set({ parents: cur });
  refresh();
}

// target is { node } for a tab row or { group } for a group header
function attachDnD(row, target, draggable = true) {
  const id = target.node?.tab.id;
  if (draggable) {
    row.draggable = true;
    row.ondragstart = (e) => {
      // Dragging a selected row drags the whole selection.
      dragIds = selected.size > 1 && selected.has(id) ? [...selected] : [id];
      for (const d of dragIds) $tree.querySelector(`.row[data-id="${d}"]`)?.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", dragIds.join(","));
      e.dataTransfer.setData(TABS_MIME, JSON.stringify({ win: windowId, ids: expandForMove(dragIds) }));
      if (dragIds.length > 1) {
        const ghost = document.createElement("div");
        ghost.className = "drag-ghost";
        ghost.textContent = `${dragIds.length} tabs`;
        document.body.append(ghost);
        e.dataTransfer.setDragImage(ghost, 10, 10);
        setTimeout(() => ghost.remove());
      }
    };
    row.ondragend = (e) => {
      // A drop on a row/group clears dragIds in ondrop. If ids are still here, nothing in the panel
      // took the drop; when it ended outside the panel, move the tabs to a new window.
      const ids = dragIds;
      dragIds = [];
      $tree.querySelectorAll(".dragging").forEach((el) => el.classList.remove("dragging"));
      clearDrop();
      // dropEffect "move" means another window's panel accepted the drop.
      if (ids.length && e.dataTransfer.dropEffect !== "move" && droppedOutside(e)) moveToNewWindow(ids);
    };
  }
  row.ondragover = (e) => {
    if (isForeignDrag(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; clearDrop(); row.classList.add("drop-" + zoneOf(e, row)); return; }
    if (!dragIds.length) return;
    if (id != null && dragIds.some((d) => isAncestor(d, id))) return; // can't drop onto self/descendant
    e.preventDefault();
    clearDrop();
    row.classList.add("drop-" + zoneOf(e, row));
  };
  row.ondragleave = () => row.classList.remove("drop-before", "drop-after", "drop-child");
  row.ondrop = async (e) => {
    e.preventDefault();
    const zone = zoneOf(e, row);
    clearDrop();
    if (isForeignDrag(e)) return acceptForeign(e, target, zone);
    const ids = dragIds;
    dragIds = [];
    if (ids.length && !ids.includes(id)) await dropOn(ids, target, zone);
  };
}

async function dropOn(srcIds, target, zone) {
  const { byId } = buildTree();
  const srcs = srcIds.map((i) => byId.get(i)).filter(Boolean);
  if (!srcs.length) return;
  // Each source moves with its subtree; a source inside another source's subtree just rides along.
  const moved = new Set(srcs.flatMap((n) => subtreeIds(n)));
  const tops = srcs.filter((n) => !srcs.some((m) => m !== n && subtreeIds(m).includes(n.tab.id)));
  if (target.node && moved.has(target.node.tab.id)) return;
  const rest = tabs.filter((t) => !moved.has(t.id) && !t.pinned);
  const firstUnpinned = tabs.filter((t) => t.pinned).length;
  const fallback = () => {
    const first = tabs.find((x) => moved.has(x.id)).index;
    const i = rest.findIndex((t) => t.index > first);
    return i < 0 ? rest.length : i;
  };

  let newParent = null, desiredGroup, pos;
  if (target.node) {
    const tt = target.node.tab;
    desiredGroup = groupOf(tt);
    newParent = zone === "child" ? tt.id : parents[tt.id];
    if (zone === "before") {
      pos = rest.findIndex((t) => t.id === tt.id);
    } else {
      const sub = new Set(subtreeIds(byId.get(tt.id)));
      let last = -1;
      rest.forEach((t, i) => { if (sub.has(t.id)) last = i; });
      pos = last + 1;
    }
  } else {
    // Group header: "before" lands just outside the group, anything else joins it.
    const gid = target.group.id;
    const idxs = rest.flatMap((t, i) => (t.groupId === gid ? [i] : []));
    if (zone === "before") { desiredGroup = -1; pos = idxs.length ? idxs[0] : fallback(); }
    else {
      desiredGroup = gid;
      pos = !idxs.length ? fallback() : zone === "child" ? idxs[idxs.length - 1] + 1 : idxs[0];
    }
  }

  // Start from what is stored now, not from this panel's copy, which may be a moment stale.
  const next = { ...((await chrome.storage.session.get("parents")).parents || {}) };
  for (const n of tops) {
    if (newParent != null && byId.has(newParent) && !moved.has(newParent)) next[n.tab.id] = newParent;
    else delete next[n.tab.id];
  }
  logBg("drop", { zone, moved: [...moved].length, newParent, changed: Object.keys(next).filter((k) => next[k] !== parents[k]).length });
  await chrome.storage.session.set({ parents: next });

  // Change group membership first, then position.
  const order = tabs.filter((t) => moved.has(t.id)).map((t) => t.id);
  const need = tabs.filter((t) => moved.has(t.id) && groupOf(t) !== desiredGroup).map((t) => t.id);
  if (need.length) {
    try {
      if (desiredGroup === -1) await chrome.tabs.ungroup(need);
      else await chrome.tabs.group({ tabIds: need, groupId: desiredGroup });
    } catch (err) { console.error(err); }
  }
  try { await chrome.tabs.move(order, { index: firstUnpinned + pos }); } catch (err) { console.error(err); }
  refresh();
}

// Tabs dragged here from another window's panel and dropped on empty space go to the end.
document.addEventListener("dragover", (e) => { if (!e.defaultPrevented && isForeignDrag(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; } });
document.addEventListener("drop", (e) => {
  if (e.defaultPrevented || !isForeignDrag(e)) return;
  e.preventDefault();
  acceptForeign(e, null, "after");
});

// A local drag released on empty panel space (below the list / the + row) opens a new window.
const onEmptySpace = (e) => dragIds.length && !e.defaultPrevented && !e.target.closest?.(".row:not(#newTab)");
document.addEventListener("dragover", (e) => { if (onEmptySpace(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "move"; } });
document.addEventListener("drop", (e) => {
  if (!onEmptySpace(e)) return;
  e.preventDefault();
  const ids = dragIds;
  dragIds = [];
  clearDrop();
  moveToNewWindow(ids);
});

// ---------- wiring ----------
document.getElementById("newTab").onclick = () => chrome.tabs.create({ windowId });
document.getElementById("collapseAll").onclick = async () => {
  const { items } = buildTree();
  const walk = (n) => { if (n.children.length) collapsed[n.tab.id] = true; n.children.forEach(walk); };
  for (const it of items) (it.type === "tab" ? [it.node] : it.nodes).forEach(walk);
  await chrome.storage.session.set({ collapsed });
};
document.getElementById("expandAll").onclick = async () => {
  collapsed = {}; await chrome.storage.session.set({ collapsed });
};
$search.oninput = render;

// ---------- search row: hidden until you scroll up past the top, with some resistance ----------
const $top = document.getElementById("top");
const $pull = document.getElementById("pull");
const REVEAL_DISTANCE = 160; // total upward scroll past the top needed to reveal (about 1.5 mouse-wheel clicks)
const HIDE_DISTANCE = 60;    // downward scroll that tucks it away again
let pullAmount = 0, downAmount = 0, lastWheel = 0, gestureAtTop = false, pullTimer;

const searchOpen = () => $top.classList.contains("open");
function showPull(fraction) {
  $pull.style.transform = `scaleX(${Math.min(Math.max(fraction, 0), 1)})`;
  $pull.style.opacity = fraction > 0 ? 1 : 0;
  clearTimeout(pullTimer);
  if (fraction > 0) pullTimer = setTimeout(() => { pullAmount = 0; showPull(0); }, 500);
}
function setSearchVisible(visible) {
  pullAmount = downAmount = 0;
  showPull(0);
  $top.classList.toggle("open", visible);
  if (visible) $search.focus(); else $search.blur();
}

window.addEventListener("wheel", (e) => {
  if (e.ctrlKey) return; // pinch-zoom
  const now = performance.now();
  const gap = now - lastWheel;
  lastWheel = now;
  if (gap > 500) pullAmount = downAmount = 0;
  // A new gesture starts after a short pause. Only a gesture that *began* at the very top counts,
  // so a flick that merely coasts up to the top (momentum) doesn't pop the search open.
  if (gap > 120) gestureAtTop = document.scrollingElement.scrollTop <= 0;

  if (e.deltaY < 0) {
    downAmount = 0;
    if (!searchOpen() && gestureAtTop) {
      pullAmount += -e.deltaY;
      showPull(pullAmount / REVEAL_DISTANCE);
      if (pullAmount >= REVEAL_DISTANCE) setSearchVisible(true);
    }
  } else if (e.deltaY > 0) {
    pullAmount = 0; showPull(0);
    if (searchOpen() && !$search.value) {
      downAmount += e.deltaY;
      if (downAmount >= HIDE_DISTANCE) setSearchVisible(false);
    }
  }
}, { passive: true });

$search.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if ($search.value) { $search.value = ""; render(); } else setSearchVisible(false);
});
// "/" or Cmd/Ctrl+F opens the search directly.
document.addEventListener("keydown", (e) => {
  const typing = ["INPUT", "TEXTAREA"].includes(e.target.tagName);
  if ((e.key === "/" && !typing) || ((e.metaKey || e.ctrlKey) && e.key === "f")) {
    e.preventDefault();
    setSearchVisible(true);
  }
});

// ---------- theme: set on the extension's options page; applied here ----------
const currentTheme = () => localStorage.getItem("tst-theme") || "system";
function applyTheme(mode) {
  if (mode === "light" || mode === "dark") {
    localStorage.setItem("tst-theme", mode);
    document.documentElement.dataset.theme = mode;
  } else {
    localStorage.removeItem("tst-theme");
    delete document.documentElement.dataset.theme;
  }
}
// The options page (and other windows) change the theme through localStorage; follow it live.
window.addEventListener("storage", (e) => { if (e.key === "tst-theme" || e.key === null) applyTheme(currentTheme()); });

// Auto-expand ancestors (and the group) of the active tab so it's never hidden.
chrome.tabs.onActivated.addListener(async ({ tabId, windowId: w }) => {
  if (w !== windowId) return;
  prevActive = { id: activeTabId, at: performance.now() };
  activeTabId = tabId;
  let changed = false;
  for (let p = parents[tabId], n = 0; p != null && n < 1000; p = parents[p], n++) {
    if (collapsed[p]) { delete collapsed[p]; changed = true; }
  }
  if (changed) await chrome.storage.session.set({ collapsed });
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab && groups.get(tab.groupId)?.collapsed) chrome.tabGroups.update(tab.groupId, { collapsed: false }).catch(() => {});
  refresh();
});

// Cmd/Ctrl+W (or any close outside this panel) of the current tab while several tabs are selected
// closes the whole selection. Chrome reserves that shortcut, so we react to the tab going away.
chrome.tabs.onRemoved.addListener((tabId, info) => {
  if (info.isWindowClosing || ownClose.has(tabId)) return;
  // Chrome may announce the new active tab before it reports the old one gone; accept both orders.
  const wasActive = tabId === activeTabId || (prevActive.id === tabId && performance.now() - prevActive.at < 1000);
  if (!wasActive || !selected.has(tabId) || selected.size < 2) return;
  const rest = selectionIds().filter((id) => id !== tabId);
  selected.clear();
  if (rest.length) closeTabs(rest);
});

// Opening a new tab ends a multi-selection.
chrome.tabs.onCreated.addListener((tab) => {
  if (selected.size && (windowId == null || tab.windowId === windowId)) selected.clear();
});

for (const ev of ["onCreated", "onRemoved", "onMoved", "onAttached", "onDetached"]) {
  chrome.tabs[ev].addListener(refresh);
}

// Tabs fire onUpdated constantly (loading status, audio, titles that tick). Only redraw for
// changes that affect the layout; a new title or icon just patches that one row.
const LAYOUT_KEYS = ["pinned", "groupId", "url", "discarded", "splitViewId"];
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (windowId != null && tab.windowId !== windowId) return;
  const keys = Object.keys(info);
  if (windowId == null || keys.some((k) => LAYOUT_KEYS.includes(k))) return refresh();
  if (!keys.some((k) => k === "title" || k === "favIconUrl")) return;
  if (pointerDown) { dirty = true; return; }
  if ($search.value.trim()) return refresh(); // a new title may change the search results
  patchTab(tab);
});

function patchTab(tab) {
  const i = tabs.findIndex((t) => t.id === tab.id);
  if (i < 0) return refresh();
  tabs[i] = tab;
  if (tab.pinned) return renderPinned();
  const row = $tree.querySelector(`.row[data-id="${tab.id}"]`);
  if (!row) return; // hidden inside a collapsed branch
  row.querySelector(".title").textContent = tab.title || tab.url || "New Tab";
  const fav = row.querySelector(".fav");
  if (fav) fav.replaceWith(favEl(tab));
}

for (const ev of ["onCreated", "onRemoved", "onUpdated", "onMoved"]) {
  chrome.tabGroups[ev].addListener(refresh);
}
chrome.storage.onChanged.addListener((c, area) => { if (area === "session" && (c.parents || c.collapsed)) refresh(); });

// Hold off rebuilding while a mouse button is down, then catch up.
function releasePointer() {
  clearTimeout(pointerTimer);
  pointerDown = false;
  if (dirty) { dirty = false; refresh(); }
}
document.addEventListener("mousedown", () => {
  pointerDown = true;
  clearTimeout(pointerTimer);
  pointerTimer = setTimeout(releasePointer, 3000); // safety if a mouseup is ever missed
}, true);
for (const ev of ["mouseup", "dragend", "drop", "blur"]) window.addEventListener(ev, releasePointer, true);

load();


// ---- Hover card (like Chrome's tab hover card) ----
const card = document.createElement("div");
card.id = "hovercard"; card.hidden = true;
document.body.append(card);
let cardTimer = 0, cardFor = null;

function hostOf(url) {
  try {
    const u = new URL(url);
    if (u.protocol === "http:" || u.protocol === "https:") return u.host;
    return u.protocol === "file:" ? url : u.protocol + "//" + u.host + u.pathname.replace(/\/$/, "");
  } catch { return url || ""; }
}

async function memoryOf(tab) {
  // chrome.processes only exists on Chrome's Dev channel with the "processes" permission.
  if (!chrome.processes?.getProcessIdForTab) return null;
  try {
    const pid = await chrome.processes.getProcessIdForTab(tab.id);
    const info = await new Promise((r) => chrome.processes.getProcessInfo(pid, false, r));
    const m = info?.[pid]?.privateMemory;
    return m ? (m >= 1073741824 ? (m / 1073741824).toFixed(1) + " GB" : Math.round(m / 1048576) + " MB") : null;
  } catch { return null; }
}

function cardLine(cls, text) {
  const d = document.createElement("div"); d.className = cls; d.textContent = text; return d;
}

async function showCard(el) {
  const id = Number(el.dataset.id);
  const tab = tabs.find((t) => t.id === id);
  if (!tab) return;
  cardFor = el;
  card.replaceChildren(
    cardLine("hc-title", tab.title || tab.url || "New Tab"),
    cardLine("hc-url", hostOf(tab.url || tab.pendingUrl)),
  );
  const notes = [];
  if (tab.audible && !tab.mutedInfo?.muted) notes.push("Audio playing");
  else if (tab.mutedInfo?.muted) notes.push("Muted");
  if (tab.discarded) notes.push("Inactive: memory freed");
  else if (tab.status === "loading") notes.push("Loading…");
  for (const n of notes) card.append(cardLine("hc-note", n));
  card.hidden = false;
  placeCard(el);
  const mem = tab.discarded ? null : await memoryOf(tab);
  if (mem && cardFor === el) { card.append(cardLine("hc-note", "Memory usage: " + mem)); placeCard(el); }
}

function placeCard(el) {
  const r = el.getBoundingClientRect();
  const h = card.offsetHeight, edge = 4;
  card.style.left = edge + "px";
  card.style.width = innerWidth - edge * 2 + "px";
  let y = r.bottom + 4;
  if (y + h > innerHeight - edge) y = Math.max(edge, r.top - h - 4);
  card.style.top = y + "px";
}

function hideCard() { clearTimeout(cardTimer); cardTimer = 0; cardFor = null; card.hidden = true; }

document.addEventListener("mouseover", (e) => {
  const el = e.target.closest?.(".row[data-id], .pin[data-id]");
  if (el === cardFor || (!el && !cardFor)) return;
  clearTimeout(cardTimer);
  if (!el) return hideCard();
  if (e.target.closest(".actions")) return hideCard();
  if (!card.hidden) return showCard(el); // already showing: switch instantly
  cardTimer = setTimeout(() => showCard(el), 450);
});
document.documentElement.addEventListener("mouseleave", hideCard);
for (const ev of ["mousedown", "dragstart", "contextmenu", "wheel", "keydown", "scroll"]) {
  document.addEventListener(ev, hideCard, true);
}
