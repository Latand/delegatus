"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { suggestChatAlias, type TelegramBotStatusPayload } from "@/lib/telegram/bot/contracts";

/**
 * Client state for the Bot section of the Telegram panel
 * (`docs/design/telegram-bot-account.md`, Decision 8). The same shape as
 * `useTelegramConnection`: one status payload, one busy flag, actions that
 * re-sync from the payload the server returns. It polls only while the panel
 * is open. The token passes through `connect` once and is never kept.
 */

const POLL_MS = 30_000;

export type TelegramBotState = {
  status: TelegramBotStatusPayload | null;
  busy: boolean;
  /** Chats whose posting switch or alias is being written: only their row waits. */
  pending?: ReadonlySet<string>;
  /** The last action's sanitized error code, or `"transport"`. */
  failure: { code: string } | null;
  refresh(fresh?: boolean): Promise<void>;
  connect(token: string): Promise<void>;
  setChat(chatId: string, alias: string, postAllowed: boolean): Promise<void>;
  /** Adds a chat by its id or @username and allows posting in it; answers
      the alias it got, or null when it was refused (`failure` says why). */
  addChat(chat: string, alias?: string): Promise<string | null>;
  /** The operator's silent test post; true once Telegram accepted it. */
  testPost(chat: string): Promise<boolean>;
  /** The folders `telegram_bot_send_document` may read from; an empty list
      returns to the default. True once the server stored them. */
  setDocumentRoots(roots: string[]): Promise<boolean>;
  addBot?(token: string): Promise<void>;
  removeBot?(bot: string): Promise<void>;
  assignBot?(chatId: string, bot: string | null): Promise<void>;
  /** Stores what a paired clone sees in a group; switching on asks Celestia
      whether the pairing's owner belongs to the group. */
  setGroupIntake?(chatId: string, enabled: boolean): Promise<void>;
  remove(): Promise<void>;
};

type Outcome = { payload: TelegramBotStatusPayload; body: Record<string, unknown> } | { payload: null; code: string };

async function readOutcome(response: Response): Promise<Outcome> {
  const json = await response.json().catch(() => null) as { bot?: TelegramBotStatusPayload; code?: unknown } | null;
  if (response.ok && json?.bot) return { payload: json.bot, body: json as Record<string, unknown> };
  const code = typeof json?.code === "string" && /^[a-z_]{1,40}$/.test(json.code) ? json.code : "action_failed";
  return { payload: null, code };
}

