import { ExternalRelayError } from "./errors";

export type InputMedia = { ref: string; kind: "photo" | "document" | "video"; availability: "ready" | "too_large" | "unsupported_type" | "missing" | "protected";
  mime_type?: string; filename?: string; byte_size?: number; expires_at?: string };
export type MediaRequest = { request_id: string; lease_id: string; delivery?: "guest"; features?: string[]; input: {
  respond_to: string | null; conversation: { id: string; reply_to: string | null; sent_at?: string; media?: InputMedia[] }[];
  documents: { text: string; message_id?: string; media_ref?: string; extraction?: "complete" | "truncated" | "unavailable" }[] } };
const MiB = 1024 * 1024;
/** Media refs on one conversation message (the service's per-message limit),
 * and the native image inputs one restricted run receives. Without history
 * documents it also bounds the whole request, as it always has. */
export const MAX_INPUT_MEDIA_REFS = 10;
/** Unique refs in one request once history documents are negotiated. History
 * documents arrive on several messages, each up to MAX_INPUT_MEDIA_REFS, so a
 * request-wide count of 10 would refuse a legitimate claim. 40 is four full
 * messages (trigger, its parent and two history messages at the per-message
 * limit). It bounds the sequential download loop and the `<inbound_media>`
 * listing independently of the 200-message window; bytes stay bounded by
 * inputMediaBudget. */
export const MAX_REQUEST_MEDIA_REFS = 40;
/** Refused documents one conversation remembers, like its 200 seen messages.
 * One request names at most MAX_REQUEST_MEDIA_REFS of them. */
export const MAX_WITHHELD_DOCUMENTS = 200;
export const MAX_IMAGE_PREVIEW_BYTES = MiB;
export const MAX_INPUT_MEDIA_FILE_BYTES = 20 * MiB;
export const MAX_INPUT_MEDIA_TOTAL_BYTES = 200 * MiB;
/** Shared by claim negotiation and the final claimed-request validator. */
export const RELAY_HISTORY_MEDIA = "relay_history_media";
export const RELAY_MEDIA_ANY_DOCUMENT = "relay_media_any_document";
/** History documents: with history media, a document on a non-anchor message
 * keeps its descriptor and `documents[]` extraction instead of being dropped.
 * A separate feature, because an older install refuses a claim whose
 * `documents[]` names a history message. */
export const RELAY_HISTORY_DOCUMENTS = "relay_history_documents";
/** Video originals (kind "video", or a document with a video/* type) are
 * admitted, downloaded and listed with a local path, like photos. */
export const RELAY_MEDIA_VIDEO = "relay_media_video";
/** Large media: with video input negotiated, a video original may be up to the
 * paired service's large-media ceiling. The lease-bound route then answers with
 * the large-media transfer contract of the owner media fetch (TDLib above the
 * Bot API's 20 MB, `202 preparing` while the file is prepared). */
export const RELAY_MEDIA_LARGE = "relay_media_large";
/** One ceiling for every large-media transfer: the owner media fetch and relay request media. */
export const MAX_LARGE_MEDIA_FILE_BYTES = 2 * 1024 * MiB;
export const inputMediaExtensions: Record<string, string> = { "image/jpeg": ".jpg", "image/png": ".png", "application/pdf": ".pdf", "text/plain": ".txt", "text/markdown": ".md", "text/csv": ".csv", "application/json": ".json" };
export const isInboundImage = (mime: string | undefined) => mime === "image/jpeg" || mime === "image/png";
const baseMime = (mime: string | undefined) => mime?.split(";")[0]?.trim().toLowerCase();
export const isInboundVideo = (mime: string | undefined) => /^video\/[a-z0-9][a-z0-9.+-]{0,63}$/.test(baseMime(mime) ?? "");
export const videoExtensions: Record<string, string> = { "video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm", "video/x-matroska": ".mkv", "video/mpeg": ".mpeg", "video/3gpp": ".3gp" };
const fail = (code: string, status: number): never => { throw new ExternalRelayError(code, status); };
const validId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id);
export const hasInboundMedia = (request: Pick<MediaRequest, "features">) => request.features?.includes("relay_media_in") === true;
export const hasHistoryMedia = (request: Pick<MediaRequest, "features" | "delivery">) =>
  hasInboundMedia(request) && (request.delivery === "guest" || request.features?.includes(RELAY_HISTORY_MEDIA) === true);
export const hasHistoryDocuments = (request: Pick<MediaRequest, "features" | "delivery">) =>
  hasHistoryMedia(request) && request.features?.includes(RELAY_HISTORY_DOCUMENTS) === true;
