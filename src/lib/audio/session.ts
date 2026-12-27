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
