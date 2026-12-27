"use client";

import { useSyncExternalStore } from "react";

/*
 * What the phone remembers about its voice head (docs/design/phone-voice-head-build.md, "Hide and Show"):
 * whether the operator hid it and which bottom corner it rests in where no conversation is open, kept in
 * this browser's storage as one value. In memory: whether the head can be shown at all (the companion is
 * on and this is the phone layout), whether a call runs, and the place an open conversation keeps for the
 * head in the row over its field. The ⋯ menu offers «Показати голос» only while it can be shown and
 * is hidden. The desktop never reads any of it.
 *
 * As the sidebar's stored choices (`navigation/storedChoice.ts`): the server and the first paint read the default, so
 * hydration is identical, and a browser that refuses the write keeps the choice for the page.
 */

/** Where this browser remembers the phone voice head's choice. */
export const PHONE_VOICE_STORAGE_KEY = "llv:phone-voice:v1";

export type PhoneVoiceSide = "left" | "right";
export interface PhoneVoiceState {
  hidden: boolean;
  side: PhoneVoiceSide;
  /** The companion is on and the phone layout is up: the head is mounted unless hidden. */
  available: boolean;
  /** A call runs or starts: whatever holds the head keeps it in sight. */
  live: boolean;
  /** The place a conversation's composer keeps for the head, in the row over its field. */
  slot: HTMLElement | null;
}
type Choice = Pick<PhoneVoiceState, "hidden" | "side">;

const DEFAULT_CHOICE: Choice = { hidden: false, side: "right" };
const SERVER_STATE: PhoneVoiceState = { ...DEFAULT_CHOICE, available: false, live: false, slot: null };

const listeners = new Set<() => void>();
let unsaved: Choice | null = null;
let available = false;
let live = false;
/* The composer mounted last holds the head: a conversation opened over another covers its row. */
let slots: HTMLElement[] = [];
const slotNow = () => slots.at(-1) ?? null;
let snapshot: { key: string; state: PhoneVoiceState } | null = null;

function parse(raw: string | null): Choice {
  if (!raw) return DEFAULT_CHOICE;
  try {
    const value = JSON.parse(raw) as Partial<Choice> | null;
    return { hidden: value?.hidden === true, side: value?.side === "left" ? "left" : "right" };
  } catch {
    return DEFAULT_CHOICE;
  }
}

function storedRaw(): string | null {
  try {
    return window.localStorage.getItem(PHONE_VOICE_STORAGE_KEY);
  } catch {
    return null; /* private mode: the default holds for this page */
  }
}

function choice(): Choice {
  return unsaved ?? parse(storedRaw());
}

/** The state as it reads now; the same object while nothing changed, as `useSyncExternalStore` needs. */
export function readPhoneVoice(): PhoneVoiceState {
  const raw = unsaved ? JSON.stringify(unsaved) : storedRaw();
  const key = `${raw ?? ""}|${available}|${live}`;
  const slot = slotNow();
  if (snapshot?.key !== key || snapshot.state.slot !== slot) snapshot = { key, state: { ...(unsaved ?? parse(raw)), available, live, slot } };
  return snapshot.state;
}

const notify = () => { for (const listener of [...listeners]) listener(); };

function write(next: Choice) {
  try {
    window.localStorage.setItem(PHONE_VOICE_STORAGE_KEY, JSON.stringify(next));
    unsaved = null;
  } catch {
    unsaved = next; /* private mode: the choice holds for this page only */
  }
  notify();
}

/** «Сховати»: the host unmounts the head, which ends a call it holds. */
export const hidePhoneVoice = () => write({ ...choice(), hidden: true });
/** «Показати голос»: the head comes back on its side with no call. */
export const showPhoneVoice = () => write({ ...choice(), hidden: false });
export const setPhoneVoiceSide = (side: PhoneVoiceSide) => { if (choice().side !== side) write({ ...choice(), side }); };
export function setPhoneVoiceAvailable(next: boolean) {
  if (available === next) return;
  available = next;
  notify();
}

export function setPhoneVoiceLive(next: boolean) {
  if (live === next) return;
  live = next;
  notify();
}
/** A composer's ref for the place it keeps for the head. */
export function publishPhoneVoiceSlot(node: HTMLElement | null) {
  if (!node) return undefined;
  slots = [...slots, node];
  notify();
  return () => { slots = slots.filter((slot) => slot !== node); notify(); };
}

export function subscribePhoneVoice(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function usePhoneVoice(): PhoneVoiceState {
  return useSyncExternalStore(subscribePhoneVoice, readPhoneVoice, () => SERVER_STATE);
}

/** Whether a call runs or starts, for what only keeps its sign in sight. */
export function usePhoneVoiceLive(): boolean {
  return useSyncExternalStore(subscribePhoneVoice, () => live, () => false);
}

/** Forgets the choice this page held in memory, as a reload does. */
export function resetPhoneVoiceForTests() {
  unsaved = null;
  available = false;
  live = false;
  slots = [];
  snapshot = null;
  notify();
}
