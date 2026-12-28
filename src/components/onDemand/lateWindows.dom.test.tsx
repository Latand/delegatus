import { afterEach, expect, mock, test } from "bun:test";
import { act, type ReactNode } from "react";
import type { Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";
import { installOnboardingDom, jsonResponse } from "@/test-helpers/onboardingDom";
import * as partModule from "@/lib/client/part";
import { translate } from "@/lib/i18n";

/* The Telegram panel, the file preview and the task album download when they
   are opened: each stands in its own frame at once, says when its file was
   refused, and opens after Retry. Each is opened from its real entry point. */

const dom = installOnboardingDom();
installActEnv();
/* Closing the accounts flyout returns focus to its line on the next frame. */
let nextFrame: FrameRequestCallback[] = [];
Object.assign(globalThis, {
  requestAnimationFrame: (run: FrameRequestCallback) => nextFrame.push(run),
});
dom.setRoute((url) => {
  if (url === "/api/accounts") return jsonResponse({ codex: { active: "primary", accounts: [] } });
  if (url.startsWith("/api/telegram/bot")) return jsonResponse({ bot: { connected: false, bot: null, receiving: "stopped", lastUpdateAt: null, lastCheckedAt: null, chats: [], limits: [] } });
  if (url.startsWith("/api/telegram")) return jsonResponse({ telegram: { phase: "disconnected", login: null, identity: null, error: null, health: null, lastCheckedAt: null } });
  if (url.startsWith("/api/task-album?")) return jsonResponse({ tasks: { "task-1": { count: 3, newCount: 0, newestAt: 3 } } });
  return undefined;
});

/* Every part of the page is answered by the case that opens it. */
const parts = { ...partModule };
let current: partModule.Part<unknown>;
mock.module("@/lib/client/part", () => ({
  ...parts,
  part: () => ({ load: () => current.load(), state: () => current.state(), subscribe: (listener: () => void) => current.subscribe(listener) }),
}));
const { createRoot } = await import("react-dom/client");
const { EngineAccountLines } = await import("@/components/navigation/EngineAccountLines");
const { TelegramLine } = await import("@/components/navigation/TelegramLine");
const { TelegramFooterRow } = await import("@/components/TelegramConnect");
const { ArtifactPreviewHost } = await import("@/components/preview/ArtifactPreviewHost");
const { openArtifactPreview } = await import("@/components/preview/previewBus");
const { PhoneAlbumRow } = await import("@/components/taskAlbum/AlbumButton");
const en = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate("en", key, params);

let asks: { arrive: () => void; fail: (cause: unknown) => void }[] = [];
let root: Root | null = null;
let cardPresses: string[] = [];

async function mount(node: ReactNode) {
  nextFrame = [];
  asks = [];
  cardPresses = [];
  current = parts.createPart(() => new Promise((resolve, reject) => { asks.push({ arrive: () => resolve(() => <div data-real-window="" />), fail: reject }); }));
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(node); });
}
const settle = (run: () => void) => act(async () => { run(); await new Promise((done) => setTimeout(done, 0)); });
const until = async (check: () => boolean) => {
  for (let turn = 0; turn < 400 && !check(); turn += 1) await settle(() => {});
  expect(check()).toBe(true);
};
const frame = () => document.querySelector<HTMLElement>("[role=dialog]");
const press = (selector: string) => settle(() => document.querySelector<HTMLElement>(selector)!.click());
afterEach(async () => { await act(async () => { root?.unmount(); }); root = null; document.body.innerHTML = ""; });

