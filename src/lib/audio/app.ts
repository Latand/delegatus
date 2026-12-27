"use client";

import { primeAudio, resetSharedAudioForTests, sharedAudioContext } from "@/lib/chime";
import { documentHidden, phoneClassDevice } from "@/lib/client/hiddenTraffic";

import { clearSoundCaptions, pushSoundCaption } from "./captions";
import { createAmbientLoop, CUE_DUCK, loopGain, SPEECH_DUCK, type AmbientLoop, type LoopTransport, type Speaker } from "./ambientLoop";
import { createCuePlayer, type CallTonesRequest, type CueContext, type CueOutcome, type CuePlayer, type CueTransport } from "./cuePlayer";
import type { LaneTimers } from "./eventLane";
import { typingAssetAll, type CueRequest } from "./cues";
import { createFocusOwner, watchFocusOwner, type FocusOwner } from "./focusOwner";
import { createLockScreenBed, watchLockScreenBed, type LockScreenBed } from "./lockScreenBed";
import { AMBIENT_LOOP_ASSET, ambientLoopConfigured } from "./loopAsset";
import { createMediaElementLoopTransport, type MediaElementClock, type MediaElementLike, type MediaElementLoopTransport } from "./mediaElementLoop";
import { audioPrefs, subscribeAudioPrefs } from "./prefs";
import { browserAudioSession, holdAudioSession, lockScreenAudioDevice } from "./session";
import { encodeWav, type PcmSource } from "./wavEncode";
import { createWebAudioTransports, type AudioContextLike } from "./webAudioTransport";

/**
 * The app's one cue player and one ambient loop.
 *
 * Module singletons on purpose, and for the same reason the pane registry in
 * `@/lib/chime` is one: de-duplication and the overlap cap are only meaningful
 * across the WHOLE tab. Two players would each dedupe correctly and still play
 * the same event twice — which is exactly the bug the identity keys exist to
 * prevent, reintroduced one layer up.
 */

/** Retry cadence while the bed is wanted but the graph is not ready yet — a
    locked context before the first gesture, or a buffer still decoding. */
const AMBIENT_RETRY_MS = 700;
/** Give up after this many retries (~21s): something is wrong with the asset,
    and a retry loop that never ends is worse than a silent bed. */
const AMBIENT_RETRY_LIMIT = 30;

/* The structural view in `webAudioTransport` is a subset of the real Web Audio
   surface, but `AudioBufferSourceNode.onended`'s event parameter makes the two
   only assignable through `unknown`. One cast, at this boundary, so the fake
   context in the tests stays a plain object. */
const transports = createWebAudioTransports(() => sharedAudioContext() as unknown as AudioContextLike | null);

let player: CuePlayer | null = null;
let loop: AmbientLoop | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retries = 0;
let stopWatchingPrefs: (() => void) | null = null;
let releaseMusic: (() => void) | null = null;
let releaseCall: (() => void) | null = null;
let loopTransport: LoopTransport | null = null;
let cueTransport: CueTransport | null = null;
let cueTimers: LaneTimers | undefined;
let voiceSettlePending = false;
const voiceOwners = new Set<unknown>();
/** Who each mounted surface last reported talking, in the order they took the
    floor. A `Map` because the duck belongs to whoever is speaking NOW, and one
    card falling silent must not speak for another. */
const speakingOwners = new Map<unknown, Speaker>();

/**
 * Run `settle` once the current commit is finished.
 *
 * A microtask, not a timer: React destroys and creates effects for one commit in
 * a single synchronous pass, so this is the first moment at which the lease set
 * is known to be complete — and it is still the same tick, so a call that really
 * ended fades out with no perceptible delay.
 */
function defer(settle: () => void): void {
  if (typeof queueMicrotask === "function") queueMicrotask(settle);
  else setTimeout(settle, 0);
}

function watchPrefs(): void {
  if (stopWatchingPrefs) return;
  /* Turning the master (or either music switch) off has to stop a sounding bed
     now, not at the next call — and turning one on is a fresh intent, so it gets
     a fresh retry budget rather than the remains of an earlier one. */
  stopWatchingPrefs = subscribeAudioPrefs(() => {
    retries = 0;
    /* A mute empties the event lane's queue: nothing waits to sound after it. */
    if (!audioPrefs().cuesEnabled) {
      player?.clearQueue();
      clearSoundCaptions();
    }
    if (voiceOwners.size) primeLockScreen();
    ensureAmbientLoop();
  });
}

