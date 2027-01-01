import { soloReader } from "@/test-helpers/soloReader";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useEffect, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import { translate } from "@/lib/i18n";
import { DISCONNECTED_BOT_STATUS, type TelegramBotChatView, type TelegramBotStatusPayload } from "@/lib/telegram/bot/contracts";
import { installActEnv } from "@/test-helpers/actEnv";

import { chatAvatarColor, chatAvatarLetter } from "@/components/telegram/ChatAvatar";
import { MEMBER_COLORS } from "@/lib/team/contract";

import { MobileSeatReportsRow, MobileSeatReportsSheet } from "@/components/mobile/MobileSeatReportsSheet";

import { SeatReportsBody, SeatReportsChip, seatReportsReading, useProjectReports } from "./SeatReports";

/* The orchestrator's Reports section (docs/design/orchestrator-reports.md
   §5.6): the opt-in stays explicit, the picker lists the chats the bot may
   post in, a chat added by id is picked in place, and every write names its
   own project. */

soloReader();
const dom = new Window({ url: "http://127.0.0.1:8899/" });
installActEnv();
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLButtonElement: dom.HTMLButtonElement,
  HTMLInputElement: dom.HTMLInputElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  FocusEvent: dom.FocusEvent,
  KeyboardEvent: dom.KeyboardEvent,
});

/* Invented chats. */
function chat(overrides: Partial<TelegramBotChatView>): TelegramBotChatView {
  return {
    chatId: "-1000000000101", title: "Team Reports", type: "supergroup", username: null, isForum: false, member: true,
    alias: "team-reports", postAllowed: true, postable: true, seesAllMessages: false, readdToApply: false,
    lastMessageAt: null, lastPostAt: null, lastPostBy: null, storedMessages: 0,
    ...overrides,
  };
}

type Stored = { chat: string | null; name?: string } | null;
let stored: Record<string, Stored>;
let puts: Array<{ project: string; reportTelegram: unknown }>;
let botPosts: Array<Record<string, unknown>>;
let chats: TelegramBotChatView[];
const originalFetch = globalThis.fetch;

function botStatus(): TelegramBotStatusPayload {
  return { ...DISCONNECTED_BOT_STATUS, connected: true, receiving: "webhook_elsewhere", bot: { name: "Report Bot", username: null, canReadAllGroupMessages: false, canJoinGroups: true }, chats };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  stored = { "repo-alpha": null, "repo-beta": { chat: "team-reports", name: "Beta" } };
  puts = [];
  botPosts = [];
  chats = [chat({}), chat({ chatId: "-1000000000202", title: "Design Lounge", alias: "design-lounge" })];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://127.0.0.1:8899");
    if (url.pathname === "/api/projects/settings") {
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as { project: string; reportTelegram: Stored };
        puts.push(body);
        /* The server resolves a pasted link to its chat: here, the lounge. */
        const outcome = body.reportTelegram as { chat: string; name: string } | { link: string; name: string } | null;
        stored[body.project] = outcome === null ? { chat: null } : "link" in outcome ? { chat: "design-lounge", name: outcome.name } : outcome;
        return json({ ok: true, project: body.project, reportTelegram: stored[body.project], reportNameSuggestion: null });
      }
      const project = url.searchParams.get("project")!;
      return json({ ok: true, project, reportTelegram: stored[project] ?? null, reportNameSuggestion: project === "repo-alpha" ? "Alpha" : null });
    }
    if (url.pathname === "/api/telegram/bot") {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        botPosts.push(body);
        if (body.action === "add") {
          chats = [...chats, chat({ chatId: "-1000000000404", title: "Release Notes", alias: "release-notes" })];
          return json({ bot: botStatus(), added: { chat: "release-notes", chatId: "-1000000000404" } });
        }
      }
      return json({ bot: botStatus() });
    }
    return json({ error: "unexpected" }, 404);
  }) as typeof fetch;
});

let root: Root | null = null;
let container: HTMLElement | null = null;

/** Writes a test left unanswered. The report writer outlives its surface while
    one is on its way, so each is accepted before the next test starts. */
const unanswered = new Set<() => void>();

/** Everything that shows the setting leaves the page at once. */
async function leave(): Promise<void> {
  if (root) await act(async () => root!.unmount());
  root = null;
  container?.remove();
  container = null;
}

afterEach(async () => {
  await leave();
  while (unanswered.size > 0) {
    await act(async () => { for (const accept of [...unanswered]) accept(); });
    await settle();
  }
  globalThis.fetch = originalFetch;
});

function Section({ project }: { project: string }) {
  const reports = useProjectReports(project);
  return <SeatReportsBody project={project} projectName={project} reports={reports} surface="desktop" />;
}

async function settle(): Promise<void> {
  for (let index = 0; index < 4; index += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

async function mount(project: string): Promise<HTMLElement> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root!.render(<Section project={project} />));
  await settle();
  return container;
}

const q = <T extends Element>(scope: HTMLElement, selector: string) => scope.querySelector(selector) as T | null;

async function click(element: Element | null): Promise<void> {
  expect(element).not.toBeNull();
  await act(async () => (element as HTMLElement).click());
  await settle();
}

/* React's own handlers, order-independent across test files. */
function reactProps(element: Element): Record<string, (event: unknown) => void> {
  const key = Object.keys(element).find((name) => name.startsWith("__reactProps$"))!;
  return (element as unknown as Record<string, Record<string, (event: unknown) => void>>)[key]!;
}

async function blurName(section: HTMLElement): Promise<void> {
  await act(async () => reactProps(q(section, "[data-seat-reports-name]")!).onBlur!({}));
  await settle();
}
async function enterIn(element: Element): Promise<void> {
  await act(async () => reactProps(element).onKeyDown!({ key: "Enter" }));
  await settle();
}

