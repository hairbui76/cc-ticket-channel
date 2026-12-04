// Applies the stored theme before the first paint (a classic script, so it runs before the body
// renders). app.js owns the Light / Dark / System control; keep this in step with themeChoice and
// resolveTheme in logic.js. No stored choice means light.
(() => {
  let choice = "light";
  try {
    const stored = localStorage.getItem("tc-theme");
    if (stored === "dark" || stored === "system") choice = stored;
  } catch { /* storage blocked: light */ }
  const dark = choice === "dark" || (choice === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
})();
