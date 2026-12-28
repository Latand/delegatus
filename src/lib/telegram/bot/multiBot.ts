import type { Database } from "bun:sqlite";
import { parseSqliteJson } from "@/lib/sqliteReadAttribution";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { TELEGRAM_BOT_ERROR_TEXT, type TelegramBotRefusal, type TelegramChatBot, type TelegramLastDelivery, type TelegramPostingBot } from "./contracts";
import { scrubTelegramDiagnostic } from "./diagnostics";
import { adaptTelegramLinks } from "./plainText";
import { TelegramBotError, sendFailure } from "./errors";
import { outboundState, releaseUnsentClaim, type PublicationTarget } from "./outbound";
import type { ChatRow, TelegramBotStore } from "./store";
import type { BotCallResult, BotTransport } from "./transport";
import { cloneChatView, cloneSupportRefusal, cloneTransport, type ClonePostingPort } from "./clone";
import { cloneChoice, cloneSenderIdentity, type CloneRoute } from "@/lib/externalRelay/cloneDirectory";
import type { ClonePublicationKind } from "@/lib/externalRelay/clonePublication";

export interface PostingAuthority {
  cloneRoute?: CloneRoute | null;
  publicationKind?: ClonePublicationKind;
  legacyReview?: { marked: boolean };
  publicationFallbacks?: Record<number, string>;
  publicationPlan?: Record<number, boolean>;
  beforeBot?: (bot: PostingBot) => Promise<void>;
  senderId?: string;
  /** Re-send a pending send to the clone that started it (`senderId`) under
      its recorded key, which Celestia deduplicates. A receipt settles the
      claim. A refusal of this retry cannot settle the earlier attempt, which
      may have been lost after Celestia admitted it, so no other sender runs;
      the one exception is a front end's 413 (`resumeProvesUnsent`). */
  resumeClone?: boolean;
}

/** The Bot API's upload limit for a file sent by a direct bot. */
export const BOT_API_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;

/** A file a direct bot cannot upload is refused before anything is sent. */
export function directUploadRefusal(params: Record<string, unknown>): TelegramBotError | null {
  for (const field of ["video", "document", "photo"] as const) {
    const file = params[field];
    if (file instanceof Blob && file.size > BOT_API_UPLOAD_MAX_BYTES)
      return new TelegramBotError("document_too_large", `The file is ${(file.size / 1048576).toFixed(1)} MB and a direct bot can upload at most 50 MB, so nothing was sent`);
  }
  return null;
}

/** A front end's 413 refuses an upload by its declared length before Relay
    reads the key. The earlier attempt under this key carried the same file,
    so it could have reached Relay only under a larger limit that has since
    been lowered; the retry therefore settles as unsent and may fall back
    under the usual refusal rules. */
const resumeProvesUnsent = (result: Extract<BotCallResult, { ok: false }>) =>
  result.classified?.reason === "front_end_too_large" && result.classified.fallback;

/** Why a refused retry leaves the earlier attempt unsettled. */
function resumeRefusal(result: Extract<BotCallResult, { ok: false }>): string {
  return result.classified?.reason === "front_end_too_large"
    ? "The clone relay's front end refused this retry's upload as too large (HTTP 413) before Celestia could look up the earlier attempt"
    : `Celestia refused this retry (${sendFailure(result).code}), which does not show whether the earlier attempt posted`;
}

/** The advice for a resumed clone send that cannot be settled now. */
const RESUME_UNSETTLED = "The earlier send under this clientRequestId may already be posted. Check the chat; if the post is not there, send it again under a new clientRequestId";

export type PostingBot = TelegramPostingBot & { id: string; transport: BotTransport; clone?: CloneRoute };
export type BotAttempt = TelegramBotRefusal & { botId: string };
export type Membership = Omit<TelegramChatBot, "name" | "username" | "assigned"> & {
  canSendVideos?: boolean | null; // Absent from cached memberships written before video support.
  expiresAt: string; source: "check" | "refusal" | "update";
};
export const publicBot = (b: Pick<PostingBot, "name" | "username">) => ({ name: b.name, username: b.username });
export const publicRefusals = (attempts: BotAttempt[]) => attempts.map(({ botId, bot, code, reason, retryAfterSeconds, source, at }) => ({ bot, code, reason,
  ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}), source, at,
  ...(botId.startsWith("clone:") ? { clone: true as const } : {}) }));
const mayFallback = (r: BotCallResult, code: string) => !r.ok && (r.classified ? r.classified.fallback : r.kind === "http"
  && ["forbidden", "bot_not_in_chat", "not_enough_rights", "token_rejected"].includes(code));

export type PostingCapability = "canPost" | "canSendPhotos" | "canSendDocuments" | "canSendVideos";

function botPostingRefusal(bot: PostingBot, membership: Membership | null, capability: PostingCapability): TelegramBotError | null {
  if (bot.tokenState === "rejected") return new TelegramBotError("token_rejected", "Telegram rejected the bot token");
  if (membership?.[capability] !== false) return null;
  if (membership.member === false) return new TelegramBotError("bot_not_in_chat", "the bot is no longer in the chat");
  return new TelegramBotError("not_enough_rights", "the bot may not post this content here");
}