export const hasVideoMedia = (request: Pick<MediaRequest, "features">) => hasInboundMedia(request) && request.features?.includes(RELAY_MEDIA_VIDEO) === true;
export const hasLargeMedia = (request: Pick<MediaRequest, "features">) => hasVideoMedia(request) && request.features?.includes(RELAY_MEDIA_LARGE) === true;
export const isVideoMedia = (media: Pick<InputMedia, "kind" | "mime_type">) => media.kind === "video" || media.kind === "document" && isInboundVideo(media.mime_type);
/** Per-file ceiling: large media lifts it for video originals only. Every other
 * item, and every video without large media, keeps the Bot API's 20 MiB. */
export const maxInputMediaFileBytes = (media: Pick<InputMedia, "kind" | "mime_type">, features?: string[]) =>
  hasLargeMedia({ features }) && isVideoMedia(media) ? MAX_LARGE_MEDIA_FILE_BYTES : MAX_INPUT_MEDIA_FILE_BYTES;
/** Request budget: large media adds one large-media ceiling to the ordinary 200 MiB. */
export function inputMediaBudget(features?: string[]) {
  const large = hasLargeMedia({ features });
  let remaining = MAX_INPUT_MEDIA_TOTAL_BYTES + (large ? MAX_LARGE_MEDIA_FILE_BYTES : 0);
  let ordinary = MAX_INPUT_MEDIA_TOTAL_BYTES;
  const available = (media: InputMedia) => large && isVideoMedia(media) ? remaining : Math.min(ordinary, remaining);
  return {
    available,
    charge(media: InputMedia, bytes = media.byte_size ?? 0) {
      if (bytes > available(media)) fail("too_large", 413);
      remaining -= bytes;
      if (!large || !isVideoMedia(media)) ordinary -= bytes;
    },
  };
}
/** History admits photos, videos once video input is negotiated, and
 * documents once history documents are negotiated. */
export const historyMediaKind = (kind: string, features?: string[]) => kind === "photo" || kind === "video" && features?.includes(RELAY_MEDIA_VIDEO) === true
  || kind === "document" && features?.includes(RELAY_HISTORY_DOCUMENTS) === true;
/** Descriptor checks shared by history normalization and final admission. */
export function validateInputMediaDescriptor(media: InputMedia, features?: string[]): void {
  if (!validId(media.ref) || !["photo", "document", ...(features?.includes(RELAY_MEDIA_VIDEO) ? ["video"] : [])].includes(media.kind)
    || !["ready", "too_large", "unsupported_type", "missing", "protected"].includes(media.availability)
    || media.filename !== undefined && (!media.filename || Array.from(media.filename).length > 128 || /[\\/\p{Cc}]/u.test(media.filename) || [".", ".."].includes(media.filename))) fail("malformed", 400);
  if (media.byte_size !== undefined && (!Number.isSafeInteger(media.byte_size) || media.byte_size < 1)) fail("malformed", 400);
  if (media.availability === "ready") {
    if (!media.byte_size || !media.mime_type || !media.expires_at || !Number.isFinite(Date.parse(media.expires_at))) return fail("malformed", 400);
  }
  if ((media.byte_size ?? 0) > maxInputMediaFileBytes(media, features)) fail("too_large", 413);
  if (media.availability === "ready") {
    if (media.kind === "photo" ? !isInboundImage(media.mime_type)
      : media.kind === "video" ? !isInboundVideo(media.mime_type)
      : !Object.hasOwn(inputMediaExtensions, media.mime_type!) && !features?.includes(RELAY_MEDIA_ANY_DOCUMENT)
        && !(features?.includes(RELAY_MEDIA_VIDEO) && isInboundVideo(media.mime_type))) fail("unsupported_media_type", 415);
  }
}
/** Claims retain refused items as context while strict download/tool admission
 * keeps its existing policy. Structural errors always reject the claim. */
export function normalizeInputMediaDescriptor(media: InputMedia, features?: string[]): InputMedia {
  try { validateInputMediaDescriptor(media, features); }
  catch (error) {
    if (!(error instanceof ExternalRelayError)) throw error;
    if (error.code === "too_large") {
      const refused = { ...media, availability: "too_large" as const };
      delete refused.byte_size;
      return refused;
    }
    if (error.code === "unsupported_media_type") return { ...media, availability: "unsupported_type" };
    throw error;
  }
  // Arbitrary documents can be retained as opaque files, but this intake has
  // no GIF decoder that supplies visual input to either engine. A negotiated
  // video arrives as an original file the agent reads from its local path.
  const mime = baseMime(media.mime_type);
  if (media.availability === "ready" && (mime === "image/gif" || mime?.startsWith("video/") && !features?.includes(RELAY_MEDIA_VIDEO)))
    return { ...media, availability: "unsupported_type" };
  return media;
}
/** A document's extracted text is admitted like its original: only while the
 * descriptor is ready. Applied to every parsed claim, so it holds for messages
 * a continued conversation has already seen and for a claim replayed from the
 * run ledger. Runs after validation, which still refuses a malformed extraction. */