export function useTelegramBot(enabled: boolean): TelegramBotState {
  const [status, setStatus] = useState<TelegramBotStatusPayload | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ code: string } | null>(null);
  const sequenceRef = useRef(0);

  const load = useCallback(async () => {
    const sequence = ++sequenceRef.current;
    try {
      const outcome = await readOutcome(await fetch("/api/telegram/bot"));
      if (sequence !== sequenceRef.current) return;
      if (outcome.payload) setStatus(outcome.payload);
      else setFailure({ code: outcome.code });
    } catch {
      if (sequence === sequenceRef.current) setFailure({ code: "transport" });
    }
  }, []);

  const act = useCallback(async (body: Record<string, unknown>, quiet = false): Promise<Record<string, unknown> | null> => {
    if (!quiet) setBusy(true);
    setFailure(null);
    const sequence = ++sequenceRef.current;
    try {
      const outcome = await readOutcome(await fetch("/api/telegram/bot", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }));
      if (outcome.payload) {
        if (sequence === sequenceRef.current) setStatus(outcome.payload);
        return outcome.body;
      }
      setFailure({ code: outcome.code });
      return null;
    } catch {
      setFailure({ code: "transport" });
      return null;
    } finally {
      if (!quiet) setBusy(false);
    }
  }, []);
  /* A chat's switch, its alias and the document roots are local stores with no
     Telegram request: each shows at once and a refusal puts the stored value
     back (audit B38, B39). Only the chat being written waits, so a second
     press on it sends nothing. A refusal restores only what its own press
     drew: another chat's write, drawn or answered meanwhile, stays. */
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const pendingRef = useRef(new Set<string>());
  const drawn = useCallback(async (
    predict: (held: TelegramBotStatusPayload) => TelegramBotStatusPayload,
    restore: (current: TelegramBotStatusPayload, before: TelegramBotStatusPayload) => TelegramBotStatusPayload,
    body: Record<string, unknown>,
  ) => {
    let before: TelegramBotStatusPayload | null = null;
    setStatus((held) => { before = held; return held ? predict(held) : held; });
    const answer = await act(body, true);
    if (!answer) setStatus((held) => (held && before ? restore(held, before) : held));
    return answer;
  }, [act]);
  const setChat = useCallback(async (chatId: string, alias: string, postAllowed: boolean) => {
    if (pendingRef.current.has(chatId)) return;
    pendingRef.current.add(chatId);
    setPending(new Set(pendingRef.current));
    await drawn(
      /* Posting on with no alias is the server's to name; draw its likely pick until the answer corrects it. */
      (held) => ({ ...held, chats: held.chats.map((chat) => {
        if (chat.chatId !== chatId) return chat;
        const shown = alias || (postAllowed ? suggestChatAlias(chat.title) || `chat-${chatId.replace(/^-/, "").slice(-6)}` : "");
        return { ...chat, alias: shown || null, postAllowed, postable: postAllowed && chat.member };
      }) }),
      (current, before) => ({ ...current, chats: current.chats.map((chat) => chat.chatId === chatId ? before.chats.find((held) => held.chatId === chatId) ?? chat : chat) }),
      { action: "chat", chatId, alias, postAllowed },
    );
    pendingRef.current.delete(chatId);
    setPending(new Set(pendingRef.current));
  }, [drawn]);
  /* The sender of a chat is a local store write too. */
  const assignBot = useCallback(async (chatId: string, bot: string | null) => {
    await drawn(
      (held) => ({ ...held, chats: held.chats.map((chat) => chat.chatId === chatId ? { ...chat, assignedBot: bot } : chat) }),
      (current, before) => ({ ...current, chats: current.chats.map((chat) => chat.chatId === chatId ? { ...chat, assignedBot: before.chats.find((held) => held.chatId === chatId)?.assignedBot ?? null } : chat) }),
      { action: "chat_bot", chatId, bot },
    );
  }, [drawn]);
  const setGroupIntake = useCallback(async (chatId: string, enabled: boolean) => {
    if (pendingRef.current.has(chatId)) return;
    pendingRef.current.add(chatId);
    setPending(new Set(pendingRef.current));
    await drawn(
      (held) => ({ ...held, chats: held.chats.map((chat) => chat.chatId === chatId && chat.intake ? { ...chat, intake: { ...chat.intake, enabled } } : chat) }),
      (current, before) => ({ ...current, chats: current.chats.map((chat) => chat.chatId === chatId ? { ...chat, intake: before.chats.find((held) => held.chatId === chatId)?.intake } : chat) }),
      { action: "intake", chatId, enabled },
    );
    pendingRef.current.delete(chatId);
    setPending(new Set(pendingRef.current));
  }, [drawn]);
  const setDocumentRoots = useCallback(async (roots: string[]) => {
    if (!roots.length) return (await act({ action: "documents", roots })) !== null;
    return (await drawn((held) => ({ ...held, documents: { roots, custom: true } }), (current, before) => ({ ...current, documents: before.documents }), { action: "documents", roots })) !== null;
  }, [act, drawn]);

  useEffect(() => {
    if (!enabled) return;
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [enabled, load]);

  return {
    status,
    busy,
    pending,
    failure,
    refresh: async (fresh = false) => { if (fresh) await act({ action: "refresh" }); else await load(); },
    connect: async (token) => { await act({ action: "connect", token }); },
    setChat,
    addChat: async (chat, alias) => {
      const body = await act({ action: "add", chat, ...(alias ? { alias } : {}) });
      const added = body?.added as { chat?: unknown } | undefined;
      return typeof added?.chat === "string" ? added.chat : null;
    },
    testPost: async (chat) => (await act({ action: "test", chat })) !== null,
    setDocumentRoots,
    addBot: async (token) => { await act({ action: "add_bot", token }); },
    removeBot: async (bot) => { await act({ action: "remove_bot", bot }); },
    assignBot,
    setGroupIntake,
    remove: async () => { await act({ action: "remove" }); },
  };
}
