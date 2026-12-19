import type { ExternalRelayCompletion, RelayServiceStatus } from "./protocol";

export const OWNER_REQUEST_TIMEOUT_DETAIL = "Delegatus ran out of time before the work finished. Check the relay conversation for progress before retrying.";

export function ownerRequestTimeoutText(plainMax: number, language?: RelayServiceStatus["language"]): string {
  const detail = language === "uk"
    ? "Сплив час виконання запиту. Перед повторною спробою перевірте перебіг роботи в розмові реле."
    : OWNER_REQUEST_TIMEOUT_DETAIL;
  const compact = language === "uk" ? "Час виконання сплив." : "Ran out of time.";
  return (detail.length <= plainMax ? detail : compact).slice(0, plainMax);
}

/** Status authority can carry this fixed plain notice, with no agent payload. */
export function isOwnerRequestTimeoutReply(body: ExternalRelayCompletion, plainMax: number, language?: RelayServiceStatus["language"]): boolean {
  if (body.outcome !== "answered" || !body.answer) return false;
  const answer = body.answer;
  const service = answer.service;
  const empty = (value: unknown) => value === undefined || Array.isArray(value) && value.length === 0;
  const validService = language === undefined ? service === undefined
    : service?.code === "no_answer" && service.language === language && Object.keys(service).length === 2;
  return Object.keys(body).every(key => ["lease_id", "outcome", "answer", "duration_ms"].includes(key))
    && answer.action === "reply" && !!answer.text && answer.text === ownerRequestTimeoutText(plainMax, language)
    && validService
    && (answer.format === undefined || answer.format === "plain")
    && empty(answer.buttons) && empty(answer.attachments) && empty(answer.mentions)
    && Object.keys(answer).every(key => ["action", "text", "reply_to", "format", "buttons", "attachments", "mentions", "service"].includes(key));
}
