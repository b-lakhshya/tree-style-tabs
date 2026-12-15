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
