const video = document.querySelector("video");
const poster = document.querySelector(".poster");
const watch = document.querySelector(".watch");
const picker = document.querySelector(".pick");
const toggle = document.querySelector(".toggle");
const list = document.querySelector("#chapters");
const chapters = [...list.querySelectorAll("button")];

// The two original soundtracks end at different times. Each page adds its
// own timed epilogue, shared by the player's captions and the transcript.
const captions = window.filmCaptions.trim() + "\n\n" + document.querySelector("#epilogue").textContent.trim();
const track = document.createElement("track");
track.kind = "captions";
track.srclang = document.documentElement.lang;
track.label = track.srclang === "uk" ? "Українська" : "English";

const paragraphs = chapters.map(button => {
  const start = Math.round(Number(button.dataset.start));
  const time = document.createElement("time");
  time.dateTime = "PT" + button.dataset.start + "S";
  time.textContent = Math.floor(start / 60) + ":" + String(start % 60).padStart(2, "0");
  button.prepend(time);
  const paragraph = document.createElement("p");
  button.after(paragraph);
  button.addEventListener("click", () => play(Number(button.dataset.start)));
  return paragraph;
});

// Let the player wrap the source subtitles at the actual video width.
// The top band keeps the captions clear of the results and native controls.
const cues = ["WEBVTT"];
for (const block of captions.split(/\n\n+/).slice(1)) {
  const [id, timing, ...lines] = block.split("\n");
  const text = lines.join(" ");
  cues.push(`${id}\n${timing} line:0%\n${text}`);
  const [hours, minutes, seconds] = timing.split(" ")[0].split(":").map(Number);
  const start = hours * 3600 + minutes * 60 + seconds;
  const index = chapters.findLastIndex(button => Number(button.dataset.start) <= start);
  const paragraph = paragraphs[index];
  paragraph.append((paragraph.textContent ? " " : "") + text);
}
track.src = URL.createObjectURL(new Blob([cues.join("\n\n") + "\n"], { type: "text/vtt" }));
track.default = true;
video.append(track);

toggle.addEventListener("click", () => {
  list.hidden = !list.hidden;
  toggle.setAttribute("aria-expanded", String(!list.hidden));
  if (!list.hidden) {
    video.pause();
    list.scrollIntoView({ block: "start" });
  } else {
    video.scrollIntoView({ block: "nearest" });
  }
});

let requestedStart = 0;
let localFile;

function chooseFilm() {
  list.hidden = true;
  toggle.setAttribute("aria-expanded", "false");
  picker.hidden = false;
  picker.querySelector("input").focus();
}

async function play(start) {
  requestedStart = start;
  if (video.error) return chooseFilm();
  video.currentTime = start;
  try {
    await video.play();
  } catch (error) {
    if (video.error) chooseFilm();
    else if (error.name !== "AbortError") watch.hidden = false;
    return;
  }
  poster.hidden = watch.hidden = true;
  picker.hidden = list.hidden = true;
  toggle.setAttribute("aria-expanded", "false");
  video.controls = true;
  video.focus({ preventScroll: true });
  video.scrollIntoView({ block: "nearest" });
}

watch.addEventListener("click", () => play(0));
picker.querySelector("input").addEventListener("change", event => {
  const [file] = event.target.files;
  if (!file) return;
  if (localFile) URL.revokeObjectURL(localFile);
  localFile = URL.createObjectURL(file);
  video.src = localFile;
  play(requestedStart);
});