const WINDOWS: { name: string; label: string; page: ReactNode; open: () => Promise<void>; close: string }[] = [
  {
    name: "the Telegram panel", label: en("telegram.title"), close: en("telegram.close"),
    page: <TelegramFooterRow />,
    open: () => press("button[aria-haspopup=dialog]"),
  },
  {
    name: "the file preview", label: en("preview.dialogTitle", { name: "plan.md" }), close: en("preview.close"),
    page: <ArtifactPreviewHost mobile={false} />,
    open: () => settle(() => openArtifactPreview("/work/notes/plan.md")),
  },
  {
    name: "the task album", label: en("album.title"), close: en("common.close"),
    page: <article onClick={() => cardPresses.push("click")} onPointerDown={() => cardPresses.push("pointerdown")} onKeyDown={(event) => cardPresses.push(event.key)}>
      <PhoneAlbumRow taskId="task-1" title="Task" pipelines={[]} files={[]} rowClass="" />
    </article>,
    open: async () => { await until(() => document.querySelector("[data-phone-task-album]") !== null); await press("[data-phone-task-album]"); cardPresses = []; },
  },
  {
    name: "the sidebar Telegram panel", label: en("telegram.title"), close: en("telegram.close"),
    page: <TelegramLine host={document.body} />,
    open: () => press("[data-telegram-line]"),
  },
  {
    name: "the sidebar accounts panel", label: en("accounts.titleFor", { engine: "Codex" }), close: en("accounts.close"),
    page: <EngineAccountLines engine="codex" label="Codex" host={document.body} limits={{ data: null, at: 0, now: 0, reload() {} }} />,
    open: () => press("[data-account-open]"),
  },
];

for (const { name, label, page, open, close } of WINDOWS) {
  test(`${name} stands in its frame at once, tells a refused file, and Retry opens it`, async () => {
    await mount(page);
    expect(asks).toHaveLength(0);
    await open();
    expect(asks).toHaveLength(1);
    expect(frame()?.getAttribute("aria-label")).toBe(label);
    expect(document.querySelector("[data-load-failure]")).toBeNull();
    const initial = frame();
    await settle(() => asks[0]!.fail(new Error("refused")));
    expect(frame()?.getAttribute("aria-label")).toBe(label);
    expect(document.querySelector("[data-load-failure]")!.textContent).toContain(en("load.failed"));
    document.querySelector<HTMLElement>("[data-load-failure] button")!.focus();
    await press("[data-load-failure] button");
    expect(asks).toHaveLength(2);
    expect(document.querySelector("[data-load-failure]")).toBeNull();
    await settle(() => asks[1]!.arrive());
    expect(document.querySelector("[data-real-window]")).not.toBeNull();
    if (name === "the task album") expect(frame()).toBeNull();
    else expect(frame()).toBe(initial);
  });

  test(`${name} closes from its frame while it downloads`, async () => {
    await mount(page);
    await open();
    await press(`[role=dialog] button[aria-label="${close}"]`);
    expect(frame()).toBeNull();
    await settle(() => nextFrame.splice(0).forEach((run) => run(0)));
    const account = document.querySelector("[data-account-open]");
    if (account) expect(document.activeElement).toBe(account);
    await settle(() => asks[0]!.arrive());
    expect(document.querySelector("[data-real-window]")).toBeNull();
  });
}

for (const panel of WINDOWS.filter(({ name }) => name.startsWith("the sidebar"))) {
  test(`${panel.name} keeps Escape during retry and a late success leaves focus on the opener`, async () => {
    await mount(panel.page);
    const opener = document.querySelector("[data-account-open], [data-telegram-line]");
    await panel.open();
    const close = document.activeElement;
    expect(close).toBe(frame()!.querySelector("header button"));
    await settle(() => asks[0]!.fail(new Error("offline")));
    const retry = frame()!.querySelector<HTMLButtonElement>("[data-load-failure] button")!;
    retry.focus();
    await settle(() => retry.click());
    expect(document.activeElement).toBe(close);
    await settle(() => { close!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await settle(() => nextFrame.splice(0).forEach((run) => run(0)));
    expect(frame()).toBeNull();
    expect(document.activeElement).toBe(opener);
    await settle(() => asks[1]!.arrive());
    expect(frame()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });
}

test("presses and keys inside the album's frame do not reach the card that opened it", async () => {
  const album = WINDOWS[2]!;
  await mount(album.page);
  await album.open();
  await settle(() => {
    frame()!.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true }));
    frame()!.click();
    frame()!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  expect(cardPresses).toEqual([]);
  expect(frame()).not.toBeNull();
  await settle(() => { frame()!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(frame()).toBeNull();
});
