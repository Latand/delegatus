const guide = document.querySelector(".guide");
if (guide) {
  const scenes = [...guide.querySelectorAll(".scene")];
  const back = guide.querySelector("[data-back]");
  const next = guide.querySelector("[data-next]");
  const toggle = guide.querySelector("[data-toggle]");
  const count = guide.querySelector("output");
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
  let current = 0;
  let playing = !reduceMotion.matches;
  let timer;

  function show(index) {
    clearTimeout(timer);
    current = index;
    if (index === scenes.length - 1) playing = false;
    guide.classList.toggle("playing", playing);
    scenes.forEach((scene, i) => { scene.hidden = i !== index; });
    back.disabled = index === 0;
    next.disabled = index === scenes.length - 1;
    count.textContent = (index + 1) + " / " + scenes.length;
    toggle.textContent = playing ? toggle.dataset.pause : toggle.dataset.play;
    if (playing) timer = setTimeout(() => show(index + 1), 6500);
  }

  function stop() {
    playing = false;
    show(current);
  }
  back.addEventListener("click", () => { playing = false; show(current - 1); });
  next.addEventListener("click", () => { playing = false; show(current + 1); });
  toggle.addEventListener("click", () => {
    playing = !playing;
    show(current === scenes.length - 1 ? 0 : current);
  });
  reduceMotion.addEventListener("change", () => { if (reduceMotion.matches) stop(); });
  document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); });
  new IntersectionObserver(([entry]) => { if (!entry.isIntersecting) stop(); }).observe(guide);
  show(0);
}

const video = document.querySelector("video");
if (video) {
  const watch = document.querySelector("[data-watch]");
  const picker = document.querySelector(".pick");
  const track = document.createElement("track");
  track.kind = "captions";
  track.srclang = document.documentElement.lang;
  track.label = track.srclang === "uk" ? "Українська" : "English";
  track.src = URL.createObjectURL(new Blob([window.filmCaptions], { type: "text/vtt" }));
  video.append(track);

  function play() {
    video.controls = true;
    video.play().catch(() => {
      if (video.error) {
        video.controls = false;
        picker.hidden = false;
        picker.querySelector("input").focus();
      }
    });
  }
  watch.addEventListener("click", () => {
    if (video.error) {
      picker.hidden = false;
      picker.querySelector("input").focus();
      return;
    }
    play();
  });
  video.addEventListener("playing", () => {
    document.querySelector(".poster").hidden = true;
    watch.closest("figcaption").hidden = true;
    picker.hidden = true;
  });
  let selectedFile;
  picker.querySelector("input").addEventListener("change", event => {
    const [file] = event.target.files;
    if (!file) return;
    if (selectedFile) URL.revokeObjectURL(selectedFile);
    selectedFile = URL.createObjectURL(file);
    video.src = selectedFile;
    play();
  });
}