test("a project that never chose reports to the log only; switching on writes nothing until a group is picked and saved", async () => {
  const section = await mount("repo-alpha");
  expect(q<HTMLButtonElement>(section, "[data-seat-reports-switch]")!.getAttribute("aria-checked")).toBe("false");
  expect(q(section, "[data-seat-reports-line]")!.textContent).toBe("Reports go to the log only.");

  await click(q(section, "[data-seat-reports-switch]"));
  expect(puts).toEqual([]);
  expect(q(section, "[data-seat-reports-line]")!.textContent).toContain("Until then they go to the log only");
  const radios = [...section.querySelectorAll<HTMLElement>("[data-seat-reports-chat]")].map((node) => [node.dataset.seatReportsChat, node.getAttribute("aria-checked")]);
  expect(radios).toEqual([["team-reports", "false"], ["design-lounge", "false"]]);
  expect(q(section, "[data-seat-reports-save]")).toBeNull();
  expect(q(section, "[data-seat-reports-warning]")!.textContent).toContain("may be public");

  await click(q(section, '[data-seat-reports-chat="design-lounge"]'));
  expect(puts).toEqual([{ project: "repo-alpha", reportTelegram: { chat: "design-lounge", name: "Alpha" } }]);
  expect(q(section, "[data-seat-reports-line]")!.textContent).toBe("Reports go to the log and to Design Lounge.");

  /* Off on a project that posts stores "Log only" for this project alone. */
  await click(q(section, "[data-seat-reports-switch]"));
  expect(puts.at(-1)).toEqual({ project: "repo-alpha", reportTelegram: null });
  expect(stored["repo-beta"]).toEqual({ chat: "team-reports", name: "Beta" });
});

test("a chat added by id in the picker is picked in place and saved for this project", async () => {
  const section = await mount("repo-beta");
  expect(q(section, "[data-seat-reports-line]")!.textContent).toBe("Reports go to the log and to Team Reports.");
  expect(q(section, '[data-seat-reports-chat="team-reports"]')!.getAttribute("aria-checked")).toBe("true");

  const input = q<HTMLInputElement>(section, "[data-telegram-add-chat-input]")!;
  await act(async () => reactProps(input).onChange!({ target: { value: "-1000000000404" } }));
  await click(q(section, "[data-telegram-add-chat-submit]"));
  expect(botPosts).toEqual([{ action: "add", chat: "-1000000000404" }]);
  expect(q(section, "[data-telegram-add-chat-added]")!.textContent).toBe("Release Notes added: agents may post there as release-notes.");
  expect(q(section, '[data-seat-reports-chat="release-notes"]')!.getAttribute("aria-checked")).toBe("true");
  expect(puts).toEqual([{ project: "repo-beta", reportTelegram: { chat: "release-notes", name: "Beta" } }]);
  expect(stored["repo-alpha"]).toBeNull();
});

test("the picker saves a pasted topic link and shows a stored topic on the chip", async () => {
  const section = await mount("repo-beta");
  const input = q<HTMLInputElement>(section, '[aria-label="Chat or topic link, @username or ID"]')!;
  await act(async () => reactProps(input).onChange!({ target: { value: "https://t.me/c/2470529049/51865" } }));
  await enterIn(input);
  expect(puts).toEqual([{ project: "repo-beta", reportTelegram: { link: "https://t.me/c/2470529049/51865", name: "Beta" } }]);
  const t = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate("en", key, params);
  expect(seatReportsReading({ reportTelegram: { chat: "team-reports", name: "Beta", topicId: 51865 }, reportChatTitle: "Team Reports", reportNameSuggestion: null }, t).face).toBe("Team Reports · topic 51865");
});

test("a successful topic downgrade shows its localized explanation in the picker", async () => {
  const served = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT" && String(input).includes("/api/projects/settings")) {
      const body = JSON.parse(String(init.body)) as { project: string };
      puts.push(JSON.parse(String(init.body)));
      stored[body.project] = { chat: "team-reports", name: "Beta" };
      return json({ ok: true, project: body.project, reportTelegram: stored[body.project], reportNameSuggestion: null,
        notice: "topic_removed", message: "This chat does not use topics; the report destination was saved for the whole chat without a topic." });
    }
    return served(input, init);
  }) as typeof fetch;
  const section = await mount("repo-beta");
  const input = q<HTMLInputElement>(section, '[aria-label="Chat or topic link, @username or ID"]')!;
  await act(async () => reactProps(input).onChange!({ target: { value: "https://t.me/c/1000000000101/12" } }));
  await enterIn(input);
  expect(q(section, "[data-seat-reports-saved]")?.textContent).toBe("Reports go to the log and to Team Reports.");
  expect(section.textContent).toContain(translate("en", "seatReports.topicRemoved"));
  expect(section.textContent).not.toContain("This chat does not use topics; the report destination was saved for the whole chat without a topic.");
});

test("a pasted link to a chat the bot did not know is not shown as one agents may not post in", async () => {
  const fetchBeforeLink = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT" && String(input).includes("/api/projects/settings")) {
      /* The server resolves the link through Telegram and adds the chat to the bot. */
      chats = [...chats, chat({ chatId: "-1000000000505", title: "Ops Group", alias: "ops-group", isForum: true })];
      const body = JSON.parse(String(init.body)) as { project: string };
      stored[body.project] = { chat: "ops-group", name: "Beta" };
      return json({ ok: true, project: body.project, reportTelegram: stored[body.project], reportNameSuggestion: null });
    }
    return fetchBeforeLink(input, init);
  }) as typeof fetch;
  const section = await mount("repo-beta");
  const input = q<HTMLInputElement>(section, '[aria-label="Chat or topic link, @username or ID"]')!;
  await act(async () => reactProps(input).onChange!({ target: { value: "https://t.me/c/1000000000505/7" } }));
  await enterIn(input);
  expect(q(section, "[data-seat-reports-refused]")).toBeNull();
  expect(q(section, '[data-seat-reports-chat="ops-group"]')).not.toBeNull();
});

