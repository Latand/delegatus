const player = document.querySelector("video");
let chapterStart = 0;
function selectTime(stamp) {
  const [minutes, seconds] = stamp.split(":").map(Number);
  chapterStart = minutes * 60 + seconds;
  if (player.readyState >= 1) player.currentTime = chapterStart;
}

for (const link of document.querySelectorAll("[data-seek]")) {
  link.addEventListener("click", () => selectTime(link.textContent));
}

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
    if (selected) selectTime(selected.querySelector(".stamp").textContent);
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
const picker = document.querySelector(".screen input");
const play = document.querySelector(".play");
play.addEventListener("click", () => picker.click());
player.addEventListener("loadedmetadata", () => { player.currentTime = chapterStart; });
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
  play.hidden = true;
  player.controls = true;
  player.play().catch(() => player.focus());
});

const copyButton = document.querySelector("[data-copy]");
const initialLabel = copyButton.textContent;
let resetLabel;
copyButton.addEventListener("click", async () => {
  const command = document.querySelector(".command code");
  try {
    await navigator.clipboard.writeText(command.textContent);
    copyButton.textContent = copyButton.dataset.done;
    clearTimeout(resetLabel);
    resetLabel = setTimeout(() => { copyButton.textContent = initialLabel; }, 1800);
  } catch {
    const range = document.createRange();
    range.selectNodeContents(command);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }
});
