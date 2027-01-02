// The hero's film: the poster until a click, then the browser's own player
// with captions on. The chapter list seeks the film and reads its narration.
// Names, chapter starts and narration come from film-data.js, which
// build.ts writes; the words around them from copy.js. Classic script.
(function () {
  "use strict";

  const figure = document.querySelector("[data-film]");
  if (!figure) return;
  const films = (window.DLG && window.DLG.film) || {};
  const strings = window.DLG.copy.strings;
  const root = document.documentElement;
  const video = figure.querySelector("video");
  const poster = figure.querySelector(".poster");
  const watch = figure.querySelector(".watch");
  const length = figure.querySelector("[data-film-length]");
  const toggle = figure.querySelector(".toggle");
  const failure = figure.querySelector("[data-film-error]");
  const list = document.getElementById("chapters");
  const chapters = [...list.querySelectorAll("[data-chapter]")];

  let lang = null;
  let film = null;

  const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

  // The poster stands again, the player is gone and nothing is loaded.
  function reset() {
    video.pause();
    video.controls = false;
    video.removeAttribute("src");
    video.load();
    poster.hidden = false;
    watch.hidden = !film.src;
    figure.toggleAttribute("data-playing", false);
  }

  // A film that did not load says so in an alert; Watch and the chapters stay
  // in place to try again. An empty alert takes no room.
  function fail(failed) {
    failure.textContent = failed ? strings[lang]["player.error"] : "";
    figure.toggleAttribute("data-failed", failed);
  }

  function setLanguage(next) {
    if (next === lang || !films[next]) return;
    lang = next;
    film = films[lang];
    reset();
    fail(false);
    figure.toggleAttribute("data-no-film", !film.src);
    length.textContent = ` · ${clock(film.duration)}`;
    for (const track of video.querySelectorAll("track")) track.remove();
    const track = document.createElement("track");
    track.kind = "captions";
    track.srclang = lang;
    track.label = strings[lang]["film.track"];
    track.src = film.captions;
    track.default = true;
    video.append(track);
    chapters.forEach((button, index) => {
      const start = film.chapters[index];
      const time = button.querySelector("time");
      time.dateTime = `PT${start}S`;
      time.textContent = clock(Math.round(start));
      button.disabled = !film.src;
      button.nextElementSibling.textContent = film.transcript[index];
    });
  }

  function showCaptions() {
    for (const track of video.textTracks) track.mode = track.language === lang ? "showing" : "disabled";
  }

  async function play(start) {
    if (!film.src) return;
    fail(false);
    if (video.getAttribute("src") !== film.src) video.src = film.src;
    video.currentTime = start;
    showCaptions();
    try {
      await video.play();
    } catch (error) {
      // A play the browser refused leaves the poster and its button in place;
      // one that could not load the film also says so.
      if (error && error.name === "AbortError") return;
      reset();
      if (!error || error.name !== "NotAllowedError") fail(true);
      return;
    }
    poster.hidden = watch.hidden = true;
    list.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
    video.controls = true;
    figure.toggleAttribute("data-playing", true);
    video.focus({ preventScroll: true });
    video.scrollIntoView({ block: "nearest" });
  }

  // A film that cannot load gives the poster back and says so.
  video.addEventListener("error", () => {
    if (!video.getAttribute("src")) return;
    reset();
    fail(true);
  });

  watch.addEventListener("click", () => play(0));
  chapters.forEach((button, index) => button.addEventListener("click", () => play(film.chapters[index])));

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

  document.addEventListener("dlg:lang", (event) => setLanguage(event.detail));
  setLanguage(root.lang === "uk" ? "uk" : "en");
})();