test("a rejected topic link shows Telegram's reason in the picker", async () => {
  const fetchBeforeRefusal = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT" && String(input).includes("/api/projects/settings")) {
      return json({ code: "bot_not_in_chat", message: "the bot is not in that chat; add it to the chat first" }, 409);
    }
    return fetchBeforeRefusal(input, init);
  }) as typeof fetch;
  const section = await mount("repo-beta");
  const input = q<HTMLInputElement>(section, '[aria-label="Chat or topic link, @username or ID"]')!;
  await act(async () => reactProps(input).onChange!({ target: { value: "https://t.me/c/9876543210/51865" } }));
  await enterIn(input);
  expect(q(section, '[role="alert"]')?.textContent).toContain("add it to the chat first");
});

/* The closed chip names a chat by the title the picker shows: two aliases
   that share their first fifteen characters truncate alike, their titles do
   not. Without a known title it falls back to the alias. */
/* Audit B30, B42: «Log only» and a chat the bot already lists show as stored
   at once; a refusal puts the stored choice, the pick and the typed name back. */
function holdPuts(): () => Promise<void> {
  const served = globalThis.fetch;
  let refuse: () => void = () => {};
  const accepted = json({ ok: true, reportTelegram: null, reportNameSuggestion: null });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT" && String(input).includes("/api/projects/settings")) {
      puts.push(JSON.parse(String(init.body)));
      return new Promise<Response>((resolve) => {
        const accept = () => { unanswered.delete(accept); resolve(accepted); };
        unanswered.add(accept);
        refuse = () => { unanswered.delete(accept); resolve(json({ error: "settings store busy" }, 503)); };
      });
    }
    return served(input, init);
  }) as typeof fetch;
  return async () => { await act(async () => { refuse(); }); await settle(); };
}

test("a listed chat shows as the destination at once and a refusal shows beside the list and restores the previous choice", async () => {
  const section = await mount("repo-alpha");
  await click(q(section, "[data-seat-reports-switch]"));
  const refuse = holdPuts();
  await click(q(section, '[data-seat-reports-chat="design-lounge"]'));
  expect(q(section, "[data-seat-reports-line]")!.textContent).toBe("Reports go to the log and to Design Lounge.");
  expect(puts).toEqual([{ project: "repo-alpha", reportTelegram: { chat: "design-lounge", name: "Alpha" } }]);
  await refuse();
  expect(q(section, "[data-seat-reports-line]")!.textContent).not.toBe("Reports go to the log and to Design Lounge.");
  expect(q(section, '[data-seat-reports-chat="design-lounge"]')!.getAttribute("aria-checked")).toBe("false");
  const alert = section.querySelector('[role="alert"]')!;
  expect(alert.textContent).toBe(translate("en", "seatReports.failed"));
  expect(alert.previousElementSibling!.getAttribute("role")).toBe("radiogroup");
});

test("the report name saves on blur and on Enter, and a refusal keeps the typed name beside the error", async () => {
  const section = await mount("repo-beta");
  const name = q<HTMLInputElement>(section, "[data-seat-reports-name]")!;
  await blurName(section);
  expect(puts).toEqual([]);
  await act(async () => reactProps(name).onChange!({ target: { value: "Beta team" } }));
  await blurName(section);
  expect(puts).toEqual([{ project: "repo-beta", reportTelegram: { chat: "team-reports", name: "Beta team" } }]);
  await act(async () => reactProps(q(section, "[data-seat-reports-name]")!).onChange!({ target: { value: "Beta crew" } }));
  await enterIn(q(section, "[data-seat-reports-name]")!);
  expect(puts.at(-1)).toEqual({ project: "repo-beta", reportTelegram: { chat: "team-reports", name: "Beta crew" } });
  expect(puts).toHaveLength(2);

  await act(async () => reactProps(q(section, "[data-seat-reports-name]")!).onChange!({ target: { value: "Beta lab" } }));
  const refuse = holdPuts();
  await blurName(section);
  await refuse();
  expect(q<HTMLInputElement>(section, "[data-seat-reports-name]")!.value).toBe("Beta lab");
  expect(section.querySelector('[role="alert"]')!.textContent).toBe(translate("en", "seatReports.failed"));
});

test("Off shows «log only» at once and a refusal brings the stored chat back with the reason", async () => {
  const section = await mount("repo-beta");
  const refuse = holdPuts();
  await click(q(section, "[data-seat-reports-switch]"));
  expect(q<HTMLButtonElement>(section, "[data-seat-reports-switch]")!.getAttribute("aria-checked")).toBe("false");
  expect(q(section, "[data-seat-reports-line]")!.textContent).toBe("Reports go to the log only.");
  expect(puts).toEqual([{ project: "repo-beta", reportTelegram: null }]);
  await refuse();
  expect(q<HTMLButtonElement>(section, "[data-seat-reports-switch]")!.getAttribute("aria-checked")).toBe("true");
  expect(q(section, "[data-seat-reports-line]")!.textContent).toBe("Reports go to the log and to Team Reports.");
  expect(section.querySelector('[role="alert"]')!.textContent).toBe(translate("en", "seatReports.failed"));
});

/* Each group row's avatar: the chat's photo from the avatar route over the
   lettered circle, which stays until the photo has loaded and returns when it
   fails; the box keeps its size in every state. */
async function avatarRows(section: HTMLElement) {
  await click(q(section, "[data-seat-reports-switch]"));
  const rows = [...section.querySelectorAll<HTMLElement>("[data-seat-reports-chat]")];
  return rows.map((row) => ({ row, avatar: row.querySelector<HTMLElement>("[data-chat-avatar]")! }));
}

