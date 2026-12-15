// The theme is stored in this extension's localStorage; the side panel (same origin) picks the
// change up through the "storage" event, so it updates live without a reload.
const radios = document.querySelectorAll('input[name="theme"]');
const current = () => localStorage.getItem("tst-theme") || "system";

function apply(mode) {
  if (mode === "light" || mode === "dark") {
    localStorage.setItem("tst-theme", mode);
    document.documentElement.dataset.theme = mode;
  } else {
    localStorage.removeItem("tst-theme");
    delete document.documentElement.dataset.theme;
  }
}

for (const r of radios) {
  r.checked = r.value === current();
  r.onchange = () => apply(r.value);
}

// ---------- troubleshooting report ----------
// Versions, counts and tab numbers only; never URLs or titles. Shown in full so you can see what you share.
const $report = document.getElementById("report");
const $status = document.getElementById("status");
const linkCount = (snap) => (snap || []).reduce((n, w) => n + w.filter((e) => e.parent >= 0).length, 0);

async function buildReport() {
  const [local, session, tabs] = await Promise.all([
    chrome.storage.local.get(["parentLog", "snapshot", "snapshotBackup"]),
    chrome.storage.session.get(["parents", "collapsed"]),
    chrome.tabs.query({}),
  ]);
  const chromeVer = navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1] || "unknown";
  const head = [
    `Tree Style Tabs ${chrome.runtime.getManifest().version}`,
    `Chrome ${chromeVer} (${navigator.platform})`,
    `Tabs open: ${tabs.length}, in ${new Set(tabs.map((t) => t.windowId)).size} window(s)`,
    `Live parent links: ${Object.keys(session.parents || {}).length}, collapsed: ${Object.keys(session.collapsed || {}).length}`,
    `Saved snapshot links: ${linkCount(local.snapshot)}, backup snapshot links: ${linkCount(local.snapshotBackup)}`,
    "",
    "Log (oldest first):",
  ];
  const log = (local.parentLog || []).map((e) => JSON.stringify(e));
  return head.concat(log.length ? log : ["(empty)"]).join("\n");
}

async function refreshReport() { $report.textContent = await buildReport(); }

function say(msg) {
  $status.textContent = msg;
  setTimeout(() => { if ($status.textContent === msg) $status.textContent = ""; }, 2500);
}

document.getElementById("copy").onclick = async () => {
  try {
    await refreshReport();
    await navigator.clipboard.writeText($report.textContent);
    say("Copied");
  } catch {
    say("Couldn't copy: select the text below and copy it");
  }
};
document.getElementById("clear").onclick = async () => {
  await chrome.storage.local.remove("parentLog");
  await refreshReport();
  say("Log cleared");
};
refreshReport();
