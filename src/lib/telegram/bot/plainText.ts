import { inlineLinks, mentionId } from "../inlineLinks";
import { BOT_TEXT_PART_CHARS } from "./contracts";

type LinkEntity = { offset: number; length: number } & (
  { type: "text_link"; url: string } | { type: "text_mention"; user: { id: number } }
);
export interface MessageText { text: string; entities?: LinkEntity[]; parse_mode?: "HTML" }

// Capture the authority of explicit URLs, bare dotted names and IPv6 literals.
// Consume the path and query up to surrounding punctuation, including Unicode quotes.
const LABEL_ADDRESSES = new RegExp(
  /(?<![\p{L}\p{M}\p{N}_%-])/u.source + "(?:"
  + /(?:[a-z][a-z\d+.-]*:)?\/\/([^\s\p{Quotation_Mark}/?#<>(),;`]*)/u.source + "|"
  + /((?:[\w.%+-]+(?::[\w.%+-]*)?@)?(?:\[[\da-f:.]+\]|[\p{L}\p{M}\p{N}_%-]+(?:[.。．｡][\p{L}\p{M}\p{N}_%-]+)+[.。．｡]?)(?::\d+)?)/u.source
  + ")" + /(?:[/?#][^\s\p{Quotation_Mark}<>(),;`]*)?/u.source,
  "giu",
);

function usableWebUrl(target: string): URL | null {
  if (/[\s\p{Cc}\\]/u.test(target)) return null;
  const authority = /^https?:\/\/(?:([^@/?#]*)@)?(\[[\da-f:.]+\]|[^:/?#@[\]]+)(?::\d+)?(?=[/?#]|$)/i.exec(target);
  if (!authority) return null;
  // TDLib checks the authority as written, before browser-style host normalization.
  const [, userInfo, host] = authority;
  if (userInfo !== undefined) return null;
  const ipv6 = host.startsWith("[");
  if (!ipv6 && (!host.includes(".") || host === ".")) return null;
  const allowed = /^(?:[\w.!$&'()*+,;=:~-]|\P{ASCII}|%[\da-fA-F]{2})*$/u;
  if (!ipv6 && !allowed.test(host)) return null;
  const url = URL.parse(target);
  return url?.port === "0" ? null : url;
}

function misleadingLinkLabel(label: string, target: URL): boolean {
  const hostname = target.hostname.replace(/\.$/, "");
  for (const [, explicit, bare] of label.matchAll(LABEL_ADDRESSES)) {
    const authority = explicit ?? bare;
    if (authority.includes("@")) return true;
    const address = URL.parse(`https://${authority}`);
    if (address ? address.hostname.replace(/\.$/, "") !== hostname : explicit !== undefined) return true;
  }
  return false;
}

export function plainTelegramText(source: string): MessageText {
  let text = "", cursor = 0;
  const entities: LinkEntity[] = [];
  for (const { start, labelEnd, end, target } of inlineLinks(source)) {
    const label = source.slice(start + 1, labelEnd);
    if (!label.trim()) continue;
    const span = { offset: text.length + (start - cursor), length: label.length };
    if (/^tg:\/\/user(?:\?|$)/i.test(target)) {
      const id = mentionId(target);
      if (id && span.length <= BOT_TEXT_PART_CHARS) entities.push({ ...span, type: "text_mention", user: { id } });
    } else {
      const url = usableWebUrl(target);
      if (!url || span.length > BOT_TEXT_PART_CHARS || misleadingLinkLabel(label, url)) continue;
      entities.push({ ...span, type: "text_link", url: target });
    }
    text += source.slice(cursor, start) + label;
    cursor = end;
  }
  return { text: text + source.slice(cursor), ...(entities.length ? { entities } : {}) };
}

export function telegramCaption(source: string, html: boolean) {
  if (html) return { caption: source, parse_mode: "HTML" };
  const { text, entities } = plainTelegramText(source);
  return { caption: text, ...(entities ? { caption_entities: entities } : {}) };
}

type Params = Record<string, unknown>;

/** Adapt the already compiled spans, including the captions nested in albums.
 * Unchanged payloads retain identity so a refusal without mentions cannot retry. */
export function adaptTelegramLinks(params: Params, mode: "clone" | "omitMentions", captionLimit = 1024): Params {
  if (typeof params.media === "string" && params.media.includes('"caption_entities"')) {
    const media: Params[] = JSON.parse(params.media);
    const items = media.map(item => adaptTelegramLinks(item, mode, captionLimit));
    return items.some((item, index) => item !== media[index]) ? { ...params, media: JSON.stringify(items) } : params;
  }
  const caption = Array.isArray(params.caption_entities);
  const key = caption ? "caption_entities" : "entities";
  const entities = params[key] as LinkEntity[] | undefined;
  if (!entities?.length) return params;
  const body = { ...params };
  delete body[key];
  if (mode === "omitMentions") {
    const remaining = entities.filter(entity => entity.type !== "text_mention");
    if (remaining.length === entities.length) return params;
    if (remaining.length) body[key] = remaining;
    return body;
  }
  const field = caption ? "caption" : "text";
  const text = body[field] as string;
  if (caption && text.length > captionLimit) return body;
  let html = "", cursor = 0;
  for (const entity of entities) {
    const href = entity.type === "text_link" ? entity.url : `tg://user?id=${entity.user.id}`;
    const end = entity.offset + entity.length;
    html += Bun.escapeHTML(text.slice(cursor, entity.offset))
      + `<a href="${Bun.escapeHTML(href)}">${Bun.escapeHTML(text.slice(entity.offset, end))}</a>`;
    cursor = end;
  }
  html += Bun.escapeHTML(text.slice(cursor));
  // Relay bounds HTML source before Telegram parses it.
  if ([...html].length <= (caption ? 4096 : 16384)) return { ...body, [field]: html, parse_mode: "HTML" };
  return body;
}
