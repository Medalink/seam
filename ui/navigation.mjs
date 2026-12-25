const VIEWS = { studio: "Studio", projects: "Projects", settings: "Settings", releases: "Releases" };
const links = document.querySelectorAll(".sd-rail-item");
const content = document.querySelector(".sd-shell-content");
const sections = content.querySelectorAll(":scope > [data-view]");

function navigate() {
  const name = location.hash.slice(1);
  const view = Object.hasOwn(VIEWS, name) ? name : "studio";
  document.documentElement.dataset.view = view;
  document.getElementById("section-label").textContent = VIEWS[view];
  document.getElementById("bar-section")?.replaceChildren(VIEWS[view]);
  for (const link of links) {
    if (link.hash === `#${view}`) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  for (const section of sections) section.hidden = section.dataset.view !== view;
  content.scrollTop = 0;
  document.dispatchEvent(new CustomEvent("seam:view", { detail: view }));
}

window.addEventListener("hashchange", () => {
  navigate();
  document.getElementById("main").focus();
});
navigate();

export function watchFrames(fps) {
  const spark = document.getElementById("bar-spark");
  const bars = document.getElementById("bar-bars");
  const shares = document.getElementById("bar-shares");
  const reading = document.getElementById("bar-fps");
  const used = document.getElementById("bar-share-used");
  const headroom = document.getElementById("bar-share-headroom");
  const idle = document.getElementById("bar-share-idle");
  const label = document.getElementById("bar-share-label");
  if (!spark || !bars || !shares || !reading || !used || !headroom || !idle || !label) return () => {};

  const samples = [];
  const percent = value => Math.min(100, Math.round(value / 60 * 100));
  return fps.subscribe(value => {
    samples.push(value);
    if (samples.length > 12) samples.shift();
    spark.dataset.values = samples.length === 1 ? `${value} ${value}` : samples.join(" ");
    reading.textContent = `${value} fps`;
    for (const [index, bar] of Array.from(bars.children).entries()) {
      const sample = samples.at(index - bars.childElementCount);
      bar.style.setProperty("--v", percent(sample ?? 0));
      if (sample < 20) bar.dataset.tone = "danger";
      else if (sample < 58) bar.dataset.tone = "warning";
      else delete bar.dataset.tone;
    }

    const pct = percent(value);
    const idlePct = value === 0 ? 100 : 0;
    used.style.setProperty("--v", `${100 - pct - idlePct}%`);
    headroom.style.setProperty("--v", `${pct}%`);
    idle.style.setProperty("--v", `${idlePct}%`);
    label.textContent = `${pct}% of 60 fps`;
    shares.setAttribute("aria-label", `${value} fps, ${pct}% of the 60 fps target`);
  });
}