function readAvatar(avatar: HTMLElement) {
  const img = avatar.querySelector("img");
  return {
    state: avatar.dataset.chatAvatar,
    size: [avatar.style.width, avatar.style.height],
    letter: avatar.querySelector<HTMLElement>("[data-member-avatar]")?.textContent ?? null,
    img: img ? { src: img.getAttribute("src"), hidden: img.className.includes("opacity-0"), alt: img.getAttribute("alt") } : null,
    hidden: avatar.getAttribute("aria-hidden"),
  };
}

async function fire(img: Element, type: "load" | "error", naturalWidth = 0) {
  Object.defineProperty(img, "naturalWidth", { configurable: true, value: naturalWidth });
  await act(async () => { img.dispatchEvent(new dom.Event(type) as unknown as Event); });
}

test("each group row shows its chat's photo from the avatar route once it loads, beside the name", async () => {
  const section = await mount("repo-alpha");
  const [team, lounge] = await avatarRows(section);
  expect(readAvatar(team!.avatar)).toEqual({ state: "loading", size: ["28px", "28px"], letter: "T", img: { src: "/api/telegram/bot/avatar?chat=team-reports", hidden: true, alt: "" }, hidden: "true" });
  expect(readAvatar(lounge!.avatar).img?.src).toBe("/api/telegram/bot/avatar?chat=design-lounge");
  /* The avatar sits between the radio mark and the name. */
  const children = [...team!.row.children];
  expect(children.indexOf(team!.avatar)).toBe(1);
  expect(children[2]!.textContent).toContain("Team Reports");

  await fire(team!.avatar.querySelector("img")!, "load", 160);
  expect(readAvatar(team!.avatar)).toEqual({ state: "photo", size: ["28px", "28px"], letter: null, img: { src: "/api/telegram/bot/avatar?chat=team-reports", hidden: false, alt: "" }, hidden: "true" });
  /* The other row still waits on its own image. */
  expect(readAvatar(lounge!.avatar).state).toBe("loading");
});

test("a row whose photo fails keeps the first letter on its chat's colour and drops the image", async () => {
  const section = await mount("repo-alpha");
  const [team, lounge] = await avatarRows(section);
  await fire(lounge!.avatar.querySelector("img")!, "error");
  expect(readAvatar(lounge!.avatar)).toEqual({ state: "placeholder", size: ["28px", "28px"], letter: "D", img: null, hidden: "true" });
  expect(lounge!.avatar.querySelector<HTMLElement>("[data-member-avatar]")!.dataset.memberAvatar).toBe(chatAvatarColor("design-lounge"));
  /* A load that decodes nothing is the placeholder too. */
  await fire(team!.avatar.querySelector("img")!, "load", 0);
  expect(readAvatar(team!.avatar).state).toBe("placeholder");
  expect(readAvatar(team!.avatar).letter).toBe("T");
});

test("the placeholder's colour is stable per chat key and its letter is the name's first", () => {
  expect(chatAvatarColor("team-reports")).toBe(chatAvatarColor("team-reports"));
  expect(MEMBER_COLORS).toContain(chatAvatarColor("team-reports"));
  expect(new Set(["team-reports", "design-lounge", "release-notes", "-1000000000101", "700000202", "atlas"].map(chatAvatarColor)).size).toBeGreaterThan(1);
  expect(chatAvatarLetter("Team Reports")).toBe("T");
  expect(chatAvatarLetter("реліз команди")).toBe("Р");
  expect(chatAvatarLetter("  #release")).toBe("R");
  expect(chatAvatarLetter("🚀 Launch")).toBe("🚀");
  expect(chatAvatarLetter("")).toBe("?");
});

test("the chip's value is the chosen chat's title, the alias only without one, and Log when nothing posts", () => {
  const t = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate("en", key, params);
  const reviews = seatReportsReading({ reportTelegram: { chat: "atlas-design-reviews", name: "Atlas" }, reportChatTitle: "Design review", reportNameSuggestion: null }, t);
  const release = seatReportsReading({ reportTelegram: { chat: "atlas-design-release", name: "Atlas" }, reportChatTitle: "Release notes", reportNameSuggestion: null }, t);
  expect(reviews).toEqual({ face: "Design review", line: "Reports go to the log and to Design review.", chat: "atlas-design-reviews" });
  expect(release.face).toBe("Release notes");
  expect(seatReportsReading({ reportTelegram: { chat: "atlas-design-reviews", name: "Atlas" }, reportChatTitle: null, reportNameSuggestion: null }, t).face).toBe("atlas-design-reviews");
  expect(seatReportsReading({ reportTelegram: { chat: null }, reportChatTitle: null, reportNameSuggestion: null }, t)).toEqual({ face: "Log", line: "Reports go to the log only.", chat: null });
  expect(seatReportsReading(null, t).face).toBe("Log");
});

