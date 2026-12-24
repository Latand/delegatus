import { expect, test } from "bun:test";
import { act } from "react";

import { installActEnv } from "@/test-helpers/actEnv";
import { installOnboardingDom, settle } from "@/test-helpers/onboardingDom";
import type { VoiceCompanionAdapter } from "@/lib/voiceCompanion/contract";

/*
 * Where the phone's voice head may be drawn before its first conversation (docs/design/phone-voice-head-build.md):
 * over no message and no card. What lies under its place is stubbed, as this DOM lays nothing out; the phone
 * driver reads the same on the rendered board.
 */

const { dom } = installOnboardingDom();
installActEnv();
const view = dom as unknown as Window & typeof globalThis;
Object.assign(globalThis, {
  innerWidth: 390, innerHeight: 844,
  getComputedStyle: view.getComputedStyle.bind(view), addEventListener: view.addEventListener.bind(view), removeEventListener: view.removeEventListener.bind(view),
  MutationObserver: view.MutationObserver, NodeFilter: view.NodeFilter,
});
const { createRoot } = await import("react-dom/client");
const { PhoneVoiceCompanion } = await import("./PhoneVoiceCompanion");
const { publishPhoneVoiceSlot } = await import("./phoneVoiceStore");

let starts = 0;
const adapter: VoiceCompanionAdapter = {
  mode: "simulated",
  start: async () => { starts += 1; },
  subscribe: () => () => undefined,
  command: async () => undefined,
  close: async () => undefined,
};
const head = () => document.querySelector<HTMLElement>("[data-phone-voice-head]");

test("before the first conversation the head is not drawn over a card, keeps the band at the end of the list, and comes back as one element once its place is clear", async () => {
  const card = document.createElement("article");
  card.setAttribute("data-phone-card-shell", "");
  document.body.append(card);
  let under: Element[] = [card];
  document.elementsFromPoint = () => under;
  const scrolled = () => act(async () => { document.dispatchEvent(new Event("scroll")); await new Promise((done) => setTimeout(done, 200)); });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<PhoneVoiceCompanion adapter={adapter} project="atlas" />); await settle(); });
    const section = document.querySelector("[data-phone-voice]");
    expect(section).not.toBeNull();
    expect(head()).toBeNull();
    expect(section!.querySelector("style")!.textContent).toContain("[data-phone-kanban-column] { padding-bottom");

    under = [];
    await scrolled();
    expect(head()).not.toBeNull();
    expect(document.querySelector("[data-phone-voice]")).toBe(section);

    /* Its own popover holds it; closed, a card under it takes it away again. */
    await act(async () => head()!.click());
    under = [card];
    await scrolled();
    expect(head()).not.toBeNull();
    await act(async () => head()!.click());
    expect(head()).toBeNull();
    expect(starts).toBe(0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    card.remove();
    Reflect.deleteProperty(document, "elementsFromPoint");
  }
});

test("in a conversation the head keeps its place in the composer's row, whatever lies under the round head's own", async () => {
  const card = document.createElement("article");
  card.setAttribute("data-mobile-message", "agent");
  const slot = document.createElement("span");
  document.body.append(card, slot);
  document.elementsFromPoint = () => [card];
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const release = publishPhoneVoiceSlot(slot);
  try {
    await act(async () => { root.render(<PhoneVoiceCompanion adapter={adapter} project="atlas" />); await settle(); });
    expect(slot.contains(head())).toBe(true);
    await act(async () => { release?.(); await settle(); });
    expect(head()).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    slot.remove();
    card.remove();
    Reflect.deleteProperty(document, "elementsFromPoint");
  }
});