export function withoutRefusedDocumentText<T extends MediaRequest>(request: T): T {
  if (!hasInboundMedia(request)) return request;
  const refused = new Set(request.input.conversation.flatMap(message => message.media ?? [])
    .filter(media => media.availability !== "ready").map(media => media.ref));
  const documents = request.input.documents.filter(document => !document.media_ref || !refused.has(document.media_ref));
  return documents.length === request.input.documents.length ? request : { ...request, input: { ...request.input, documents } };
}
/** Validate the final claimed projection, never an earlier history/tool map. */
export function validateMediaInput(request: MediaRequest): InputMedia[] {
  if (!hasInboundMedia(request)) return [];
  if (!request.features?.includes("requester_context")) fail("malformed", 400);
  const trigger = request.input.conversation.find(message => message.id === request.input.respond_to);
  const allowed = new Set([trigger?.id, trigger?.reply_to].filter((id): id is string => !!id));
  const refs = new Map<string, InputMedia>(); let count = 0;
  const budget = inputMediaBudget(request.features);
  // History documents: at most MAX_INPUT_MEDIA_REFS per message and
  // MAX_REQUEST_MEDIA_REFS unique refs per request. Otherwise the request keeps
  // its single MAX_INPUT_MEDIA_REFS count over every listed item.
  const historyDocuments = hasHistoryDocuments(request);
  for (const message of request.input.conversation) for (const [index, media] of (message.media ?? []).entries()) {
    if (historyDocuments ? index >= MAX_INPUT_MEDIA_REFS : ++count > MAX_INPUT_MEDIA_REFS) fail("too_large", 413);
    if (!allowed.has(message.id) && !(hasHistoryMedia(request) && historyMediaKind(media.kind, request.features))) fail("malformed", 400);
    validateInputMediaDescriptor(media, request.features);
    const previous = refs.get(media.ref);
    if (previous && JSON.stringify(previous) !== JSON.stringify(media)) fail("malformed", 400);
    if (!previous) {
      refs.set(media.ref, media); budget.charge(media);
      if (historyDocuments && refs.size > MAX_REQUEST_MEDIA_REFS) fail("too_large", 413);
    }
  }
  let extracted = 0;
  // With history documents an extraction may name any message in the claim;
  // that message must still carry the named ref as a document.
  for (const doc of request.input.documents) {
    if (!doc.message_id || !allowed.has(doc.message_id) && !historyDocuments || !doc.media_ref || !refs.has(doc.media_ref)
      || !request.input.conversation.some(message => message.id === doc.message_id && message.media?.some(media => media.ref === doc.media_ref && media.kind === "document"))
      || !["complete", "truncated", "unavailable"].includes(doc.extraction ?? "") || Array.from(doc.text).length > 16000
      || doc.extraction === "unavailable" && doc.text !== "") fail("malformed", 400);
    const media = refs.get(doc.media_ref!)!;
    if (request.features?.includes(RELAY_MEDIA_ANY_DOCUMENT) && media.mime_type
      && !Object.hasOwn(inputMediaExtensions, media.mime_type!) && !media.mime_type.startsWith("text/")
      && doc.extraction !== "unavailable") fail("malformed", 400);
    extracted += Array.from(doc.text).length;
  }
  if (extracted > 32000) fail("too_large", 413);
  const ordered: InputMedia[] = [], seen = new Set<string>();
  for (const message of [trigger, request.input.conversation.find(message => message.id === trigger?.reply_to),
    ...(hasHistoryMedia(request) ? [...request.input.conversation].sort((a, b) =>
      (Date.parse(b.sent_at ?? "") || 0) - (Date.parse(a.sent_at ?? "") || 0)) : [])])
    for (const media of message?.media ?? []) if (!seen.has(media.ref)) { seen.add(media.ref); ordered.push(refs.get(media.ref)!); }
  return ordered;
}

/** Seed adaptation grants ready inbound images and successfully downloaded read images in this request.
 * The service still enforces roles and resolves private source identities. */
export function admittedSeedMedia(request: MediaRequest, args: Record<string, unknown>, returnedImageRefs?: ReadonlySet<string>, now = Date.now()): boolean {
  if (!Object.hasOwn(args, "seed_media_refs")) return true;
  const refs = args.seed_media_refs;
  if (!hasInboundMedia(request) || !request.features?.includes("requester_context") || !Array.isArray(refs) || refs.length < 1 || refs.length > 10 || new Set(refs).size !== refs.length) return false;
  const media = validateMediaInput(request);
  return refs.every(ref => typeof ref === "string" && validId(ref) && (returnedImageRefs ? returnedImageRefs.has(ref) : media.some(item => item.ref === ref && item.availability === "ready" && isInboundImage(item.mime_type) && Date.parse(item.expires_at ?? "") > now)));
}
