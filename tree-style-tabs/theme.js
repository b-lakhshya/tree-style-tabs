// Runs before first paint (loaded in <head>) so the chosen theme never flashes the wrong colors.
// "system" = no attribute: the stylesheet follows Chrome / the OS via prefers-color-scheme.
const saved = localStorage.getItem("tst-theme");
if (saved === "light" || saved === "dark") document.documentElement.dataset.theme = saved;