test("two choices drawn together and both refused leave the stored choice, not the first press's prediction", async () => {
  const served = globalThis.fetch;
  const refusals: Array<() => void> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT" && String(input).includes("/api/projects/settings")) {
      await new Promise<void>((resolve) => { refusals.push(resolve); });
      return json({ error: "settings store busy" }, 503);
    }
    return served(input, init);
  }) as typeof fetch;
  const seen: { current: ReturnType<typeof useProjectReports> | null } = { current: null };
  function Probe() {
    const reports = useProjectReports("repo-beta");
    useEffect(() => { seen.current = reports; }, [reports]);
    return null;
  }
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root!.render(<Probe />));
  await settle();
  const stored = seen.current!.settings;
  expect(stored?.reportTelegram?.chat).toBe("team-reports");
  const logOnly = { reportTelegram: null, reportChatTitle: null, reportNameSuggestion: null };
  const lounge = { reportTelegram: { chat: "design-lounge" }, reportChatTitle: "Design Lounge", reportNameSuggestion: null };
  await act(async () => { void seen.current!.save(null, logOnly); void seen.current!.save({ chat: "design-lounge", name: "Beta" }, lounge); await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(seen.current!.settings?.reportTelegram?.chat).toBe("design-lounge");
  await act(async () => { refusals[0]!(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(seen.current!.settings?.reportTelegram?.chat).toBe("design-lounge");
  await act(async () => { refusals[1]!(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(seen.current!.settings).toEqual(stored);
  seen.current!.shown();
});

/* PR #5291 review: what was chosen last is what is stored and what is shown,
   and closing the control sends the text still being typed. */
type Held = { body: { project: string; reportTelegram: Record<string, unknown> | null }; answer(refusal?: { status: number; message?: string }): Promise<void> };

/** Holds every PUT that `when` picks until the test answers it; an accepted one
    is stored when it is answered, as a slow server stores it. */
function holdWrites(when: (outcome: Record<string, unknown> | null) => boolean = () => true): Held[] {
  const served = globalThis.fetch;
  const held: Held[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== "PUT" || !String(input).includes("/api/projects/settings")) return served(input, init);
    const body = JSON.parse(String(init.body)) as Held["body"];
    if (!when(body.reportTelegram)) return served(input, init);
    return new Promise<Response>((resolve) => {
      const accept = () => { unanswered.delete(accept); void served(input, init).then(resolve); };
      unanswered.add(accept);
      held.push({
        body,
        answer: async (refusal) => {
          unanswered.delete(accept);
          await act(async () => {
            if (refusal) { puts.push(body); resolve(json({ message: refusal.message }, refusal.status)); }
            else resolve(await served(input, init));
          });
          await settle();
        },
      });
    });
  }) as typeof fetch;
  return held;
}

const LINK = "https://t.me/c/1000000000505/7";
const linkField = (scope: HTMLElement) => q<HTMLInputElement>(scope, '[aria-label="Chat or topic link, @username or ID"]')!;
const line = (scope: HTMLElement) => q(scope, "[data-seat-reports-line]")!.textContent;
const checked = (scope: HTMLElement) => [...scope.querySelectorAll<HTMLElement>('[role="radio"][aria-checked="true"]')].map((node) => node.dataset.seatReportsChat);
const typeIn = (element: Element, value: string) => act(async () => reactProps(element).onChange!({ target: { value } }));

/** The two hosts of the section, each closed the ways its user closes it. */
function PhoneHost({ initial }: { initial: boolean }) {
  const [open, setOpen] = useState(initial);
  return open
    ? <MobileSeatReportsSheet project="repo-beta" projectName="Beta" onClose={() => setOpen(false)} />
    : <MobileSeatReportsRow project="repo-beta" onOpen={() => setOpen(true)} />;
}

const body = () => document.body as unknown as HTMLElement;
const popover = () => q<HTMLElement>(body(), "[data-seat-reports-popover]");
const sheet = () => q<HTMLElement>(body(), '[data-testid="mobile-seat-reports-sheet"]');

async function mountHost(host: ReactElement): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root!.render(host));
  await settle();
}
/** What stays when the section is closed: the chip, or the seat sheet's row. */
const mountChip = () => mountHost(<SeatReportsChip project="repo-beta" projectName="Beta" />);
const mountRow = () => mountHost(<PhoneHost initial={false} />);

async function openPopover(): Promise<HTMLElement> {
  if (!root) await mountChip();
  const chip = q<HTMLElement>(container!, "[data-seat-reports-chip]")!;
  chip.getBoundingClientRect = () => ({ left: 10, top: 10, right: 60, bottom: 30, width: 50, height: 20, x: 10, y: 10, toJSON: () => ({}) });
  await click(chip);
  return popover()!;
}

async function openSheet(): Promise<HTMLElement> {
  if (!root) await mountRow();
  await click(q(container!, '[data-mobile2-open="seat-reports"]'));
  return sheet()!;
}

const pressOutside = () => act(async () => { document.body.dispatchEvent(new dom.Event("pointerdown", { bubbles: true }) as unknown as Event); });
const pressEscape = () => act(async () => { window.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event); });

for (const host of [
  { name: "a press outside the popover", open: openPopover, close: pressOutside, shown: popover },
  { name: "Escape in the popover", open: openPopover, close: pressEscape, shown: popover },
  { name: "Escape in the phone sheet", open: openSheet, close: pressEscape, shown: sheet },
]) {
  test(`${host.name} saves the name being typed, and the next open shows it`, async () => {
    const section = await host.open();
    await typeIn(q(section, "[data-seat-reports-name]")!, "Beta team");
    await host.close();
    await settle();
    expect(host.shown()).toBeNull();
    expect(puts).toEqual([{ project: "repo-beta", reportTelegram: { chat: "team-reports", name: "Beta team" } }]);
    expect(stored["repo-beta"]).toEqual({ chat: "team-reports", name: "Beta team" });
    const again = await host.open();
    expect(q<HTMLInputElement>(again, "[data-seat-reports-name]")!.value).toBe("Beta team");
    /* Closing with nothing typed writes nothing. */
    await host.close();
    await settle();
    expect(puts).toHaveLength(1);
  });

  test(`${host.name} saves the link being typed, and a refusal is there on the next open`, async () => {
    const writes = holdWrites();
    const section = await host.open();
    await typeIn(linkField(section), LINK);
    await host.close();
    await settle();
    expect(host.shown()).toBeNull();
    expect(writes.map((write) => write.body.reportTelegram)).toEqual([{ link: LINK, name: "Beta" }]);
    const again = await host.open();
    await writes[0]!.answer({ status: 409, message: "the bot is not in that chat; add it to the chat first" });
    expect(q(again, '[role="alert"]')!.textContent).toContain("add it to the chat first");
    expect(line(again)).toBe("Reports go to the log and to Team Reports.");
  });
}

for (const surface of ["desktop", "mobile"] as const) {
  const mountSurface = async (): Promise<HTMLElement> => {
    function Surface() {
      return <SeatReportsBody project="repo-beta" projectName="Beta" reports={useProjectReports("repo-beta")} surface={surface} />;
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root!.render(<Surface />));
    await settle();
    return container;
  };

  for (const refusal of [undefined, { status: 409, message: "the bot is not in that chat" }]) {
    test(`${surface}: a group pressed from the link field is stored after the ${refusal ? "refused" : "accepted"} link and shown without its answer`, async () => {
      const writes = holdWrites((outcome) => outcome !== null && "link" in outcome);
      const section = await mountSurface();
      await typeIn(linkField(section), LINK);
      /* The browser's order for one press: the field blurs, then the click lands. */
      await act(async () => reactProps(linkField(section)).onBlur!({}));
      await act(async () => q<HTMLElement>(section, '[data-seat-reports-chat="design-lounge"]')!.click());
      await settle();
      expect(checked(section)).toEqual(["design-lounge"]);
      /* The group waits for the link's answer, so it cannot be overwritten by it. */
      expect(puts).toEqual([]);
      await writes[0]!.answer(refusal);
      expect(puts.map((put) => put.reportTelegram)).toEqual([{ link: LINK, name: "Beta" }, { chat: "design-lounge", name: "Beta" }]);
      expect(stored["repo-beta"]).toEqual({ chat: "design-lounge", name: "Beta" });
      expect(checked(section)).toEqual(["design-lounge"]);
      expect(line(section)).toBe("Reports go to the log and to Design Lounge.");
      expect(linkField(section).value).toBe("");
      expect(q(section, '[role="alert"]')).toBeNull();
      expect(q(section, "[data-seat-reports-saved]")!.textContent).toBe("Reports go to the log and to Design Lounge.");
    });
  }

  test(`${surface}: a refusal of the first of two quick choices is not shown over the stored second one`, async () => {
    chats = [...chats, chat({ chatId: "-1000000000303", title: "Release Notes", alias: "release-notes" })];
    const writes = holdWrites((outcome) => outcome?.chat === "design-lounge");
    const section = await mountSurface();
    await click(q(section, '[data-seat-reports-chat="design-lounge"]'));
    await click(q(section, '[data-seat-reports-chat="release-notes"]'));
    expect(checked(section)).toEqual(["release-notes"]);
    await writes[0]!.answer({ status: 503 });
    expect(stored["repo-beta"]).toEqual({ chat: "release-notes", name: "Beta" });
    expect(line(section)).toBe("Reports go to the log and to Release Notes.");
    expect(q(section, '[role="alert"]')).toBeNull();
    expect(q(section, "[data-seat-reports-saved]")!.textContent).toBe("Reports go to the log and to Release Notes.");
  });

  test(`${surface}: a refusal of the second of two quick choices shows, over the first one that was stored`, async () => {
    chats = [...chats, chat({ chatId: "-1000000000303", title: "Release Notes", alias: "release-notes" })];
    const writes = holdWrites();
    const section = await mountSurface();
    await click(q(section, '[data-seat-reports-chat="design-lounge"]'));
    await click(q(section, '[data-seat-reports-chat="release-notes"]'));
    /* One write at a time: the second leaves after the first is answered. */
    expect(writes).toHaveLength(1);
    await writes[0]!.answer();
    expect(writes).toHaveLength(2);
    await writes[1]!.answer({ status: 503 });
    expect(stored["repo-beta"]).toEqual({ chat: "design-lounge", name: "Beta" });
    expect(checked(section)).toEqual(["design-lounge"]);
    expect(q(section, '[role="alert"]')!.textContent).toBe(translate("en", "seatReports.failed"));
    expect(q(section, "[data-seat-reports-saved]")).toBeNull();
  });

  test(`${surface}: a read that answers after the write it overlapped leaves the picked group shown, and a name edit keeps it`, async () => {
    const served = globalThis.fetch;
    const reads: Array<() => void> = [];
    let holding = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const answer = await served(input, init);
      if (holding && !init?.method && String(input).includes("/api/projects/settings")) await new Promise<void>((resolve) => { reads.push(resolve); });
      return answer;
    }) as typeof fetch;
    const live: { reload(): void } = { reload: () => {} };
    function Reloading() {
      const reports = useProjectReports("repo-beta");
      useEffect(() => { live.reload = reports.reload; }, [reports.reload]);
      return <SeatReportsBody project="repo-beta" projectName="Beta" reports={reports} surface={surface} />;
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root!.render(<Reloading />));
    await settle();
    holding = true;
    await act(async () => live.reload());
    await settle();
    expect(reads).toHaveLength(1);
    await click(q(container, '[data-seat-reports-chat="design-lounge"]'));
    await act(async () => reads[0]!());
    await settle();
    expect(line(container)).toBe("Reports go to the log and to Design Lounge.");
    expect(checked(container)).toEqual(["design-lounge"]);
    await typeIn(q(container, "[data-seat-reports-name]")!, "Beta team");
    await blurName(container);
    expect(stored["repo-beta"]).toEqual({ chat: "design-lounge", name: "Beta team" });
  });
}