export function ambientLoop(): AmbientLoop {
  loop ??= createAmbientLoop({
    asset: AMBIENT_LOOP_ASSET,
    transport: loopTransport ?? transports.loop,
    prefs: audioPrefs,
    onWanted: musicWanted,
  });
  watchPrefs();
  return loop;
}

export { lockScreenAudioDevice };

/** The bed can start on a preference change, a call edge or a duck release. */
function musicWanted(wanted: boolean): void {
  if (wanted) releaseMusic ??= holdAudioSession("playback");
  else {
    releaseMusic?.();
    releaseMusic = null;
  }
}

/** What a test may replace under the lock screen; everything else is the real thing. */
interface LockScreenSeam {
  hidden: () => boolean;
  /** A ready-made transport; without one the real transport is built on the rest of the seam. */
  element?: MediaElementLoopTransport;
  createElement?: () => MediaElementLike | null;
  clock?: MediaElementClock;
  /** The decoded track, in place of the Web Audio graph's. */
  decoded?: (src: string) => Partial<PcmSource> | null;
  now?: () => number;
}

let lockScreenOverride: LockScreenSeam | null = null;
let lockScreen: LockScreenBed | null = null;
let lockScreenLoop: AmbientLoop | null = null;
let elementTransport: MediaElementLoopTransport | null = null;
/** The ladder's level copies of the track, as made for one resting level. */
let baked: { src: string; key: string; urls: readonly string[]; at: number } | null = null;
/** Copies of a replaced ladder, kept until the elements have moved off them. */
const staleBaked = new Set<string>();
let rebakeTimer: (() => void) | null = null;
/** A slider drag is a stream of level changes; re-encode the track at most this often. */
const REBAKE_INTERVAL_MS = 750;
/**
 * The rungs a phone whose element ignores `volume` ducks and fades between, as
 * fractions of the resting level: resting, the priority-cue duck, the speech
 * duck, and one more step so a fade-out ends on a whisper rather than a duck.
 */
const LOCKED_VOLUME_RUNGS = [1, CUE_DUCK, SPEECH_DUCK, 0.1] as const;

/** The track once per gain, as sources a locked-volume element can play. */
function bakedSources(src: string, gains: readonly number[]): readonly string[] | null {
  const now = lockScreenOverride?.now ?? Date.now;
  const levels = gains.map((gain) => Math.round(gain * 10_000) / 10_000);
  const key = levels.join(",");
  if (baked && baked.src === src && baked.key === key) return baked.urls;
  if (baked && baked.src === src && now() - baked.at < REBAKE_INTERVAL_MS) {
    /* Keep the last copies for now and come back for the level the drag settles on. */
    if (rebakeTimer === null) {
      const settle = () => {
        rebakeTimer = null;
        lockScreenBed()?.sync();
      };
      const seam = lockScreenOverride?.clock;
      if (seam) {
        const handle = seam.schedule(settle, REBAKE_INTERVAL_MS);
        rebakeTimer = () => seam.cancel(handle);
      } else {
        const handle = setTimeout(settle, REBAKE_INTERVAL_MS);
        rebakeTimer = () => clearTimeout(handle);
      }
    }
    return baked.urls;
  }
  const decoded = lockScreenOverride?.decoded ? lockScreenOverride.decoded(src) : (transports.decoded(src) as unknown as Partial<PcmSource> | null);
  if (!decoded || typeof decoded.getChannelData !== "function" || typeof URL === "undefined" || typeof Blob === "undefined") return null;
  const urls: string[] = [];
  try {
    for (const level of levels) urls.push(URL.createObjectURL(new Blob([encodeWav(decoded as PcmSource, level)], { type: "audio/wav" })));
  } catch {
    for (const url of urls) URL.revokeObjectURL(url);
    return null;
  }
  /* The elements still play the old copies; they let go when they move. */
  if (baked) for (const url of baked.urls) staleBaked.add(url);
  baked = { src, key, urls, at: now() };
  return urls;
}

