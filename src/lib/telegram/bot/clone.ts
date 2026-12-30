import { cloneChoice, cloneSenderIdentity, cloneDirectory, isCloneOwnerChat, type CloneRoute, type CloneRouteOptions, type DiscoveredCloneChat } from "@/lib/externalRelay/cloneDirectory";
import { cloneClientKey, clonePayloadSupported, sendAsClone, type CloneMethodInput, type CloneSendInput, type CloneSendOptions, type CloneSendResult } from "@/lib/externalRelay/cloneSend";
import type { ClonePublicationKind } from "@/lib/externalRelay/clonePublication";
import type { TelegramChatBot } from "./contracts";
import { TelegramBotError } from "./errors";
import { adaptTelegramLinks } from "./plainText";
import type { BotTransport, CloneOutcomeReason } from "./transport";
import { cloneHasFileMethod, cloneMethodAdmission, cloneMethodPayload, cloneMultipartFits } from "@/lib/externalRelay/cloneMethods";

export interface ClonePostingPort {
  discoverChats?(): Promise<DiscoveredCloneChat[]>;
  route(chatId: string, options?: CloneRouteOptions): Promise<CloneRoute | null>;
  groupRoutes?(chatId: string): CloneRoute[];
  peek(chatId: string): CloneRoute | null;
  privateRefusal?(): string | null;
  hasPairing?(): boolean;
  refreshAuthority?(): Promise<void>;
  supportsPublicationKind?(route: CloneRoute): boolean;
  valid(route: CloneRoute, chatId: string): boolean;
  invalidate(route: CloneRoute, kind: "stale" | "unsupported"): void;
  send(route: CloneRoute, input: CloneSendInput, options: CloneSendOptions): Promise<CloneSendResult>;
}
export const productionClonePosting: ClonePostingPort = {
  groupRoutes: chat => cloneDirectory().groupRoutes(chat),
  discoverChats: () => cloneDirectory().discoverChats(),
  route: (chat, options) => cloneDirectory().route(chat, options), peek: chat => cloneDirectory().peek(chat),
  privateRefusal: () => cloneDirectory().privateRefusal(),
  hasPairing: () => cloneDirectory().hasPairing(),
  refreshAuthority: () => cloneDirectory().refreshAuthoritySnapshot(),
  supportsPublicationKind: route => cloneDirectory().supportsPublicationKind(route),
  valid: (route, chat) => cloneDirectory().valid(route, chat), invalidate: (route, kind) => cloneDirectory().invalidate(route, kind),
  send: (route, input, options) => sendAsClone(route.relay, route.targetId, input, options),
};
export function cloneChatView(route: CloneRoute, assignment?: string | null): TelegramChatBot {
  const choice = route.privateChat ? undefined : cloneChoice(cloneSenderIdentity(route));
  const clone = { relay: route.relay.name, choice };
  const assigned = !!choice && choice === assignment;
  if (route.methodsFeature) {
    const rights = route.send?.rights;
    const member = rights ? !["left", "kicked"].includes(rights.status) : true;
    return { name: route.name, username: null, clone, assigned, member, status: rights?.status ?? null,
      canPost: !member ? false : route.send?.limits.methods.includes("sendMessage") ? rights?.can_send_messages ?? true : null,
      canSendPhotos: rights?.can_send_photos ?? (route.privateChat && route.send ? route.send.limits.methods.includes("sendPhoto") : null),
      canSendDocuments: rights?.can_send_documents ?? (route.privateChat && route.send ? route.send.limits.methods.includes("sendDocument") : null), canManageTopics: false,
      reason: member === false ? "bot_not_in_chat" : rights?.can_send_messages === false ? "not_enough_rights" : null,
      checkedAt: rights?.read_at ?? null };
  }
  return { name: route.name, username: null, clone, assigned, member: true, status: null, canPost: true,
    canSendPhotos: false, canSendDocuments: false, canManageTopics: false, reason: null, checkedAt: null };
}
export function cloneInput(route: CloneRoute, caller: string, key: string, params: Record<string, unknown>, part: number,
  publicationKind?: ClonePublicationKind): CloneSendInput {
  const reply = (params.reply_parameters as { message_id?: number } | undefined)?.message_id;
  return { client_key: cloneClientKey(route.relay.id, caller, key, part), chat_id: Number(params.chat_id), text: String(params.text ?? ""),
    parse_mode: params.parse_mode === "HTML" ? "HTML" : null, silent: params.disable_notification === true,
    ...(reply ? { reply_to_message_id: reply } : {}), ...(params.message_thread_id ? { message_thread_id: Number(params.message_thread_id) } : {}),
    ...(publicationKind ? { publication_kind: publicationKind } : {}) };
}
export { clonePayloadSupported };
export function cloneSupportRefusal(route: CloneRoute, caller: string, key: string, method: string, params: Record<string, unknown>, part: number): string | null {
  params = adaptTelegramLinks(params, "clone", route.send?.limits.max_caption_utf16);
  const input = cloneInput(route, caller, key, params, part);
  if (method === "sendMessage" && !route.send && route.verifiedNoFileMethods && clonePayloadSupported(input)) return null;
  if (!route.methodsFeature && method === "sendMessage" && clonePayloadSupported(input)) return null;
  if (method === "sendVideo" && (!route.methodsFeature || !route.send?.limits.methods.includes(method))) {
    return "does not advertise sendVideo for MP4 uploads";
  }
  if (!route.methodsFeature || !route.send) return route.verifiedNoFileMethods
    ? "covers this chat but cannot send files yet" : "has no verified current relay file capabilities";
  const admission = cloneMethodAdmission(method, params, input, route.send.limits, route.send.rights, route.privateChat);
  if (!("reason" in admission)) return null;
  return cloneHasFileMethod(route.send.limits) ? admission.reason : "covers this chat but cannot send files yet";
}
/** Whether a clone refusal may hand the send to a Bot API sender. A private
    chat falls back only on Relay's destination refusal, or, for an MP4 sent as
    sendVideo, on Relay's 400 whose key state proves the key unused. An MP4 or
    a document also falls back on a refusal answered before the key could
    reach Relay (a front-end 413, or any 4xx given before the body ended). */