test("a name edited while a link is being resolved keeps the link, and Off pressed then stores the log only", async () => {
  const writes = holdWrites();
  const section = await mount("repo-beta");
  await typeIn(linkField(section), LINK);
  await enterIn(linkField(section));
  await typeIn(q(section, "[data-seat-reports-name]")!, "Beta team");
  await blurName(section);
  await writes[0]!.answer();
  expect(writes[1]!.body.reportTelegram).toEqual({ link: LINK, name: "Beta team" });
  await click(q(section, "[data-seat-reports-switch]"));
  expect(line(section)).toBe("Reports go to the log only.");
  await writes[1]!.answer();
  await writes[2]!.answer();
  expect(writes.map((write) => write.body.reportTelegram)).toEqual([{ link: LINK, name: "Beta" }, { link: LINK, name: "Beta team" }, null]);
  expect(stored["repo-beta"]).toEqual({ chat: null });
  expect(line(section)).toBe("Reports go to the log only.");
});

test("a refused link stays in its field, is not sent again by a name edit or by closing, and Enter retries it", async () => {
  const writes = holdWrites((outcome) => outcome !== null && "link" in outcome);
  const section = await openPopover();
  await typeIn(linkField(section), LINK);
  await enterIn(linkField(section));
  await writes[0]!.answer({ status: 409, message: "the bot is not in that chat" });
  expect(linkField(section).value).toBe(LINK);
  await typeIn(q(section, "[data-seat-reports-name]")!, "Beta team");
  await blurName(section);
  expect(stored["repo-beta"]).toEqual({ chat: "team-reports", name: "Beta team" });
  expect(writes).toHaveLength(1);
  await enterIn(linkField(section));
  expect(writes).toHaveLength(2);
  await writes[1]!.answer({ status: 409, message: "the bot is not in that chat" });
  await pressOutside();
  await settle();
  expect(popover()).toBeNull();
  expect(writes).toHaveLength(2);
});