export function botRows(db: Database): Array<{ bot_id: string; name: string; username: string | null; token_state: "ok" | "rejected" }> {
  return db.query<{ bot_id: string; name: string; username: string | null; token_state: "ok" | "rejected" }, []>(
    "SELECT bot_id, name, username, token_state FROM sending_bots ORDER BY connected_at, rowid").all();
}

/** One owner of bounded, per-pair in-flight checks. Nothing runs on the poll tick. */
export class BotSelector {
  readonly #checks = new Map<string, { transport: BotTransport; work: Promise<Membership | null> }>();
  constructor(private readonly store: TelegramBotStore, private readonly now: () => Date,
    private readonly bots: () => PostingBot[], private readonly clones?: ClonePostingPort) {}

  async check(bot: PostingBot, chat: ChatRow, force = false, capability?: PostingCapability): Promise<Membership | null> {
    if (chat.type === "private") return null;
    const key = JSON.stringify([chat.chatId, bot.id]);
    const running = this.#checks.get(key);
    if (running?.transport === bot.transport) return running.work;
    const work = withViewerOperation("telegram.membership-check", async () => {
      const old = await this.membership(chat.chatId, bot.id);
      if (!force && old && Date.parse(old.expiresAt) > this.now().getTime()
        && (capability !== "canSendVideos" || old.canSendVideos !== undefined)) return old;
      const result = await bot.transport.call<Record<string, unknown>>("getChatMember", {
        chat_id: Number(chat.chatId), user_id: Number(bot.id),
      }, { timeoutMs: 5000 });
      let status: Membership["status"] = null;
      let rights: Record<string, unknown> = {};
      let member: boolean | null = null;
      let reason: string | null = null;
      if (!result.ok) {
        const error = sendFailure(result);
        if (error.code === "token_rejected") { await this.rejectToken(bot); return null; }
        if (!mayFallback(result, error.code)) return null;
        reason = error.code === "not_enough_rights" ? "not_enough_rights" : "bot_not_in_chat";
        member = error.code === "not_enough_rights" ? true : false;
        if (member) rights = { can_send_messages: false, can_send_photos: false, can_send_documents: false, can_send_videos: false };
        if (/kicked/i.test(result.description ?? "")) status = "kicked";
      } else {
        const m = result.result;
        if (!m || !["creator", "administrator", "member", "restricted", "left", "kicked"].includes(String(m.status))) return null;
        status = m.status as Membership["status"];
        member = status !== "left" && status !== "kicked" && !(status === "restricted" && m.is_member === false);
        if (!member) reason = "bot_not_in_chat";
        else if (status === "creator" || (status === "administrator" && (chat.type !== "channel" || m.can_post_messages === true))) {
          rights = { can_send_messages: true, can_send_photos: true, can_send_documents: true, can_send_videos: true,
            can_manage_topics: status === "creator" || m.can_manage_topics === true };
        } else if (chat.type === "channel") rights = { can_send_messages: false, can_send_photos: false, can_send_documents: false, can_send_videos: false };
        else if (status === "restricted") rights = m;
        else {
          const full = await bot.transport.call<{ permissions?: Record<string, unknown> }>("getChat", { chat_id: Number(chat.chatId) }, { timeoutMs: 5000 });
          if (full.ok) rights = full.result?.permissions ?? {};
          else {
            const error = sendFailure(full);
            if (error.code === "token_rejected") { await this.rejectToken(bot); return null; }
            if (!mayFallback(full, error.code)) return null;
            reason = error.code === "not_enough_rights" ? "not_enough_rights" : "bot_not_in_chat";
            member = error.code === "not_enough_rights";
            rights = { can_send_messages: false, can_send_photos: false, can_send_documents: false, can_send_videos: false };
            status = /kicked/i.test(full.description ?? "") ? "kicked" : null;
          }
        }
      }
      const bool = (key: string): boolean | null => member === false ? false : typeof rights[key] === "boolean" ? rights[key] as boolean : null;
      const canPost = bool("can_send_messages");
      if (canPost === false && !reason) reason = "not_enough_rights";
      const at = this.now();
      const row: Membership = { source: "check", member, status, canPost, canSendPhotos: bool("can_send_photos"), canSendDocuments: bool("can_send_documents"),
        canSendVideos: bool("can_send_videos"), canManageTopics: bool("can_manage_topics"), reason, checkedAt: at.toISOString(),
        expiresAt: new Date(at.getTime() + ([canPost, bool("can_send_photos"), bool("can_send_documents"), bool("can_send_videos")].includes(false) ? 10 * 60_000 : 6 * 3600_000)).toISOString() };
      await this.saveMembership(bot, chat, row);
      return row;
    });
    const check = { transport: bot.transport, work };
    this.#checks.set(key, check);
    try { return await work; } finally { if (this.#checks.get(key) === check) this.#checks.delete(key); }
  }

  /** Re-read the recorded pair after an external chat lookup that may deliver
   * a newer membership update while it was in flight. */
  async assertCurrentPostingEligibility(bot: PostingBot, chat: ChatRow): Promise<void> {
    if (bot.tokenState === "rejected") throw new TelegramBotError("token_rejected", "Telegram rejected the bot token");
    if (chat.type === "private") return;
    const membership = await this.membership(chat.chatId, bot.id);
    if (membership && Date.parse(membership.expiresAt) > this.now().getTime()) {
      const refusal = botPostingRefusal(bot, membership, "canPost");
      if (refusal) throw refusal;
    }
  }

  async observeUpdate(bot: PostingBot, chat: ChatRow, update: Record<string, unknown>): Promise<void> {
    if (chat.type === "private") return;
    const status = update.status as Membership["status"];
    if (!status || !["creator", "administrator", "member", "restricted", "left", "kicked"].includes(status)) return;
    const member = status !== "kicked" && status !== "left" && !(status === "restricted" && update.is_member === false);
    const admin = status === "creator" || (status === "administrator" && (chat.type !== "channel" || update.can_post_messages === true));
    const permission = (key: string): boolean | null => !member ? false : admin ? true
      : chat.type === "channel" ? false : status === "restricted" && typeof update[key] === "boolean" ? update[key] as boolean : null;
    const at = this.now();
    const canPost = permission("can_send_messages");
    await this.saveMembership(bot, chat, { source: "update", member, status, canPost, canSendPhotos: permission("can_send_photos"), canSendDocuments: permission("can_send_documents"),
      canSendVideos: permission("can_send_videos"),
      canManageTopics: !member ? false : status === "creator" ? true : typeof update.can_manage_topics === "boolean" ? update.can_manage_topics as boolean : null,
      reason: !member ? "bot_not_in_chat" : canPost === false ? "not_enough_rights" : null,
      checkedAt: at.toISOString(), expiresAt: new Date(at.getTime() + (canPost === false ? 600_000 : canPost === null ? 0 : 6 * 3600_000)).toISOString() });
  }

  private membership(chatId: string, botId: string): Promise<Membership | null> {
    return outboundState(this.store.filename, false, db => {
      const row = db.query<{ value_json: string }, [string, string]>("SELECT value_json FROM chat_bots WHERE chat_id=? AND bot_id=?").get(chatId, botId);
      return row ? parseSqliteJson(row.value_json, db) as Membership : null;
    });
  }
  private async saveMembership(bot: PostingBot, chat: ChatRow, row: Membership): Promise<void> {
    await outboundState(this.store.filename, true, db => {
      if (!this.bots().some(b => b.id === bot.id && b.transport === bot.transport) || !db.query("SELECT 1 FROM chats WHERE chat_id=?").get(chat.chatId)) return;
      db.query("INSERT OR REPLACE INTO chat_bots(chat_id, bot_id, value_json) VALUES (?, ?, ?)").run(chat.chatId, bot.id, JSON.stringify(row));
      if (bot.receiving) db.query("UPDATE chats SET bot_status=? WHERE chat_id=?").run(row.status, chat.chatId);
    });
  }

  /** An explicit action checks a bounded page, oldest pairs first on refresh. */
  async refresh(bots: PostingBot[], limit: number, newestFirst = false): Promise<void> {
    const pairs = await outboundState(this.store.filename, false, db => {
      const rows: Array<{ chatId: string; botId: string; checkedAt: string | null; postedAt: string | null }> = [];
      for (const bot of bots) {
        rows.push(...db.query<{ chatId: string; checkedAt: string | null; postedAt: string | null }, [string, number]>(`
          SELECT c.chat_id AS chatId, json_extract(cb.value_json, '$.checkedAt') AS checkedAt, c.last_post_at AS postedAt
          FROM chats c LEFT JOIN chat_bots cb ON cb.chat_id=c.chat_id AND cb.bot_id=?
          WHERE c.post_allowed=1 AND c.type<>'private'
          ORDER BY ${newestFirst ? "c.last_post_at DESC, c.chat_id" : "checkedAt, c.chat_id"} LIMIT ?
        `).all(bot.id, limit).map(row => ({ ...row, botId: bot.id })));
      }
      return rows.sort((a, b) => newestFirst
        ? (b.postedAt ?? "").localeCompare(a.postedAt ?? "") || a.chatId.localeCompare(b.chatId) || a.botId.localeCompare(b.botId)
        : (a.checkedAt ?? "").localeCompare(b.checkedAt ?? "") || a.chatId.localeCompare(b.chatId) || a.botId.localeCompare(b.botId)).slice(0, limit);
    });
    for (const pair of pairs) {
      const bot = bots.find(bot => bot.id === pair.botId);
      const chat = this.store.chat(pair.chatId);
      if (bot && chat && this.bots().some(current => current.id === bot.id)) await this.check(bot, chat, true);
    }
  }
  private async rejectToken(bot: PostingBot): Promise<void> {
    bot.tokenState = "rejected";
    await outboundState(this.store.filename, true, db => {
      if (!this.bots().some(current => current.id === bot.id && current.transport === bot.transport)) return;
      if (bot.receiving) db.query("UPDATE bot SET receiving='token_rejected' WHERE id=1").run();
      else db.query("UPDATE sending_bots SET token_state='rejected' WHERE bot_id=?").run(bot.id);
    });
  }

  /** Snapshots use the store's existing read connection; never call Telegram. */
  view(db: Database, chat: ChatRow, bots: PostingBot[]) {
    const saved = db.query<{ assigned_bot: string | null; last_delivery: string | null }, [string]>("SELECT assigned_bot, last_delivery FROM chats WHERE chat_id=?").get(chat.chatId)!;
    const rows = db.query<{ bot_id: string; value_json: string }, [string]>("SELECT bot_id, value_json FROM chat_bots WHERE chat_id=?").all(chat.chatId);
    const pairs = new Map(rows.map(r => [r.bot_id, parseSqliteJson(r.value_json, db) as Membership]));
    const views: TelegramChatBot[] = bots.filter(b => chat.type !== "private" || b.receiving).map(b => {
      const m = pairs.get(b.id);
      const fresh = m && Date.parse(m.expiresAt) > this.now().getTime();
      const privateMember = chat.botStatus !== "kicked" && chat.botStatus !== "left";
      return { ...publicBot(b), assigned: b.id === saved.assigned_bot,
        member: chat.type === "private" ? privateMember : fresh ? m.member : !m && b.receiving ? privateMember : null,
        status: m?.status ?? (b.receiving ? chat.botStatus : null),
        canPost: b.tokenState === "rejected" ? false : chat.type === "private" ? privateMember : fresh ? m.canPost : !m && b.receiving && !privateMember ? false : null,
        canSendPhotos: fresh ? m.canSendPhotos : null, canSendDocuments: fresh ? m.canSendDocuments : null,
        canManageTopics: fresh ? m.canManageTopics : null, reason: b.tokenState === "rejected" ? "token_rejected" : fresh ? m.reason : null, checkedAt: m?.checkedAt ?? null };
    });
    if (this.clones && chat.type !== "private" && this.clones.groupRoutes) {
      views.unshift(...this.clones.groupRoutes(chat.chatId).map(route => cloneChatView(route, saved.assigned_bot)));
    } else {
      const clone = this.clones?.peek(chat.chatId);
      if (clone) views.unshift(cloneChatView(clone, saved.assigned_bot));
    }
    const assignedBot = saved.assigned_bot?.startsWith("clone:") ? saved.assigned_bot
      : bots.find(b => b.id === saved.assigned_bot)?.username ?? null;
    return { bots: views, assignedBot,
      lastDelivery: saved.last_delivery ? parseSqliteJson(saved.last_delivery, db) as TelegramLastDelivery : null };
  }

  private assignedBot(chatId: string) {
    return outboundState(this.store.filename, false, db => db.query<{ assigned_bot: string | null }, [string]>(
      "SELECT assigned_bot FROM chats WHERE chat_id=?",
    ).get(chatId)?.assigned_bot);
  }

  private orderedBots(chat: ChatRow, connected: PostingBot[], assigned: string | null | undefined, retryBot?: string | null) {
    return connected.filter(bot => chat.type !== "private" || bot.receiving)
      .sort((a, b) => Number(b.id === retryBot) - Number(a.id === retryBot) || Number(b.id === assigned) - Number(a.id === assigned));
  }

  /** Native operations share posting eligibility, without making a message send claim. */
  async withNativePostingBot<T>(chat: ChatRow, authorize: () => void, run: (bot: PostingBot, assertCurrent: () => void) => Promise<T>): Promise<T> {
    const assigned = await this.assignedBot(chat.chatId);
    authorize();
    const connected = this.bots();
    if (!connected.length) throw new TelegramBotError("bot_not_connected", "no Telegram Bot API bot is connected");
    const candidates = this.orderedBots(chat, connected, assigned).map(bot => ({ bot, checked: false }));
    let firstRefusal: TelegramBotError | undefined;
    for (const { bot, checked } of candidates) {
      authorize();
      const membership = checked || bot.tokenState === "rejected" ? null : await this.check(bot, chat);
      if (!checked && chat.type !== "private" && bot.tokenState !== "rejected" && membership?.canPost == null) {
        // As for sends, try known posting members before unknown pairs.
        candidates.push({ bot, checked: true });
        continue;
      }
      const refusal = botPostingRefusal(bot, membership, "canPost");
      if (refusal) {
        firstRefusal ??= refusal;
        continue;
      }
      const assertCurrent = () => {
        authorize();
        if (!this.bots().some(current => current.id === bot.id && current.transport === bot.transport && current.tokenState === "ok")) {
          throw new TelegramBotError("chat_not_allowed", "the selected bot changed or became unavailable");
        }
      };
      assertCurrent();
      try {
        return await run(bot, assertCurrent);
      } catch (error) {
        if (!(error instanceof TelegramBotError) || !["bot_not_in_chat", "chat_unknown", "token_rejected", "not_enough_rights", "forbidden"].includes(error.code)) throw error;
        firstRefusal ??= error;
      }
    }
    throw firstRefusal ?? new TelegramBotError("bot_not_in_chat", "no connected bot can post here");
  }

  selection(chat: ChatRow, caller: string, key: string, capability: PostingCapability,
    target: (botId: string) => PublicationTarget | null, authorizePosting: (bot?: PostingBot, destinationChatId?: string) => void,
    authority?: PostingAuthority) {
    chat = { ...chat };
    const connected = this.bots();
    let retryBot: string | null = null;
    let selected: PostingBot | null = null;
    let pinned = false;
    let publicationTarget: PublicationTarget | null = null;
    let clonePreflightRefusal: { route: CloneRoute; reason: string } | null = null;
    const resume = authority?.resumeClone === true && !!authority.senderId?.startsWith("clone:");
    // Cleared once the resumed clone proves its key unused; then the normal
    // refusal rules (including fallback) apply.
    let resumeOpen = resume;
    const attempts: BotAttempt[] = [];
    const available = (bot: PostingBot) => bot.clone ? this.clones?.valid(bot.clone, chat.chatId) === true : this.bots().some(b => b.id === bot.id);
    const assignedBot = () => this.assignedBot(chat.chatId);
    let initialAssignment: string | null | undefined;
    const authorize = (bot?: PostingBot, destination?: unknown) => {
      if (!pinned && !authority?.senderId && initialAssignment !== undefined && chat.type !== "private"
        && this.store.assignedBot(chat.chatId) !== initialAssignment)
        throw new TelegramBotError("chat_not_allowed", "the chat's bot assignment changed; check the Telegram panel and retry");
      authorizePosting(bot, destination === undefined ? undefined : String(destination));
    };
    const fields = () => ({ ...(selected ? { sentBy: publicBot(selected) } : {}), ...(attempts.length ? { refusals: publicRefusals(attempts) } : {}) });
    const delivery = async (state: TelegramLastDelivery["state"]) => {
      try { await outboundState(this.store.filename, true, db => {
        db.query("UPDATE chats SET last_delivery=? WHERE chat_id=COALESCE((SELECT chat_id FROM sends WHERE caller_key=? AND client_request_id=?), ?)").run(JSON.stringify({ at: this.now().toISOString(), state,
          ...(selected ? { bot: publicBot(selected) } : {}), refusals: publicRefusals(attempts) }), caller, key, chat.chatId);
      }); } catch {
        throw new TelegramBotError("send_uncertain", "the delivery outcome could not be recorded; keep the same send key to avoid a duplicate");
      }
    };
    const resumeUnsettled = async (why: string, result?: Extract<BotCallResult, { ok: false }>) => {
      await delivery("uncertain");
      const seconds = result?.classified?.code === "rate_limited" ? result.retryAfterSeconds ?? 1 : null;
      // A rate limit passes; the same key can settle the send after the wait.
      return new TelegramBotError("send_uncertain", seconds !== null
        ? `Celestia is rate-limiting sends, so the earlier send under this clientRequestId was not re-checked; retry with the same clientRequestId after ${seconds} s`
        : `${why}. ${RESUME_UNSETTLED}`, { refusals: publicRefusals(attempts), ...(seconds !== null ? { retryAfterSeconds: seconds } : {}) });
    };
    const record = async (bot: Pick<PostingBot, "id" | "name" | "username">, error: TelegramBotError, source: "send" | "check") => {
      const refusal: BotAttempt = { botId: bot.id, bot: publicBot(bot), code: error.code,
        reason: error.code === "rate_limited" ? TELEGRAM_BOT_ERROR_TEXT.rate_limited : scrubTelegramDiagnostic(error.message),
        ...(error.extra.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.extra.retryAfterSeconds } : {}), source, at: this.now().toISOString() };
      const previous = attempts.findIndex(a => a.botId === bot.id);
      if (previous < 0) attempts.push(refusal); else attempts[previous] = refusal;
      // The next bot is unreachable until this transaction has committed.
      await outboundState(this.store.filename, true, db => {
        db.query("UPDATE sends SET attempts=? WHERE caller_key=? AND client_request_id=? AND state='pending'")
          .run(JSON.stringify(attempts), caller, key);
      });
    };
    const refreshRefusal = async (bot: PostingBot, result: Extract<BotCallResult, { ok: false }>, error: TelegramBotError) => {
      if (error.code === "token_rejected") await this.rejectToken(bot);
      else if (chat.type !== "private") {
        const refreshed = await this.check(bot, chat, true);
        /* A closed forum topic says nothing about this bot's chat-wide rights.
           The forced check above owns that cache row, including when it found
           that chat-wide posting itself is unavailable. */
        if (/TOPIC_CLOSED/i.test(result.description ?? "")) return;
        if (!refreshed || refreshed[capability] !== false) {
          const at = this.now();
          await this.saveMembership(bot, chat, { source: "refusal", member: /kicked/i.test(result.description ?? "") ? false : refreshed?.member ?? (error.code === "not_enough_rights"),
            status: /kicked/i.test(result.description ?? "") ? "kicked" : refreshed?.status ?? null,
            canPost: capability === "canPost" ? false : refreshed?.canPost ?? null,
            canSendPhotos: capability === "canSendPhotos" ? false : refreshed?.canSendPhotos ?? null,
            canSendDocuments: capability === "canSendDocuments" ? false : refreshed?.canSendDocuments ?? null,
            canSendVideos: capability === "canSendVideos" ? false : refreshed?.canSendVideos ?? null,
            canManageTopics: refreshed?.canManageTopics ?? null, reason: error.code, checkedAt: at.toISOString(),
            expiresAt: new Date(at.getTime() + 600_000).toISOString() });
        }
      }
    };
    const dispatch = async <T,>(bot: PostingBot, method: string, params: Record<string, unknown>, options: Parameters<BotTransport["call"]>[2]) => {
      const result = await bot.transport.call<T>(method, params, options);
      if (bot.clone || result.ok || result.kind !== "http" || result.status !== 400
        || !/mention|user[_ ]id[_ ]invalid|user (?:not found|is inaccessible)|no access to the user|invalid user (?:id|identifier)|can't find (?:the )?user|can't parse entities/i.test(result.description ?? "")) return result;
      const readable = adaptTelegramLinks(params, "omitMentions");
      if (readable === params) return result;
      if (!available(bot)) throw new TelegramBotError("chat_not_allowed", "the selected bot was removed");
      authorize(bot, params.chat_id);
      return bot.transport.call<T>(method, readable, options);
    };
    const transport: BotTransport = { call: async <T,>(method: string, params: Record<string, unknown>, options?: Parameters<BotTransport["call"]>[2]): Promise<BotCallResult<T>> => {
      try {
      if (method === "sendRichMessage") capability = (params.rich_message as { media?: unknown[] } | undefined)?.media?.length ? "canSendPhotos" : "canPost";
      if (selected && !available(selected))
        throw new TelegramBotError("chat_not_allowed", "the selected bot was removed");
      if (pinned && selected) {
        authorize(selected, params.chat_id);
        const result = await dispatch<T>(selected, method, params, options);
        if (!result.ok && resumeOpen && selected.clone && result.kind === "http") throw await resumeUnsettled(resumeRefusal(result), result);
        if (!result.ok) {
          if (result.kind === "network_failed" || result.kind === "timed_out") await delivery("uncertain");
          else {
            const error = sendFailure(result);
            await record(selected, error, "send");
            if (!selected.clone && mayFallback(result, error.code)) await refreshRefusal(selected, result, error);
            await delivery("refused");
          }
        }
        return result;
      }
      const assigned = await assignedBot();
      initialAssignment = assigned;
      // A pending send belongs to its original pairing even if the chat was reassigned.
      const choice = chat.type === "private" ? undefined : authority?.senderId?.startsWith("clone:")
        ? cloneChoice(authority.senderId) : assigned?.startsWith("clone:") ? assigned : undefined;
      // A resumed clone send keeps direct bots in reserve for a proven unsent key.
      const bots = this.orderedBots(chat, connected, assigned, retryBot).filter(bot => !authority?.senderId || authority.senderId === bot.id || resume);
      const candidates: Array<{ bot: PostingBot; checked?: boolean; membership?: Membership | null }> = bots.map(bot => ({ bot }));
      if (this.clones && (!authority?.senderId || authority.senderId.startsWith("clone:"))) {
        const publicationKind = chat.type === "private" ? authority?.publicationKind : undefined;
        const route = authority?.cloneRoute === undefined
          ? await this.clones.route(chat.chatId, { discoverFileCapabilities: method !== "sendMessage", choice }) : authority.cloneRoute;
        authorize(undefined, chat.chatId);
        const usable = route && (!choice || choice === cloneChoice(cloneSenderIdentity(route)))
          && (!authority?.senderId || authority.senderId === cloneSenderIdentity(route)) && this.clones.valid(route, chat.chatId);
        const reason = usable ? cloneSupportRefusal(route, caller, key, method, params, options?.partIndex ?? 0) : null;
        if (usable && reason) {
          clonePreflightRefusal = { route, reason };
          // A local capability gap is not a Relay proof of non-delivery, so
          // it cannot authorize a Bot API fallback.
          candidates.length = 0;
        } else if (usable) {
          const clone: PostingBot = { id: route.id, name: route.name, username: null, receiving: false, tokenState: "ok", clone: route,
            transport: cloneTransport(this.clones, route, caller, key, async () => authorize(clone, chat.chatId), async (input, part, publicationFallback = false) => {
              await outboundState(this.store.filename, true, db => {
                const row = db.query<{ clone_keys: string; resume_plan: string | null }, [string, string]>("SELECT clone_keys, resume_plan FROM sends WHERE caller_key=? AND client_request_id=? AND state='pending'").get(caller, key);
                if (!row) throw new TelegramBotError("send_uncertain", "the clone send claim is unavailable");
                const keys = parseSqliteJson(row.clone_keys, db) as Record<string, string>;
                if (!publicationFallback && keys[part] && keys[part] !== input.client_key)
                  throw new TelegramBotError("send_uncertain", "the clone send key changed");
                keys[part] = input.client_key;
                if (publicationFallback) {
                  const saved = keys.__publication_fallbacks ? parseSqliteJson(keys.__publication_fallbacks, db) as Record<string, string> : {};
                  saved[String(part)] = input.client_key;
                  keys.__publication_fallbacks = JSON.stringify(saved);
                }
                let resumePlan = row.resume_plan;
                if (resumePlan) {
                  try {
                    const plan = JSON.parse(resumePlan) as Record<string, unknown>;
                    if (plan.kind === "rich-review" && Array.isArray(plan.publicationMarked)
                      && plan.publicationMarked.every(value => typeof value === "boolean") && part >= 0 && part < plan.publicationMarked.length) {
                      const publicationMarked = [...plan.publicationMarked];
                      publicationMarked[part] = input.publication_kind !== undefined;
                      resumePlan = JSON.stringify({ ...plan, publicationMarked });
                    } else if (publicationFallback && plan.method === "sendMessage" && typeof plan.text === "string" && typeof plan.marked === "boolean")
                      resumePlan = JSON.stringify({ ...plan, marked: false, fallbackKey: input.client_key });
                  } catch { /* Non-JSON plans retain their immutable digest; the fallback key still records the exact wire variant. */ }
                }
                db.query("UPDATE sends SET clone_keys=?, resume_plan=? WHERE caller_key=? AND client_request_id=? AND state='pending'")
                  .run(JSON.stringify(keys), resumePlan, caller, key);
              });
            }, async () => {
              if (!authority || !("notice" in authority) || !authority.notice) return;
              await outboundState(this.store.filename, true, db => {
                const result = db.query("UPDATE sends SET clone_dispatch_started=1 WHERE caller_key=? AND client_request_id=? AND state='pending'").run(caller, key);
                if (result.changes !== 1) throw new TelegramBotError("send_uncertain", "the clone send claim is unavailable");
              });
            }, publicationKind, authority?.legacyReview, authority?.publicationFallbacks, authority?.publicationPlan) };
          candidates.unshift({ bot: clone, checked: true });
        } else if (choice || (this.clones.hasPairing?.() ?? true)) {
          const destination = chat.alias ?? chat.chatId;
          const refusal = reason ?? (chat.type === "private" ? this.clones.privateRefusal?.() : null);
          await record({ id: route?.id ?? "clone:unavailable", name: route?.name ?? "Celestia", username: null },
            new TelegramBotError(reason ? "clone_files_unsupported" : "chat_not_allowed", `${destination}: ${refusal ?? "no active paired clone route is verified for this destination"}.`), "check");
          // A missing directory route has no Relay response proving non-delivery.
          // Do not let it silently authorize a Bot API send.
          candidates.length = 0;
        }
      }
      if (resume && !candidates.some(candidate => candidate.bot.clone)) {
        throw await resumeUnsettled(clonePreflightRefusal
          ? `The paired clone that started this send ${clonePreflightRefusal.reason}, so Celestia cannot be asked about it now`
          : "The paired clone that started this send is no longer this chat's verified route, so Celestia cannot be asked about it");
      }
      for (const candidate of candidates) {
        const bot = candidate.bot;
        if (resumeOpen && !bot.clone) continue;
        // A Relay round trip can outlive a private chat's membership change.
        // Refresh Bot API eligibility after that await, immediately before dispatch.
        const membership = candidate.checked ? candidate.membership ?? null : bot.tokenState === "rejected" ? null
          : await this.check(bot, chat, chat.type === "private", capability);
        const dispatchChat = this.store.chat(chat.chatId) ?? chat;
        if (dispatchChat.type === "private" && bot.receiving && (dispatchChat.botStatus === "kicked" || dispatchChat.botStatus === "left")) {
          await record(bot, new TelegramBotError("bot_not_in_chat", "the receiving bot was removed from this private chat"), "check");
          continue;
        }
        if (!candidate.checked && chat.type !== "private" && bot.tokenState !== "rejected" && membership?.[capability] == null) {
          // Check only when reached; unknown pairs wait behind known members.
          candidates.push({ bot, checked: true, membership });
          continue;
        }
        const refusal = botPostingRefusal(bot, membership, capability);
        if (refusal) {
          await record(bot, refusal, "check");
          continue;
        }
        authorize(bot, chat.chatId);
        if (!available(bot)) continue;
        const tooLarge = bot.clone ? null : directUploadRefusal(params);
        if (tooLarge) {
          await record(bot, tooLarge, "check");
          continue;
        }
        if (!bot.clone && authority?.beforeBot) {
          try { await authority.beforeBot(bot); }
          catch (error) {
            if (!(error instanceof TelegramBotError)) throw error;
            await record(bot, error, "check");
            continue;
          }
          authorize(bot, chat.chatId);
        }
        selected = bot;
        try { publicationTarget = bot.clone ? { relayId: bot.clone.relay.id, apiBase: bot.clone.relay.api_base,
          targetId: bot.clone.targetId, ownerId: bot.clone.relay.owner.id } : target(bot.id); }
        catch (error) {
          await releaseUnsentClaim(this.store.filename, caller, key);
          throw error;
        }
        await outboundState(this.store.filename, true, db => {
          authorize(bot, params.chat_id);
          if (!available(bot)) throw new TelegramBotError("chat_not_allowed", "the selected bot was removed");
          db.query("UPDATE sends SET bot_id=?, bot_identity=?, clone_sender_id=? WHERE caller_key=? AND client_request_id=? AND state='pending'")
            .run(bot.id, JSON.stringify(publicBot(bot)), bot.clone ? cloneSenderIdentity(bot.clone) : null, caller, key);
        });
        const finalChat = this.store.chat(chat.chatId) ?? chat;
        if (finalChat.type === "private" && bot.receiving && (finalChat.botStatus === "kicked" || finalChat.botStatus === "left")) {
          const error = new TelegramBotError("bot_not_in_chat", "the receiving bot was removed from this private chat");
          await record(bot, error, "check");
          continue;
        }
        authorize(bot, params.chat_id);
        if (!available(bot)) throw new TelegramBotError("chat_not_allowed", "the selected bot was removed");
        retryBot = null;
        const result = await dispatch<T>(bot, method, params, options);
        if (result.ok) {
          pinned = true;
          const messages = Array.isArray(result.result) ? result.result : [result.result];
          if (!messages.length || messages.some(m => !m || !Number.isSafeInteger(m.message_id) || m.message_id <= 0 || !Number.isSafeInteger(m.date))) {
            await delivery("uncertain");
            return { ok: false, kind: "network_failed", status: null, description: null, retryAfterSeconds: null, migrateToChatId: null };
          }
          return result;
        }
        if (result.kind === "network_failed" || result.kind === "timed_out") {
          pinned = true;
          await delivery("uncertain");
          return result;
        }
        // A refusal speaks for this request only. Celestia marks pre-ledger
        // refusals unused too, so it cannot settle an earlier lost attempt.
        if (resumeOpen && !resumeProvesUnsent(result)) throw await resumeUnsettled(resumeRefusal(result), result);
        resumeOpen = false;
        if (result.migrateToChatId) { retryBot = bot.id; return result; }
        const error = sendFailure(result);
        if (!mayFallback(result, error.code)) {
          await record(bot, error, "send");
          await delivery("refused");
          // A caller may retry a rejected rich payload as bounded text. Keep
          // its bot first, while allowing fallback if that new call is refused.
          retryBot = bot.id;
          return result;
        }
        await record(bot, error, "send");
        if (bot.clone) await delivery("refused");
        if (!bot.clone) await refreshRefusal(bot, result, error);
      }
      if (resumeOpen) throw await resumeUnsettled("The paired clone that started this send could not be reached for this retry");
      if (clonePreflightRefusal && !attempts.some(attempt => attempt.botId === clonePreflightRefusal!.route.id)) {
        const { route, reason } = clonePreflightRefusal;
        await record({ id: route.id, name: route.name, username: null },
          new TelegramBotError(method === "sendMessage" ? "chat_not_allowed" : "clone_files_unsupported",
            `The paired clone "${route.name.slice(0, 128)}" ${reason}.`), "check");
      }
      let first: BotAttempt | undefined = attempts[0];
      // Surface the clone's file refusal after local file senders are exhausted.
      if (capability !== "canPost" && chat.type !== "private" && this.clones && (!authority?.senderId || authority.senderId.startsWith("clone:"))) {
        const route = await this.clones.route(chat.chatId, { discoverFileCapabilities: true, choice });
        if (route && this.clones.valid(route, chat.chatId)) {
          try {
            authorize(undefined, chat.chatId);
          } catch (cause) {
            const error = cause instanceof TelegramBotError ? cause : new TelegramBotError("chat_not_allowed", "posting permission changed");
            const bot = { id: route.id, name: route.name, username: null };
            const refusal: BotAttempt = { botId: bot.id, bot: publicBot(bot), code: error.code,
              reason: error.code === "rate_limited" ? TELEGRAM_BOT_ERROR_TEXT.rate_limited : scrubTelegramDiagnostic(error.message),
              ...(error.extra.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.extra.retryAfterSeconds } : {}),
              source: "check", at: this.now().toISOString() };
            attempts.push(refusal);
            try {
              await outboundState(this.store.filename, true, db => {
                db.query("UPDATE sends SET attempts=?, state='failed', error_code=? WHERE caller_key=? AND client_request_id=? AND state='pending'")
                  .run(JSON.stringify(attempts), error.code, caller, key);
                db.query("UPDATE chats SET last_delivery=? WHERE chat_id=COALESCE((SELECT chat_id FROM sends WHERE caller_key=? AND client_request_id=?), ?)")
                  .run(JSON.stringify({ at: this.now().toISOString(), state: "refused", ...(selected ? { bot: publicBot(selected) } : {}), refusals: publicRefusals(attempts) }), caller, key, chat.chatId);
              });
            } catch {
              throw new TelegramBotError("send_uncertain", "the delivery outcome could not be recorded; keep the same send key to avoid a duplicate");
            }
            throw new TelegramBotError(error.code, error.message, { ...error.extra, refusals: publicRefusals(attempts) });
          }
          const previous = attempts.find(attempt => attempt.botId === route.id);
          if (!previous) {
            const reason = cloneSupportRefusal(route, caller, key, method, params, options?.partIndex ?? 0)
              ?? "became eligible after sender selection";
            await record({ id: route.id, name: route.name, username: null }, new TelegramBotError("clone_files_unsupported",
              `The paired clone "${route.name.slice(0, 128)}" ${reason}.`), "check");
          }
          first = previous ?? attempts.at(-1);
        }
      }
      await delivery("refused");
      await outboundState(this.store.filename, true, db => {
        db.query("UPDATE sends SET state='failed', error_code=? WHERE caller_key=? AND client_request_id=? AND state='pending'").run(first?.code ?? "bot_not_in_chat", caller, key);
      });
      throw new TelegramBotError(first?.code ?? "bot_not_in_chat", first?.reason ?? "no connected bot can post here", { refusals: publicRefusals(attempts) });
      } catch (error) {
        if (resumeOpen && error instanceof TelegramBotError && error.code !== "send_uncertain") {
          // A local refusal says nothing about the earlier attempt: keep the claim pending.
          throw await resumeUnsettled(`This retry stopped before Celestia could check its key: ${error.message}`);
        }
        if (!pinned && error instanceof TelegramBotError && error.code === "chat_not_allowed") {
          await outboundState(this.store.filename, true, db => {
            db.query("UPDATE sends SET state='failed', error_code=? WHERE caller_key=? AND client_request_id=? AND state='pending'")
              .run(error.code, caller, key);
          });
        }
        if (pinned && (!(error instanceof TelegramBotError) || error.code !== "send_uncertain"))
          throw new TelegramBotError("send_uncertain", "the selected bot's send could not finish; keep the same send key to avoid a duplicate", { refusals: publicRefusals(attempts) });
        throw error;
      }
    } };
    return { transport, fields, delivery, migrate: (chatId: string) => { chat.chatId = chatId; }, get botId() { return selected?.id ?? null; }, get target() { return publicationTarget; } };
  }
}
