// Keep the illustrated chapters readable in order when scripting is unavailable.
const chapterLinks = [...document.querySelectorAll("[data-chapter]")];
if (chapterLinks.length) {
  const languageLinks = document.querySelectorAll(".languages a");
  function showChapter() {
    const selected = chapterLinks.find(link => link.hash === location.hash);
    // Film and install are regular in-page anchors. Keep the current chapter.
    const active = selected || chapterLinks.find(link => link.hasAttribute("aria-current")) || chapterLinks[0];
    for (const link of chapterLinks) {
      document.getElementById(link.hash.slice(1)).hidden = link !== active;
      if (link === active) link.setAttribute("aria-current", "step");
      else link.removeAttribute("aria-current");
    }
    for (const link of languageLinks) link.hash = active.hash;
  }
  for (const link of chapterLinks) {
    link.addEventListener("click", event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (link.hash !== location.hash) history.pushState(null, "", link.hash);
      showChapter();
    });
  }
  window.addEventListener("hashchange", showChapter);
  showChapter();
}

// Selecting the local film gives the native player a source for this visit.
const picker = document.querySelector(".file-action input");
const player = document.querySelector("video");
let filmUrl;
picker.addEventListener("change", () => {
  const file = picker.files[0];
  if (!file) return;
  if (filmUrl) URL.revokeObjectURL(filmUrl);
  filmUrl = URL.createObjectURL(file);
  player.src = filmUrl;
  if (!player.querySelector("track")) {
    const captions = document.createElement("track");
    captions.kind = "captions";
    captions.srclang = document.documentElement.lang;
    captions.label = captions.srclang === "en" ? "English" : "Українська";
    captions.src = URL.createObjectURL(new Blob([window.filmCaptions], { type: "text/vtt" }));
    player.append(captions);
  }
  player.controls = true;
  player.play().catch(() => player.focus());
});