/* The whole surface leaves with text still typed: phone Back from the sheet, or
   a project switch on the desktop. */
for (const host of [
  { name: "the desktop chip", mountClosed: mountChip, open: openPopover },
  { name: "the phone sheet", mountClosed: mountRow, open: openSheet },
]) {
  const nameOf = (section: HTMLElement) => q<HTMLInputElement>(section, "[data-seat-reports-name]")!;

  for (const next of ["nothing more", "a name edit", "a group press"] as const) {
    test(`${host.name} leaves with a link typed and is back before the answer: the link, then ${next}, is stored and shown`, async () => {
      const writes = holdWrites();
      await typeIn(linkField(await host.open()), LINK);
      await leave();
      expect(writes.map((write) => write.body.reportTelegram)).toEqual([{ link: LINK, name: "Beta" }]);
      const section = await host.open();
      expect(linkField(section).value).toBe(LINK);
      await writes[0]!.answer();
      expect(line(section)).toBe("Reports go to the log and to Design Lounge.");
      expect(checked(section)).toEqual(["design-lounge"]);
      let last: Stored = { chat: "design-lounge", name: "Beta" };
      if (next !== "nothing more") {
        if (next === "a name edit") {
          last = { chat: "design-lounge", name: "Crew" };
          await typeIn(nameOf(section), "Crew");
          await blurName(section);
        } else {
          last = { chat: "team-reports", name: "Beta" };
          await click(q(section, '[data-seat-reports-chat="team-reports"]'));
        }
        await writes[1]!.answer();
      }
      expect(stored["repo-beta"]).toEqual(last);
      expect(checked(section)).toEqual([last!.chat!]);
      expect(nameOf(section).value).toBe(last!.name!);
    });

    test(`${host.name} leaves with a name typed and is back before the answer: the name, then ${next}, is stored and shown`, async () => {
      const writes = holdWrites();
      await typeIn(nameOf(await host.open()), "Crew");
      await leave();
      expect(writes.map((write) => write.body.reportTelegram)).toEqual([{ chat: "team-reports", name: "Crew" }]);
      const section = await host.open();
      expect(nameOf(section).value).toBe("Crew");
      let last: Stored = { chat: "team-reports", name: "Crew" };
      if (next === "a name edit") {
        last = { chat: "team-reports", name: "Crew two" };
        await typeIn(nameOf(section), "Crew two");
        await blurName(section);
      } else if (next === "a group press") {
        last = { chat: "design-lounge", name: "Crew" };
        await click(q(section, '[data-seat-reports-chat="design-lounge"]'));
      }
      await writes[0]!.answer();
      if (next !== "nothing more") await writes[1]!.answer();
      expect(stored["repo-beta"]).toEqual(last);
      expect(checked(section)).toEqual([last!.chat!]);
      expect(nameOf(section).value).toBe(last!.name!);
    });
  }

  test(`${host.name} leaves with a link typed that is refused while nothing is mounted: the next open shows the refusal once, over the stored group`, async () => {
    const writes = holdWrites();
    await typeIn(linkField(await host.open()), LINK);
    await leave();
    await writes[0]!.answer({ status: 409, message: "the bot is not in that chat; add it to the chat first" });
    /* The closed chip or row draws no reason, so the refusal still waits. */
    await host.mountClosed();
    await leave();
    const section = await host.open();
    expect(q(section, '[role="alert"]')!.textContent).toBe("the bot is not in that chat; add it to the chat first");
    expect(line(section)).toBe("Reports go to the log and to Team Reports.");
    expect(checked(section)).toEqual(["team-reports"]);
    await leave();
    expect(q(await host.open(), '[role="alert"]')).toBeNull();
    expect(writes).toHaveLength(1);
  });

  const LINE_TO = (title: string) => `Reports go to the log and to ${title}.`;

  test(`${host.name} is left and reopened while a link to a chat new to the bot is resolved: the chat is shown by its title and takes a name typed next`, async () => {
    const served = globalThis.fetch;
    /* The server adds the linked chat to the bot as it stores it. */
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const outcome = init?.method === "PUT" ? (JSON.parse(String(init.body)) as Held["body"]).reportTelegram : null;
      if (!outcome || !("link" in outcome)) return served(input, init);
      chats = [...chats, chat({ chatId: "-1000000000505", title: "Ops Group", alias: "ops-group" })];
      stored["repo-beta"] = { chat: "ops-group", name: String(outcome.name) };
      return json({ ok: true, project: "repo-beta", reportTelegram: stored["repo-beta"], reportNameSuggestion: null });
    }) as typeof fetch;
    const writes = holdWrites((outcome) => outcome !== null && "link" in outcome);
    await typeIn(linkField(await host.open()), LINK);
    await leave();
    const section = await host.open();
    await writes[0]!.answer();
    expect(line(section)).toBe(LINE_TO("Ops Group"));
    expect(checked(section)).toEqual(["ops-group"]);
    expect(q(section, "[data-seat-reports-refused]")).toBeNull();
    await typeIn(nameOf(section), "Crew");
    await blurName(section);
    await leave();
    await settle();
    expect(stored["repo-beta"]).toEqual({ chat: "ops-group", name: "Crew" });
  });

  test(`${host.name} takes a name typed for a group agents may not post in to the server and shows its refusal`, async () => {
    chats = [chat({ postAllowed: false, postable: false })];
    const writes = holdWrites();
    const section = await host.open();
    expect(q(section, "[data-seat-reports-refused]")).not.toBeNull();
    await typeIn(nameOf(section), "Crew");
    await blurName(section);
    expect(writes.map((write) => write.body.reportTelegram)).toEqual([{ chat: "team-reports", name: "Crew" }]);
    await writes[0]!.answer({ status: 409 });
    expect(q(section, '[role="alert"]')!.textContent).toBe(translate("en", "seatReports.failed"));
    expect(nameOf(section).value).toBe("Crew");
    /* Closing sends the name still in its field once more. */
    await leave();
    await writes[1]!.answer();
  });

  /** Leaves while a chat is being added, and is back before the answer. */
  const reopenWhileAdding = async (): Promise<{ section: HTMLElement; answerAdd(): Promise<void> }> => {
    const served = globalThis.fetch;
    let answer: () => void = () => {};
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && String(input).includes("/api/telegram/bot")) await new Promise<void>((resolve) => { answer = resolve; });
      return served(input, init);
    }) as typeof fetch;
    const first = await host.open();
    await typeIn(q(first, "[data-telegram-add-chat-input]")!, "-1000000000404");
    await click(q(first, "[data-telegram-add-chat-submit]"));
    await leave();
    const section = await host.open();
    return { section, answerAdd: async () => { await act(async () => answer()); await settle(); } };
  };

  test(`${host.name} leaves while a chat is being added and is back before the answer: the added chat is stored, shown by its title and takes a name typed next`, async () => {
    const { section, answerAdd } = await reopenWhileAdding();
    await answerAdd();
    expect(stored["repo-beta"]).toEqual({ chat: "release-notes", name: "Beta" });
    expect(line(section)).toBe(LINE_TO("Release Notes"));
    expect(checked(section)).toEqual(["release-notes"]);
    expect(q(section, "[data-seat-reports-refused]")).toBeNull();
    await typeIn(nameOf(section), "Crew");
    await blurName(section);
    await leave();
    await settle();
    expect(stored["repo-beta"]).toEqual({ chat: "release-notes", name: "Crew" });
  });

  test(`${host.name} is reopened while a chat is being added and a name is saved: the added chat is stored with that name`, async () => {
    const { section, answerAdd } = await reopenWhileAdding();
    await typeIn(nameOf(section), "Crew");
    await blurName(section);
    await answerAdd();
    expect(stored["repo-beta"]).toEqual({ chat: "release-notes", name: "Crew" });
    expect(line(section)).toBe(LINE_TO("Release Notes"));
    expect(nameOf(section).value).toBe("Crew");
  });

  for (const later of ["Off", "a listed group"] as const) {
    test(`${host.name} is reopened while a chat is being added and ${later} is pressed: the later choice stays`, async () => {
      const { section, answerAdd } = await reopenWhileAdding();
      await click(q(section, later === "Off" ? "[data-seat-reports-switch]" : '[data-seat-reports-chat="design-lounge"]'));
      await answerAdd();
      expect(stored["repo-beta"]).toEqual(later === "Off" ? { chat: null } : { chat: "design-lounge", name: "Beta" });
      expect(line(section)).toBe(later === "Off" ? "Reports go to the log only." : LINE_TO("Design Lounge"));
      expect(puts).toHaveLength(1);
    });
  }
}