/** An element moved off `source`: a replaced copy can be freed now. */
function releaseBaked(source: string): void {
  if (staleBaked.delete(source)) URL.revokeObjectURL(source);
}

function realElementTransport(): MediaElementLoopTransport {
  elementTransport ??= createMediaElementLoopTransport({
    createElement:
      lockScreenOverride?.createElement ?? (() => (typeof document === "undefined" ? null : (document.createElement("audio") as unknown as MediaElementLike))),
    clock: lockScreenOverride?.clock ?? {
      now: () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
      schedule: (run, ms) => setTimeout(run, ms) as unknown as number,
      cancel: (handle) => clearTimeout(handle),
    },
    restingGain: () => loopGain(audioPrefs().loopVolume),
    levelRungs: LOCKED_VOLUME_RUNGS,
    restingSources: bakedSources,
    released: releaseBaked,
  });
  return elementTransport;
}

/** The lock-screen hand-over for this tab, or `null` on a device that needs none. */
function lockScreenBed(): LockScreenBed | null {
  if (!ambientLoopConfigured(AMBIENT_LOOP_ASSET)) return null;
  const bed = ambientLoop();
  if (lockScreen && lockScreenLoop === bed) return lockScreen;
  lockScreen?.dispose();
  lockScreen = null;
  lockScreenLoop = null;
  /* A test bed on a fake transport gets a lock screen only when it asks for one. */
  if (loopTransport && !lockScreenOverride) return null;
  if (!lockScreenOverride && !lockScreenAudioDevice()) return null;
  const front = bed.transport();
  lockScreen = createLockScreenBed({
    bed,
    front,
    element: lockScreenOverride?.element ?? realElementTransport(),
    asset: AMBIENT_LOOP_ASSET as string,
    hidden: lockScreenOverride?.hidden ?? documentHidden,
    inCall: () => voiceOwners.size > 0,
    schedule: (run, ms) => setTimeout(run, ms) as unknown as number,
    cancel: (handle) => clearTimeout(handle),
  });
  lockScreenLoop = bed;
  return lockScreen;
}

/** Test seam: give the bed a lock screen on a fake element and a fake visibility. */
export function configureLockScreenForTests(options: LockScreenSeam | null): void {
  lockScreen?.dispose();
  lockScreen = null;
  lockScreenLoop = null;
  elementTransport = null;
  baked = null;
  staleBaked.clear();
  rebakeTimer?.();
  rebakeTimer = null;
  lockScreenOverride = options;
}

/** A page-lifecycle event reached this tab: the bed may need to move or replay. */
export function ambientLifecycle(): void {
  lockScreenBed()?.lifecycle();
}

/**
 * Test seam: run the bed on a fake transport.
 *
 * The ownership rules that decide when the bed starts and stops live HERE, above
 * the loop controller, so a test that only drives `createAmbientLoop` cannot see
 * them. `null` restores the real Web Audio backend.
 */
export function configureAmbientTransportForTests(transport: LoopTransport | null): void {
  loopTransport = transport;
  loop = null;
  if (transport) watchPrefs();
}