function cloneRefusalFallback(route: CloneRoute, method: string, result: CloneSendResult): boolean {
  if (result.kind !== "refused") return false;
  if (!route.privateChat) return result.fallback;
  return result.destinationRefused === true
    || (method === "sendVideo" && result.fallback && result.code === "bad_request" && result.unusedKeyStatus === 400)
    || ((method === "sendVideo" || method === "sendDocument") && result.fallback && result.keyUnreached === true);
}
/** The trusted classification of a clone result without a receipt. */
function cloneClassified(route: CloneRoute, method: string, result: Exclude<CloneSendResult, { kind: "sent" }>) {
  if (result.kind === "uncertain") {
    const reason: CloneOutcomeReason | undefined = result.cause === "send_in_progress" ? "key_pending"
      : result.cause === "send_uncertain" ? "key_uncertain" : result.cause === "idempotency_conflict" ? "key_taken" : undefined;
    return { code: "send_uncertain" as const, fallback: false, ...(reason ? { reason } : {}) };
  }
  return { code: result.code, fallback: cloneRefusalFallback(route, method, result),
    ...(result.frontEndRefused ? { reason: "front_end_too_large" as const } : {}) };
}
export function cloneTransport(port: ClonePostingPort, route: CloneRoute, caller: string, key: string, authorize: () => Promise<void>,
  persistKey?: (input: CloneMethodInput, part: number, publicationFallback?: boolean) => Promise<void>, beforeDispatch?: () => Promise<void>, publicationKind?: ClonePublicationKind,
  legacyReview?: { marked: boolean }, publicationFallbacks: Record<number, string> = {}, publicationPlan: Record<number, boolean> = {}): BotTransport {
  let publicationRefused = false;
  const onPublicationRefused = () => { publicationRefused = true; };
  const currentPublication = (part: number) => publicationKind && isCloneOwnerChat(route) && !publicationRefused
    && (Object.hasOwn(publicationPlan, part) ? publicationPlan[part] : legacyReview ? legacyReview.marked : port.supportsPublicationKind?.(route))
    ? publicationKind : undefined;
  return { call: async <T,>(method: string, params: Record<string, unknown>, options?: Parameters<BotTransport["call"]>[2]) => {
    if (String(params.chat_id) !== route.chatId) throw new TelegramBotError("chat_not_allowed", "the clone destination changed");
    if (!route.methodsFeature && method !== "sendMessage") throw new TelegramBotError("bad_request", "this clone sends text only");
    const original = params;
    params = adaptTelegramLinks(params, "clone", route.send?.limits.max_caption_utf16);
    // Sample once for each new request; sendAsClone reuses its wire body on retries.
    const partIndex = options?.partIndex ?? 0;
    // Review text uses the same legacy envelope even after capability recovery.
    // The selector still checks current coverage, rights and method admission.
    const capabilities = !legacyReview && route.methodsFeature ? route.send : null;
    const prepare = (kind?: ClonePublicationKind) => {
      const common = cloneInput(route, caller, key, params, partIndex, kind);
      if (publicationFallbacks[partIndex] && !kind) common.client_key = publicationFallbacks[partIndex]!;
      const payload = capabilities ? cloneMethodPayload(method, params, common, capabilities.limits, capabilities.rights, route.privateChat) : null;
      return { common, payload, fits: capabilities ? !!payload && cloneMultipartFits(payload, capabilities.limits) : !kind || clonePayloadSupported(common) };
    };
    const savedFallbackKey = publicationFallbacks[partIndex];
    const kind = method === "sendMediaGroup" || savedFallbackKey ? undefined : currentPublication(partIndex);
    let prepared = prepare(kind);
    // A plan made before support appeared, or one indivisible attachment, may
    // fit only in its legacy envelope. This check runs before any dispatch.
    if (kind && !prepared.fits) prepared = prepare();
    const { common, payload, fits } = prepared;
    if (route.methodsFeature && !legacyReview) {
      if (!payload) throw new TelegramBotError("bad_request", "clone method, limits or rights changed");
      if (!fits) return {
        ok: false, kind: "http", status: null, description: "The multipart upload exceeds the clone relay's request size limit.",
        migrateToChatId: null, retryAfterSeconds: null,
        classified: { code: "document_too_large", fallback: false } };
      for (const file of payload.files) {
        const maxPixels = route.send!.limits.files[file.kind]?.max_pixels;
        if (maxPixels) {
          const sharp = (await import("sharp")).default;
          let pixels = Infinity;
          try { const metadata = await sharp(Buffer.from(await file.blob.arrayBuffer())).metadata(); pixels = (metadata.width ?? Infinity) * (metadata.height ?? Infinity); } catch { /* Refuse unreadable dimensions. */ }
          if (pixels > maxPixels) return { ok: false, kind: "http", status: null,
            description: `The ${file.kind} attachment exceeds the clone relay's pixel limit or its dimensions could not be read.`, migrateToChatId: null, retryAfterSeconds: null,
            classified: { code: "photo_invalid", fallback: false } };
        }
      }
    }
    const input = payload?.input ?? common;
    const send = async (common: CloneSendInput, options: CloneSendOptions, originalFields: Record<string, unknown>) => {
      const first = await port.send(route, common, { ...options, ...(common.publication_kind ? {
        onPublicationRefused: async fallback => {
          await persistKey?.(fallback, options.partIndex ?? 0, true);
          onPublicationRefused();
        },
      } : {}) });
      if (first.kind !== "refused" || !first.fallback || !["format_invalid", "bad_request"].includes(first.code)) return first;
      const reduced = adaptTelegramLinks(originalFields, "omitMentions");
      if (reduced === originalFields) return first;
      // The relay reports an unused key on a format/bad-request fallback. The
      // changed body needs its own durable key, including for one album item.
      const fields = adaptTelegramLinks(reduced, "clone", route.send?.limits.max_caption_utf16);
      const fallbackPart = -1 - (options.partIndex ?? 0);
      const client_key = cloneClientKey(route.relay.id, caller, key, fallbackPart);
      const parse_mode = fields.parse_mode === "HTML" ? "HTML" : null;
      const body = typeof fields.caption === "string" ? { caption: fields.caption } : { text: String(fields.text) };
      const fallback: CloneSendInput = { ...common, text: typeof fields.text === "string" ? fields.text : common.text, parse_mode, client_key };
      const payload = options.payload && { ...options.payload, input: { ...options.payload.input, ...body, parse_mode: fallback.parse_mode, client_key } };
      await persistKey?.(fallback, fallbackPart);
      return port.send(route, fallback, { ...options, payload });
    };
    if (method === "sendMediaGroup" && payload && route.send) {
      // A grouped Telegram receipt has ids but only one opaque Relay key. Send
      // each item with its own stable key so every returned id can be correlated.
      if (!route.send.limits.methods.includes("sendPhoto")) return { ok: false as const, kind: "http" as const,
        status: null, description: "The clone does not advertise individually referenceable photo sends.",
        migrateToChatId: null, retryAfterSeconds: null, classified: { code: "clone_files_unsupported" as const, fallback: false } };
      const media = input.media as Array<{ type: string; media: string; caption?: string; parse_mode?: "HTML" | null }>;
      const originals = original !== params ? JSON.parse(String(original.media)) as Record<string, unknown>[] : media;
      const messages: Array<{ message_id: number; date: number; chat: { id: number }; message_thread_id?: number }> = [];
      for (const [index, item] of media.entries()) {
        const name = item.media.slice("attach://".length);
        const file = payload.files.find(candidate => candidate.name === name);
        if (!file) return { ok: false as const, kind: "http" as const, status: null,
          description: "The clone media attachment changed before dispatch.", migrateToChatId: null, retryAfterSeconds: null,
          classified: { code: "bad_request" as const, fallback: false } };
        const sendMethod = ({ photo: "sendPhoto", video: "sendVideo", document: "sendDocument", audio: "sendAudio" } as Record<string, string>)[item.type]!;
        const part = (options?.partIndex ?? 0) * 10 + index;
        const itemKey = cloneClientKey(route.relay.id, caller, key, part);
        const fallbackKey = publicationFallbacks[part];
        const kind = fallbackKey ? undefined : currentPublication(part);
        const itemCommon = { ...common, client_key: fallbackKey ?? itemKey,
          ...(!fallbackKey && kind ? { publication_kind: kind } : {}) };
        const itemParams = { chat_id: params.chat_id, [item.type]: file.blob,
          ...(item.caption === undefined ? {} : { caption: item.caption }), ...(item.parse_mode === undefined ? {} : { parse_mode: item.parse_mode }),
          ...(params.reply_parameters === undefined ? {} : { reply_parameters: params.reply_parameters }),
          ...(params.message_thread_id === undefined ? {} : { message_thread_id: params.message_thread_id }),
          ...(params.disable_notification === undefined ? {} : { disable_notification: params.disable_notification }) };
        const itemPayload = cloneMethodPayload(sendMethod, itemParams, itemCommon, route.send.limits, route.send.rights, route.privateChat);
        if (!itemPayload) return { ok: false as const, kind: "http" as const, status: null,
          description: "The clone no longer supports this media item.", migrateToChatId: null, retryAfterSeconds: null,
          classified: { code: "clone_files_unsupported" as const, fallback: false } };
        await persistKey?.(itemCommon, part);
        const receipt = await send(itemCommon, { signal: options?.signal, partIndex: part, payload: itemPayload,
          beforeSend: async () => {
            await authorize();
            await port.refreshAuthority?.();
            await authorize();
            if (!port.valid(route, String(params.chat_id))) throw new TelegramBotError("chat_not_allowed", "clone coverage changed");
            await beforeDispatch?.();
          } }, originals[index]!);
        if (receipt.kind !== "sent") {
          if (messages.length) return { ok: false as const, kind: "network_failed" as const, status: null,
            description: null, migrateToChatId: null, retryAfterSeconds: receipt.kind === "refused" ? receipt.retryAfterSeconds ?? null : null,
            classified: { code: "send_uncertain" as const, fallback: false }, confirmedMessages: messages };
          if (receipt.kind === "refused" && receipt.invalidate) port.invalidate(route, receipt.invalidate);
          return { ok: false as const, kind: receipt.kind === "uncertain" ? "network_failed" as const : "http" as const,
            status: null, description: null, migrateToChatId: null, retryAfterSeconds: receipt.kind === "refused" ? receipt.retryAfterSeconds ?? null : null,
            classified: cloneClassified(route, method, receipt) };
        }
        messages.push({ message_id: receipt.messageId, date: receipt.sentAt, chat: { id: input.chat_id },
          ...(input.message_thread_id ? { message_thread_id: input.message_thread_id } : {}) });
      }
      return { ok: true as const, result: messages as T };
    }
    await persistKey?.(common, partIndex);
    const result = await send(common, { signal: options?.signal, partIndex,
      ...(common.publication_kind ? { onPublicationRefused } : {}),
      ...(payload ? { payload } : {}),
      beforeSend: async () => {
        await authorize();
        await port.refreshAuthority?.();
        await authorize();
        if (!port.valid(route, String(params.chat_id))) throw new TelegramBotError("chat_not_allowed", "clone coverage changed");
        await beforeDispatch?.();
      } }, original);
    if (result.kind === "sent") {
      const messages = (result.messageIds ?? [result.messageId]).map(message_id => ({ message_id, date: result.sentAt,
        chat: { id: input.chat_id }, ...(input.message_thread_id ? { message_thread_id: input.message_thread_id } : {}) }));
      return { ok: true as const, result: (method === "sendMediaGroup" ? messages : messages[0]) as T };
    }
    if (result.kind === "refused" && result.invalidate) port.invalidate(route, result.invalidate);
    return { ok: false as const, kind: result.kind === "uncertain" ? "network_failed" as const : "http" as const,
      status: null, description: null, migrateToChatId: null,
      retryAfterSeconds: result.kind === "refused" ? result.retryAfterSeconds ?? null : null,
      classified: cloneClassified(route, method, result) };
  } };
}