test("open board settings wait for a confirmed installation reader", async () => {
  const { setTeamViewForTests } = await import("@/components/team/teamClient");
  const { useShareProject } = await import("@/components/links/useShareProject");
  const { useProjectRules } = await import("@/components/roleMemory/projectRules");
  const { useCodexTierOffer } = await import("@/components/codexTierOffer");
  const { MemoryReadingProvider } = await import("@/components/memory/MemoryPage");
  const { useSeatTickSettings } = await import("./useSeatTickSettings");
  const project = "repo-shared";
  function Settings() {
    useProjectRules(project);
    useShareProject(project);
    useSeatTickSettings(project, true);
    useCodexTierOffer({ enabled: true, model: "model", account: "" });
    return <MemoryReadingProvider project={project}><Section project={project} /></MemoryReadingProvider>;
  }
  const paths = new Set(["/api/monitor/seat-tick/settings", "/api/telegram/bot", "/api/accounts/codex/models",
    "/api/memory/settings", "/api/links/shared", "/api/role-memory"]);
  const seen = new Set<string>();
  const fetcher = globalThis.fetch;
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname;
    if (!paths.has(path)) return fetcher(input, init);
    seen.add(path);
    return json({}, 503);
  }, { preconnect: fetcher.preconnect });
  const reader = (role: "member" | "owner") => setTeamViewForTests({
    mode: "team", members: [], me: { id: role, name: role, role, color: "teal", initials: "A", status: "active", telegram: null },
    methods: { approval: false, telegram: { available: false, botUsername: null }, passkey: { available: false } },
  });
  setTeamViewForTests(null);
  try {
    await mountHost(<Settings />);
    expect([...seen]).toEqual([]);
    await act(async () => reader("member"));
    await settle();
    expect([...seen]).toEqual([]);
    await act(async () => reader("owner"));
    await settle();
    expect(seen).toEqual(paths);
  } finally { act(() => soloReader()); }
});