/** This tab's claim on the device's event sounds (§8 of docs/design/sound-redesign.md). */
let eventTab: FocusOwner | null = null;
function focusOwner(): FocusOwner {
  eventTab ??= createFocusOwner({
    storage: () => {
      try {
        return typeof window === "undefined" ? null : window.localStorage;
      } catch {
        return null;
      }
    },
    now: () => Date.now(),
    tabId: typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`,
  });
  return eventTab;
}

/** Claim, refresh and release this tab's key while the page lives. Returns the cleanup. */
export function watchEventTab(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") return () => undefined;
  return watchFocusOwner(focusOwner(), window, document);
}

function cueContext(): CueContext {
  return {
    hidden: documentHidden(),
    phone: phoneClassDevice(),
    voiceCall: voiceOwners.size > 0,
    ownsEvents: () => focusOwner().owns(),
  };
}

export function cuePlayer(): CuePlayer {
  player ??= createCuePlayer({
    transport: cueTransport ?? transports.cues,
    timers: cueTimers,
    prefs: audioPrefs,
    context: cueContext,
    /* S6 and S7 duck the opt-in music bed. */
    onPriorityCue: (cue) => ambientLoop().duckForCue(cue),
    /* The caption of each event sound that really started (docs/design/sound-captions.md). */
    onPlayed: (sound, batch, captions) => pushSoundCaption({ sound, batch, captions }),
  });
  /* A voice that was already audible when the player was first built holds it too. */
  if (voiceAudible()) player.setSpeaking(true);
  watchPrefs();
  return player;
}

/**
 * Play one of the voice companion's call sounds (connect, disconnect, timer,
 * tick, give-up) on the tab's shared audio graph, at once. The master sound
 * switch governs it; the event lane's rules do not.
 */
export function playCallTones(request: CallTonesRequest): CueOutcome {
  return cuePlayer().playTones(request);
}

/** Wake the shared audio graph on the Talk tap, the user activation the browser needs. */
export function prepareCallAudio(): void {
  try {
    const audio = sharedAudioContext();
    if (audio && audio.state !== "running") void audio.resume().catch(() => undefined);
  } catch { /* a locked graph is the normal case before a gesture */ }
  /* The same tap unlocks the element that carries the bed through a lock. */
  primeLockScreen();
}

/** Prime the lock-screen element; a refusal is tried again on the next gesture. */
function primeLockScreen(): void {
  const { cuesEnabled, loopEnabled } = audioPrefs();
  if (!cuesEnabled || !loopEnabled) return;
  try {
    void lockScreenBed()?.prime().catch(() => undefined);
  } catch { /* the next gesture primes it */ }
}

/** Someone is talking in a connected call: event sounds wait. */
function voiceAudible(): boolean {
  return voiceOwners.size > 0 && speakingOwners.size > 0;
}

function syncLaneHold(): void {
  player?.setSpeaking(voiceAudible());
}

/** Play one cue for one logical event. Safe to call from anywhere, any number
    of times: the identity decides whether anything sounds. */
export function playCue(request: CueRequest): CueOutcome {
  return cuePlayer().play(request);
}

/**
 * Bring the bed into line with the current settings, and keep trying while it is
 * wanted but the graph is not ready — a persisted "enabled" must resume by
 * itself on the next connected call, and the only thing allowed to delay that is
 * the autoplay policy.
 */
export function ensureAmbientLoop(): void {
  const bed = ambientLoop();
  bed.refresh();
  lockScreenBed()?.sync();
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (!bed.wanted() || bed.state().playing) {
    retries = 0;
    return;
  }
  if (retries >= AMBIENT_RETRY_LIMIT) return;
  retries += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    ensureAmbientLoop();
  }, AMBIENT_RETRY_MS);
}

/**
 * One mounted realtime surface went live or ended.
 *
 * Ownership matters because several conversation cards can mount composers in
 * the same tab. A card may release only its own lease; the ambient bed remains
 * connected while any other live call still owns one.
 *
 * The LAST lease going away is settled at the end of the tick rather than on the
 * spot, because a card switch is not one event but two. The focused card is a
 * keyed element, and React replaces a keyed subtree by destroying the old
 * effects and only then creating the new ones — so between the two the count is
 * legitimately zero, in the same commit, with the operator still in the same
 * call. Acting on that instant is what makes the music fade out and restart
 * under a swipe. A call that has genuinely ended stays ended: nothing takes the
 * lease over, and the settle lands a microtask later.
 */
export function setVoiceConnected(owner: unknown, connected: boolean): void {
  if (connected) {
    /* The companion is about to speak: queued event sounds would talk over it. */
    if (voiceOwners.size === 0) player?.clearQueue();
    voiceOwners.add(owner);
  } else {
    voiceOwners.delete(owner);
    /* A card that stopped talking (or unmounted) is not talking, whatever it
       said last: leaving its duck behind would hold the music down for the card
       that took over. */
    speakingOwners.delete(owner);
  }
  retries = 0;
  syncLaneHold();
  if (voiceOwners.size > 0) {
    settleVoiceConnection();
    return;
  }
  if (voiceSettlePending) return;
  voiceSettlePending = true;
  defer(() => {
    voiceSettlePending = false;
    settleVoiceConnection();
  });
}

/** Whoever is talking anywhere, most recent first. */
function currentSpeaker(): Speaker | null {
  let latest: Speaker | null = null;
  for (const speaker of speakingOwners.values()) latest = speaker;
  return latest;
}

function settleVoiceConnection(): void {
  if (voiceOwners.size) releaseCall ??= holdAudioSession("play-and-record");
  const bed = ambientLoop();
  bed.setVoiceConnected(voiceOwners.size > 0);
  bed.setSpeaking(voiceOwners.size > 0 ? currentSpeaker() : null);
  ensureAmbientLoop();
  if (!voiceOwners.size) {
    releaseCall?.();
    releaseCall = null;
  }
}

/**
 * One mounted realtime surface's participant started or stopped talking.
 *
 * Owner-scoped for the same reason the connection is: with two composers
 * mounted, the silent one must not release the duck the talking one is holding.
 * The most recent speaker wins, so a barge-in ducks under whoever took the floor
 * rather than under whichever card re-rendered last.
 */
export function setVoiceSpeaking(owner: unknown, speaker: Speaker | null): void {
  speakingOwners.delete(owner);
  if (speaker) speakingOwners.set(owner, speaker);
  ambientLoop().setSpeaking(voiceOwners.size > 0 ? currentSpeaker() : null);
  /* The event lane takes the same signal: no earcon over a voice, and 300 ms after it. */
  syncLaneHold();
}

/**
 * Unlock audio on the first real user gesture and warm the cue buffers.
 *
 * Nothing before that gesture may throw or complain: a browser refusing audio to
 * a page nobody has touched is normal, not an error. Returns the listener
 * cleanup, and also primes the shared synthesized chimes so one gesture unlocks
 * everything.
 */
export function unlockAudioOnGesture(): () => void {
  const stopPriming = primeAudio();
  if (typeof window === "undefined") return stopPriming;
  const unlock = () => {
    transports.warm(typingAssetAll());
    if (voiceOwners.size) primeLockScreen();
    /* A device that has already opted in gets its bed the moment it is allowed
       one — the gesture is the last thing standing between the two. Music in the
       Viewer is wanted from the first paint, so the retry budget may well have
       burned out waiting for exactly this gesture: the attempt that follows it
       is a fresh one, not the tail of an exhausted run. */
    retries = 0;
    ensureAmbientLoop();
  };
  window.addEventListener("pointerdown", unlock, { passive: true });
  window.addEventListener("keydown", unlock);
  const stopLifecycle = lockScreenAudioDevice() && typeof document !== "undefined"
    ? watchLockScreenBed(ambientLifecycle, window, document, audioSessionTarget())
    : () => undefined;
  return () => {
    stopPriming();
    stopLifecycle();
    window.removeEventListener("pointerdown", unlock);
    window.removeEventListener("keydown", unlock);
  };
}

/** Safari's `navigator.audioSession`, which reports interruptions; absent elsewhere. */
function audioSessionTarget(): EventTarget | null {
  const session = browserAudioSession();
  return typeof session?.addEventListener === "function" ? session : null;
}

/** Whether the loop controls belong on screen at all. */
export function ambientLoopAvailable(): boolean {
  return ambientLoopConfigured();
}

/** Test seam: play cues and call sounds on a fake transport, optionally on a fake clock. `null` restores the real Web Audio backend and real timers. */
export function configureCueTransportForTests(transport: CueTransport | null, timers?: LaneTimers): void {
  cueTransport = transport;
  cueTimers = transport ? timers : undefined;
  player?.reset();
  player = null;
}

/** Test/teardown seam. */
export function resetAppAudioForTests(): void {
  resetSharedAudioForTests();
  player?.reset();
  player = null;
  eventTab = null;
  loop = null;
  loopTransport = null;
  lockScreen?.dispose();
  lockScreen = null;
  lockScreenLoop = null;
  lockScreenOverride = null;
  rebakeTimer?.();
  rebakeTimer = null;
  baked = null;
  staleBaked.clear();
  elementTransport = null;
  cueTransport = null;
  cueTimers = undefined;
  stopWatchingPrefs?.();
  stopWatchingPrefs = null;
  musicWanted(false);
  releaseCall?.();
  releaseCall = null;
  voiceSettlePending = false;
  voiceOwners.clear();
  speakingOwners.clear();
  retries = 0;
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = null;
  transports.reset();
}
