"use client";

/** iOS interrupts Web Audio under the lock screen. Includes desktop-mode iPad. */
export function lockScreenAudioDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  if (/iP(hone|od|ad)/.test(navigator.userAgent ?? "")) return true;
  return navigator.platform === "MacIntel" && (navigator.maxTouchPoints ?? 0) > 1;
}

export function browserAudioSession() {
  if (typeof navigator === "undefined") return undefined;
  try {
    return (navigator as Navigator & { audioSession?: EventTarget & { type: string } }).audioSession;
  } catch {
    return undefined;
  }
}

const microphones = new Set<symbol>();
const players = new Set<symbol>();

/** Check before creating or resuming even a silent graph. WebKit maps ambient
 * and transient to AVAudioSessionCategoryAmbient, which mixes on iOS. */
export function allowSharedAudio(): boolean {
  const type = microphones.size ? "play-and-record" : players.size ? "playback" : "ambient";
  try {
    const session = browserAudioSession();
    if (session && typeof session.type === "string") {
      if (session.type !== type) session.type = type;
      if (session.type === type) return true;
    }
  } catch { /* Safari can refuse an override. */ }
  return type !== "ambient" || !lockScreenAudioDevice();
}

/** One release per start. A late cleanup can only release its own session. */
export function holdAudioSession(type: "play-and-record" | "playback"): () => void {
  const owners = type === "play-and-record" ? microphones : players;
  const owner = Symbol();
  owners.add(owner);
  allowSharedAudio();
  return () => {
    if (owners.delete(owner)) allowSharedAudio();
  };
}

type NativeMedia = HTMLMediaElement & {
  // Safari exposes a live list, initially empty until metadata arrives.
  audioTracks?: EventTarget & ArrayLike<{ enabled: boolean }>;
};

/** React ref for native media controls. Each mounted source owns its playback. */
export function mediaPlaybackRef(media: NativeMedia | null) {
  if (!media || !lockScreenAudioDevice()) return;
  const controller = new AbortController();
  const { signal } = controller;
  const tracks = media.audioTracks;
  let release: (() => void) | undefined;
  let playing = false;
  const sync = () => {
    if (playing && !media.muted && media.volume > 0 && (!tracks || Array.from(tracks).some(track => track.enabled))) {
      release ??= holdAudioSession("playback");
    } else {
      release?.();
      release = undefined;
    }
  };
  const start = () => { playing = true; sync(); };
  const stop = () => { playing = false; sync(); };
  for (const event of ["play", "playing"]) media.addEventListener(event, start, { signal });
  for (const event of ["pause", "ended", "error", "emptied"]) media.addEventListener(event, stop, { signal });
  for (const event of ["loadedmetadata", "volumechange"]) media.addEventListener(event, sync, { signal });
  for (const event of ["addtrack", "removetrack", "change"]) tracks?.addEventListener(event, sync, { signal });
  return () => { controller.abort(); stop(); };
}
