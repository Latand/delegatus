"use client";

import { DUCK_ATTACK_SECONDS, type AmbientLoop, type LoopTransport } from "./ambientLoop";
import { SILENT_PRIMER, type MediaElementLoopTransport } from "./mediaElementLoop";

/**
 * Keeps the call's ambient bed sounding while an iPhone is locked (#717).
 *
 * In the foreground the bed plays on Web Audio, exactly as it does on a desktop.
 * During a connected call with the bed playing, a primed `<audio>` element
 * stands by, muted. When the page is hidden, the bed moves onto that element at
 * the position it has reached; iOS keeps an element that is already playing
 * alive through the lock screen, while it interrupts the Web Audio context. When
 * the page comes back, the bed returns to Web Audio at the element's position
 * with a short crossfade, so unlocking neither restarts the track nor doubles it.
 *
 * Only a call holds the bed through a lock: a page hidden outside a call loses
 * its music as it always has.
 */

/** Into the lock: the Web Audio side is about to be interrupted, so the element
    takes over at once rather than crossfading against a voice that may freeze. */
export const LOCK_HANDOVER_SECONDS = 0.05;
/** Out of the lock: both sides are running, so the return is a crossfade. */
export const UNLOCK_HANDBACK_SECONDS = DUCK_ATTACK_SECONDS;
/** A context still waking from its interruption refuses the hand-back; try again. */
export const HANDBACK_RETRY_MS = 300;
export const HANDBACK_RETRY_LIMIT = 20;

export interface LockScreenBedOptions {
  bed: AmbientLoop;
  /** The foreground transport (Web Audio). */
  front: LoopTransport;
  element: MediaElementLoopTransport;
  asset: string;
  hidden(): boolean;
  inCall(): boolean;
  schedule(run: () => void, ms: number): number;
  cancel(handle: number): void;
}

export interface LockScreenBed {
  /** Prime the element; call inside a user gesture. A refused prime is tried again on the next gesture. */
  prime(): Promise<void>;
  /** Bring the bed's transport into line with visibility and the call. */
  sync(): void;
  /** A lifecycle event: page shown or hidden, restored, audio session changed. */
  lifecycle(): void;
  dispose(): void;
}

export function createLockScreenBed(options: LockScreenBedOptions): LockScreenBed {
  const { bed, front, element } = options;
  let retry: number | null = null;
  let retries = 0;
  let standbyRetries = 0;

  const cancelRetry = (): void => {
    if (retry === null) return;
    options.cancel(retry);
    retry = null;
  };

  const later = (ms: number): void => {
    cancelRetry();
    retry = options.schedule(() => {
      retry = null;
      sync();
    }, ms);
  };

  const sync = (): void => {
    const onElement = bed.transport() === element;
    const playing = bed.state().playing;
    const inCall = options.inCall();

    if (options.hidden()) {
      cancelRetry();
      retries = 0;
      if (!onElement && inCall && playing) {
        bed.useTransport(element, LOCK_HANDOVER_SECONDS);
      } else if (onElement && !inCall) {
        /* The call ended under the lock. Its music belongs to the call; give it
           back to the transport that does not outlive a hidden page. */
        bed.useTransport(front, LOCK_HANDOVER_SECONDS);
      }
      if (bed.transport() !== element) element.rest();
      return;
    }

    if (onElement) {
      if (!bed.useTransport(front, UNLOCK_HANDBACK_SECONDS)) {
        /* The element keeps the bed until Web Audio is ready to take it. */
        if (retries < HANDBACK_RETRY_LIMIT) {
          retries += 1;
          later(HANDBACK_RETRY_MS);
        }
        return;
      }
      retries = 0;
      /* The element's voice is fading out; stand it by again once it has. */
      if (inCall && bed.state().playing) later(UNLOCK_HANDBACK_SECONDS * 1000 + 100);
      return;
    }

    cancelRetry();
    retries = 0;
    if (inCall && playing && element.primed()) {
      /* An element still releasing its last voice cannot stand by yet; the
         release timer may be late, so look again rather than wait for an event. */
      if (element.standby(options.asset)) standbyRetries = 0;
      else if (element.busy() && standbyRetries < HANDBACK_RETRY_LIMIT) {
        standbyRetries += 1;
        later(HANDBACK_RETRY_MS);
      }
    } else {
      standbyRetries = 0;
      element.rest();
    }
  };

  return {
    async prime(): Promise<void> {
      /* The platform answers a play() after the fact; standing by waits for it. */
      await element.prime(SILENT_PRIMER);
      sync();
    },
    sync,
    lifecycle(): void {
      element.recover();
      sync();
    },
    dispose(): void {
      cancelRetry();
    },
  };
}

/** Listen for every event after which the bed may need to move or replay. */
export function watchLockScreenBed(
  onLifecycle: () => void,
  target: Pick<Window, "addEventListener" | "removeEventListener">,
  page: Pick<Document, "addEventListener" | "removeEventListener">,
  audioSession: EventTarget | null,
): () => void {
  page.addEventListener("visibilitychange", onLifecycle);
  target.addEventListener("pageshow", onLifecycle);
  /* Safari's Audio Session API reports interruptions (a phone call, Siri) ending. */
  audioSession?.addEventListener("statechange", onLifecycle);
  return () => {
    page.removeEventListener("visibilitychange", onLifecycle);
    target.removeEventListener("pageshow", onLifecycle);
    audioSession?.removeEventListener("statechange", onLifecycle);
  };
}
