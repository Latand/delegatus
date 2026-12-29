import type { RelayHttpRefusal } from "./httpDiagnostics";
import { answerTooLongNotice, completionRefusal, recordCompletionRefusal, type CompletionRefusal } from "./completionRefusal";
import { ExternalRelayError, isUnknownFeatureRefusal, relayCall } from "./client";
import { richTextRefusal, type AnswerCapabilities } from "./answerV2";
import { relayPlainText } from "./answerText";
import { scrubOwnerOutput } from "./ownerOutput";
import type { PairedRelay } from "./store";
import type { RelayAnswerDelivery } from "./answers";
import type { ExternalRelayCompletion } from "./protocol";

type ReplyCompletion = Extract<ExternalRelayCompletion, { outcome: "answered" }>;

export async function completeRelayRequest(
  relay: PairedRelay,
  requestId: string,
  body: ExternalRelayCompletion,
  until: () => number,
  allowOwnerReply?: () => boolean,
  onUnknownFeature?: () => Promise<unknown>,
  plainMax = 4000,
  onRefusal?: (refusal: CompletionRefusal) => void,
  onHttpRefusal?: (record: RelayHttpRefusal) => void,
  onDowngrade?: (refusal: CompletionRefusal) => void,
  formatContext?: AnswerCapabilities,
  canComplete?: () => boolean,
): Promise<{ body: ExternalRelayCompletion; delivery: RelayAnswerDelivery; refusalCode?: string; tooLong?: true; formatRepaired?: true }> {
  plainMax = Math.min(plainMax, formatContext?.plainMax ?? plainMax);
  let wait = 1000;
  let attempted = false;
  let downgraded = false;
  let attachmentRemoved = false;
  let attachmentFallbackUsed = false;
  let unresolved = false;
  // A repairable reply whose last attempt got no answer. The next attempt
  // replays the same bytes; only a complete structured refusal of that
  // replay, other than already_completed, proves the variant did not settle.
  let replaying = false;
  let tooLong = false;
  let formatAttempt: "original" | "revalidated" | "plain" = "original";
  const result = (delivery: RelayAnswerDelivery) => ({ body, delivery, ...(tooLong ? { tooLong: true as const } : {}),
    ...(formatAttempt !== "original" ? { formatRepaired: true as const } : {}) });
  const markDowngrade = (refusal: CompletionRefusal) => { onDowngrade?.(refusal); };
  const lengthNotice = (refusal: CompletionRefusal) => {
    if (body.outcome !== "answered" || body.answer.service || tooLong) return false;
    const text = answerTooLongNotice(plainMax);
    if (!text) return false;
    body = { ...body, answer: { action: "reply", text, reply_to: body.answer.reply_to } };
    markDowngrade(refusal);
    tooLong = true;
    return true;
  };
  const plainReply = (reply: ReplyCompletion, refusal: CompletionRefusal) => {
    const { action, text, reply_to, format, service } = reply.answer;
    const plain = format === "rich_markdown" || hasActiveMediaReference(text) ? relayPlainText(text,
      allowOwnerReply ? value => scrubOwnerOutput(value, [relay.credential]) : undefined) : text;
    if (!plain.trim()) return false;
    if ([...plain].length > plainMax) return lengthNotice(refusal);
    body = { ...reply, answer: { action, text: plain, reply_to, format: "plain", buttons: [], ...(service ? { service } : {}) } };
    markDowngrade(refusal);
    return true;
  };
  let refusalCode: string | undefined;
  const refused = () => ({ ...result(unresolved || replaying ? "unconfirmed" : "refused"),
    ...(refusalCode ? { refusalCode } : {}) });
  const authorizedBody = () => {
    if ((body.outcome === "answered" || body.outcome === "declined" && body.reason === "handoff")
      && allowOwnerReply && !allowOwnerReply()) body = { lease_id: body.lease_id, outcome: "failed", reason: "cancelled", detail: null };
    return body;
  };
  while (true) {
    if (canComplete && !canComplete()) {
      refusalCode = "lease_lost";
      return refused();
    }
    if (attempted && Date.now() >= until()) return result("unconfirmed");
    attempted = true;
    authorizedBody();
    const choiceKeyboard = body.outcome === "answered" && !!body.answer.choice_buttons;
    const plainKeyboard = body.outcome === "answered" && body.answer.format === undefined
      && (choiceKeyboard || !!body.answer.buttons?.length);
    const repairContext = formatContext?.rich && body.outcome === "answered" && body.answer.action === "reply"
      && (formatAttempt !== "original" || !downgraded && body.answer.format !== undefined) ? formatContext : undefined;
    let responseStatus = 0;
    try {
      await relayCall(relay.api_base, `/requests/${encodeURIComponent(requestId)}/complete`, "POST", body, relay.credential,
        { timeoutMs: 5000, onResponseStatus: status => { responseStatus = status; }, maxBytes: relay.limits.max_response_bytes, onHttpRefusal,
          // Bound DNS and the entire response as well as socket inactivity
          // when a release waits for the busy acknowledgement.
          ...(body.outcome === "declined" && body.reason === "busy" ? { signal: AbortSignal.timeout(5000) } : {}),
          ...(allowOwnerReply || canComplete ? { prepareBody: () => {
            if (canComplete && !canComplete()) throw new ExternalRelayError("lease_lost", 409);
            return authorizedBody();
          } } : {}) });
      return result("accepted");
    } catch (error) {
      const observedRefusal = responseStatus >= 300
        ? recordCompletionRefusal(error instanceof ExternalRelayError ? error : new ExternalRelayError("unreachable"), responseStatus, requestId, onRefusal)
        : undefined;
      if (isUnknownFeatureRefusal(error)) await onUnknownFeature?.();
      if (error instanceof ExternalRelayError) {
        const refusal = observedRefusal ?? completionRefusal(error);
        if (error.status === 409 && error.code === "lease_lost") refusalCode = error.code;
        if (allowOwnerReply && error.status === 409 && error.code === "already_completed") return result("unconfirmed");
        if (unresolved && error.status >= 400 && error.status < 500) return refused();
        if (replaying && error.status >= 400 && error.status < 500 && error.status !== 429) {
          if (error.status === 409 && error.code === "already_completed" || responseStatus !== error.status || !error.payload)
            return result("unconfirmed");
          replaying = false;
        }
        if (repairContext && body.outcome === "answered" && error.status === 400 && error.code === "malformed") {
          // A complete, structured service refusal proves that this variant
          // did not settle. A parser error can also have code "malformed".
          if (responseStatus !== 400 || !error.payload) return result("unconfirmed");
          refusalCode = "malformed";
          if (formatAttempt === "plain" || tooLong || downgraded && !attachmentRemoved) return refused();
          if (formatAttempt === "revalidated") {
            // A body that is already the plain fallback is not sent again.
            if (isPlainFallback(body.answer) || !plainReply(body, refusal)) return refused();
            formatAttempt = "plain";
          } else {
            const { answer } = body;
            if (answer.format === "rich_markdown" ? richTextRefusal(answer.text, repairContext)
              : [...answer.text].length > plainMax || hasActiveMediaReference(answer.text)) {
              if (!plainReply(body, refusal)) return refused();
            } else if (answer.mentions?.length) {
              // The receiver uses the same refusal for mention and schema
              // errors. A locally valid annotation may still be refused there.
              const repaired = { ...answer };
              delete repaired.mentions;
              body = { ...body, answer: repaired };
              markDowngrade(refusal);
            }
            formatAttempt = "revalidated";
          }
          refusalCode = undefined;
          continue;
        }
        if (tooLong && error.status >= 400 && error.status < 500 && error.status !== 429) return refused();
        if (formatAttempt !== "original" && [415, 422].includes(error.status)) return refused();
        if (plainKeyboard && body.outcome === "answered" && (error.status === 413 || error.status === 415
          || error.status === 400 && error.code === "malformed" || error.status === 422 && error.code === "invalid_format")) {
          downgraded = true;
          const { action, text, reply_to, service } = body.answer;
          body = { ...body, answer: { action, text, reply_to, ...(service ? { service } : {}) } };
          markDowngrade(refusal);
          continue;
        }
        const v2 = body.outcome === "answered" && body.answer.format !== undefined;
        if (v2 && body.outcome === "answered" && (error.status === 400 && error.code === "malformed" && body.answer.mentions?.length
          || error.status === 422 && (body.answer.attachments?.some(file => file.kind === "photo") || hasActiveMediaReference(body.answer.text)))) return refused();
        if (v2 && attachmentRemoved && !attachmentFallbackUsed && body.outcome === "answered" && body.answer.text.trim()
          && (error.status === 415 || error.status === 400 && error.code === "malformed" || error.status === 422 && error.code === "invalid_format")) {
          attachmentFallbackUsed = true;
          if ([...body.answer.text].length <= plainMax) {
            const { action, text, reply_to, service } = body.answer;
            body = { ...body, answer: { action, text, reply_to, format: "plain", buttons: [], ...(service ? { service } : {}) } };
          } else if (!lengthNotice(refusal)) return refused();
          markDowngrade(refusal);
          continue;
        }
        if (v2 && error.status === 409 && error.code === "already_completed") return unresolved ? refused() : { body: { lease_id: body.lease_id, outcome: "failed", reason: "invalid_answer", detail: null }, delivery: "refused" };
        if (v2 && !downgraded && (error.status === 422 && ["invalid_format", "attachment_not_ready"].includes(error.code) || error.status === 415 || error.status === 400 && error.code === "malformed")) {
          downgraded = true;
          if (body.outcome === "answered" && body.answer.text.trim() && error.status === 422 && error.code === "attachment_not_ready" && body.answer.attachments?.length) {
            const answer = { ...body.answer }; delete answer.attachments;
            attachmentRemoved = true;
            body = { ...body, answer };
          } else if (body.outcome === "answered" && body.answer.text.trim() && [...body.answer.text].length <= plainMax) {
            const { action, text, reply_to, service } = body.answer;
            body = { ...body, answer: { action, text, reply_to, format: "plain", buttons: [], ...(service ? { service } : {}) } };
          } else if (body.outcome === "answered" && body.answer.text.trim()) {
            if (!lengthNotice(refusal)) return refused();
          } else body = { lease_id: body.lease_id, outcome: "failed", reason: "invalid_answer", detail: null };
          markDowngrade(refusal);
          continue;
        }
        if ((v2 || downgraded) && [415, 422].includes(error.status)) return refused();
        if (error.status === 413 && body.outcome === "answered") {
          const answer = body.answer;
          if ([...answer.text].length <= plainMax && (answer.format !== "plain"
            || answer.buttons?.length || answer.choice_buttons || answer.mentions?.length || answer.attachments?.length)) {
            const { action, text, reply_to, service } = answer;
            body = { ...body, answer: { action, text, reply_to, format: "plain", buttons: [], ...(service ? { service } : {}) } };
            markDowngrade(refusal);
            continue;
          }
          if ([...answer.text].length > plainMax && lengthNotice(refusal)) continue;
          return refused();
        }
        if (error.status === 409 && error.code === "handoff_after_action" && body.outcome === "declined" && body.reason === "handoff") {
          body = { lease_id: body.lease_id, outcome: "failed", reason: "invalid_answer", detail: null };
          markDowngrade(refusal);
          continue;
        }
        if ([400, 401, 404, 409, 413, 426].includes(error.status)) return refused();
      }
      // An uncertain delivery keeps the same variant on retries.
      unresolved ||= !!allowOwnerReply || choiceKeyboard || plainKeyboard;
      replaying ||= !!repairContext && !(error instanceof ExternalRelayError && responseStatus === error.status
        && error.status >= 400 && error.status < 500 && (error.status === 429 || !!error.payload));
      if (Date.now() >= until()) return result("unconfirmed");
      if (body.outcome === "answered" && (body.answer.format !== undefined || tooLong) && error instanceof ExternalRelayError && error.status === 429 && error.retryAfterSeconds !== null) wait = Math.max(1, error.retryAfterSeconds * 1000);
      await new Promise(resolve => setTimeout(resolve, Math.min(wait, Math.max(0, until() - Date.now()))));
      wait = Math.min(wait * 2, 5000);
    }
  }
}

function isPlainFallback(answer: ReplyCompletion["answer"]): boolean {
  return answer.format === "plain" && !answer.buttons?.length && !answer.choice_buttons && !answer.mentions?.length
    && !answer.attachments?.length && !hasActiveMediaReference(answer.text);
}

function hasActiveMediaReference(text: string): boolean {
  const visible: string[] = [];
  let fence: { marker: string; length: number } | null = null;
  for (const line of text.split("\n")) {
    const marker = /^(?: {0,3}>[\t ]?)*(?:[\t ]*(?:[-+*]|\d+[.)])[\t ]+)?[\t ]*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.[0] === fence.marker && marker.length >= fence.length) fence = null;
      continue;
    }
    if (marker) { fence = { marker: marker[0]!, length: marker.length }; continue; }
    visible.push(line);
  }
  const source = visible.join("\n").replace(/(`+)([\s\S]*?)\1/g, "");
  return /(?<!\\)!\[[^\]]*\]\(attachment:[A-Za-z0-9_-]{1,64}\)/.test(source);
}
