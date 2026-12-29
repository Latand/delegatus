import { inlineLinks, mentionId } from "../telegram/inlineLinks";
import { ExternalRelayError } from "./client";
import { checkedMentions, photoReferenceSource } from "./composition";
import net from "node:net";
import { relayMarkdownFormatting, relayPlainText } from "./answerText";
import { checkedAnswer, checkedRound, type ExternalRelayRequest, type ExternalRelayDecision, type RelayUrlButton, type RelayMediaKind, type RelayMention } from "./protocol";

export type AnswerDrop = { part: string; index?: number; reason: string };
export type LocalAttachment = { path: string; kind: RelayMediaKind; caption?: string; filename?: string };
const localFiles = new WeakMap<object, LocalAttachment[]>();
export const answerFiles = (answer: object) => localFiles.get(answer) ?? [];
export function answerCapabilities(request: ExternalRelayRequest, engine: string) {
  const offered = request.delivery !== "guest" && request.features?.includes("relay_rich_messages") === true;
  const guide = request.input.format;
  const rich = offered && !!guide;
  const media = rich && request.features?.includes("relay_media_out") === true && !!request.answer.attachments;
  return { rich, media, mentions: rich && !!guide?.mentions, imageRefs: media && !!guide?.image_refs, generate: media && engine === "codex",
    plainMax: Math.min(request.answer.max_chars, guide?.formats.plain ?? request.answer.max_chars, offered ? 4000 : request.answer.max_chars),
    richMax: Math.min(32000, guide?.formats.rich_markdown ?? 32000, request.answer.max_chars),
    blocks: Math.min(500, guide?.max_blocks ?? 500), depth: Math.min(16, guide?.max_depth ?? 16), columns: Math.min(20, guide?.max_table_columns ?? 20),
    rows: rich && guide?.buttons.allowed ? Math.min(2, guide.buttons.max_rows) : 0,
    perRow: Math.min(3, guide?.buttons.max_per_row ?? 0), totalButtons: Math.min(6, guide?.buttons.max_total ?? 0),
    maxItems: media ? Math.min(4, request.answer.attachments!.max_items) : 0,
    maxBytes: Math.min(67108864, request.answer.attachments?.max_total_bytes ?? 0),
    kinds: media ? request.answer.attachments!.kinds : [],
  };
}
export type AnswerCapabilities = ReturnType<typeof answerCapabilities>;
export function withAnswerParts<T extends { required: readonly string[]; properties: object }>(schema: T, caps: AnswerCapabilities) {
  if (!caps.rich) return schema;
  const parts = { ...(caps.mentions ? { mentions: { type: "array", items: { type: "object", additionalProperties: false,
    required: ["author_key", "offset", "length"], properties: { author_key: { type: "string" }, offset: { type: "integer" }, length: { type: "integer" } } } } } : {}), format: { type: "string", enum: ["plain", "rich_markdown"] },
    buttons: { type: "array", items: { type: "array", items: { type: "object", additionalProperties: false,
      required: ["text", "url"], properties: { text: { type: "string" }, url: { type: "string" } } } } },
    ...(caps.generate ? { attachments: { type: "array", items: { type: "object", additionalProperties: false,
      required: ["path", "kind", "caption"], properties: { path: { type: "string" }, kind: { type: "string", enum: ["photo", "document"] }, caption: { type: "string" } } } } } : {}) };
  return { ...schema, required: [...schema.required, ...Object.keys(parts)], properties: { ...schema.properties, ...parts } };
}
/** Navigation targets are parsed without ever resolving or fetching them. */
export function safeRelayUrl(value: unknown): value is string {
  if (typeof value !== "string" || [...value].length > 2048 || !value.startsWith("https://") || /[\x00-\x20\x7f\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
    if (url.protocol !== "https:" || url.username || url.password || host === "localhost" || host.endsWith(".localhost")) return false;
    if (net.isIP(host) === 4) {
      const [a, b, c] = host.split(".").map(Number);
      if (a === 0 || a === 10 || a === 127 || a! >= 224 || a === 169 && b === 254 || a === 172 && b! >= 16 && b! <= 31 || a === 192 && (b === 168 || b === 0 && [0,2].includes(c!)) || a === 198 && ([18,19].includes(b!) || b === 51 && c === 100) || a === 203 && b === 0 && c === 113 || a === 100 && b! >= 64 && b! <= 127) return false;
    }
    if (net.isIP(host) === 6) {
      // Refuse mapped/compatible addresses too: an IPv4 private address may
      // be written in hexadecimal, which a string prefix check would miss.
      const first = Number.parseInt(host.split(":")[0]!, 16);
      if (!(first >= 0x2000 && first < 0x4000) || host.startsWith("2001:db8:")) return false;
    }
    return true;
  } catch { return false; }
}
export function checkedButtons(value: unknown, caps: AnswerCapabilities, drops: AnswerDrop[] = []): RelayUrlButton[][] {
  if (!Array.isArray(value)) return [];
  const rows: RelayUrlButton[][] = [];
  let count = 0;
  value.forEach((row, ri) => {
    if (!Array.isArray(row)) { drops.push({ part: "button", index: ri, reason: "shape" }); return; }
    const accepted: RelayUrlButton[] = [];
    row.forEach((button, bi) => {
      if (ri >= caps.rows || bi >= caps.perRow || count >= caps.totalButtons || !button || typeof button.text !== "string" || !button.text.trim() || [...button.text].length > 64 || /[\x00-\x1f\x7f]/.test(button.text) || !safeRelayUrl(button.url)) {
        drops.push({ part: "button", index: ri * 3 + bi, reason: "button_invalid" }); return;
      }
      accepted.push({ text: button.text, url: button.url }); count++;
    });
    if (accepted.length) rows.push(accepted);
  });
  return rows;
}
export function checkedCaption(value: string): string {
  let result = "";
  for (const point of value) { if (result.length + point.length > 1024) break; result += point; }
  return result;
}
/** Mask paired backtick runs in linear work, preserving literal unmatched runs. */
function withoutInlineCode(line: string) {
  const runs: { start:number; end:number; length:number }[]=[];
  const next=new Map<number,number>();
  for (let i=0;i<line.length;) {
    if (line[i]==="\\") { i+=2; continue; }
    if (line[i]!=="`") { i++; continue; }
    const start=i; while(line[i]==="`")i++;
    runs.push({start,end:i,length:i-start});
  }
  const matches=new Map<number,number>();
  for(let i=runs.length-1;i>=0;i--) {
    const run=runs[i]!; const after=next.get(run.length);
    if(after!==undefined)matches.set(i,after);
    next.set(run.length,i);
  }
  const chunks:string[]=[];let offset=0;
  for(let i=0;i<runs.length;i++) {
    const end=matches.get(i);if(end===undefined)continue;
    chunks.push(line.slice(offset,runs[i]!.start),"_");offset=runs[end]!.end;i=end;
  }
  chunks.push(line.slice(offset));return chunks.join("");
}
function invalidLinks(text:string) {
  const labels:number[]=[];
  for(let index=0;index<text.length;index++) {
    if(text[index]==="\\") { index++;continue; }
    if(text[index]==="[") { labels.push(index);continue; }
    if(text[index]!=="]"||!labels.length)continue;
    labels.pop();
    if(text[index+1]!=="(")continue;
    const targetStart=index+2;let cursor=targetStart,depth=1;
    while(cursor<text.length&&depth) {
      if(text[cursor]==="\\") { cursor+=2;continue; }
      if(text[cursor]==="(")depth++;
      else if(text[cursor]===")")depth--;
      if(depth)cursor++;
    }
    if(depth)return true;
    if(!safeRelayUrl(text.slice(targetStart,cursor).split(/\s/)[0]))return true;
    index=cursor;
  }
  return false;
}
/** Bounded by the source cap before scanning; code is excluded from syntax
 * checks. Every list item counts, including nested items and quoted blocks. */
export function richTextRefusal(text: string, caps: AnswerCapabilities): string | null {
  if ([...text].length > caps.richMax || Buffer.byteLength(text) > 128000) return "length";
  let blocks = 0, paragraph = false, table = false, fence: string | null = null, previousQuoteDepth=0;
  let source: string;
  try { source = photoReferenceSource(text); } catch { return "inline_media"; }
  if (source !== text && !caps.imageRefs) return "inline_media";
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const tableHeader = (line: string, next: string | undefined) => !!next
    && line.includes("|") && /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(next);
  for (let index=0;index<lines.length;index++) {
    const line=lines[index]!;
    const quotes = (/^\s{0,3}(?:>\s*)+/.exec(line)?.[0].match(/>/g) ?? []).length;
    if (quotes > caps.depth) return "depth";
    const content = line.replace(/^\s{0,3}(?:>\s*)+/, "");
    if(quotes!==previousQuoteDepth)paragraph=table=false;
    if(quotes>previousQuoteDepth)blocks+=quotes-previousQuoteDepth;
    previousQuoteDepth=quotes;
    if(blocks>caps.blocks)return "blocks";
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(content)?.[1];
    if (fence) { if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null; continue; }
    if (marker) { fence = marker; blocks++; paragraph = table = false; continue; }
    // Matched backtick runs delimit inline code. Unclosed runs remain literal.
    const visible = withoutInlineCode(content).replace(/\\[\\`*{}[\]()#+.!<>|~-]/g, "_");
    if (/<[a-z/!?]/i.test(visible)) return "raw_html";
    if (/!\[/.test(visible)) return "inline_media";
    if (/^\s{0,3}\[[^\]]+\]:|\[\^[^\]]+\]/.test(visible)) return "reference";
    if (invalidLinks(visible)) return "link";
    const indent = /^\s*/.exec(content)![0].replace(/\t/g, "    ").length;
    const list = /^\s*(?:[-+*]|\d+[.)])\s/.test(content);
    if (quotes + (list ? Math.floor(indent / 2) + 1 : 0) > caps.depth) return "depth";
    const pipes = visible.split("|");
    const isTable = visible.includes("|") && (table || tableHeader(content, lines[index+1])
      || index>0 && tableHeader(lines[index-1]!,content));
    const separator=isTable&&index>0&&tableHeader(lines[index-1]!,content);
    if (isTable) {
      const columns = pipes.length - (visible.trimStart().startsWith("|") ? 1 : 0) - (visible.trimEnd().endsWith("|") ? 1 : 0);
      if (columns > caps.columns) return "table_columns";
      if (!separator) blocks++;
      table = true; paragraph = false;
    } else if (!content.trim()) { paragraph = table = false; }
    else if (/^\s*#{1,6}\s/.test(content) || list) { blocks++; paragraph = table = false; }
    else { if (!paragraph) blocks++; paragraph = true; table = false; }
    if (blocks > caps.blocks) return "blocks";
  }
  return blocks > caps.blocks ? "blocks" : null;
}
/** Relay mentions refer to authors in this request. A Telegram ID link can
 * contribute its label only. Typed annotations elsewhere use scalar offsets. */
function relayMentionLabels(source: string, mentions: RelayMention[]) {
  let text = "", cursor = 0, scalars = 0;
  const offsets = mentions.map(mention => mention.offset);
  for (const { start, labelEnd, end, target } of inlineLinks(source)) {
    if (!mentionId(target)) continue;
    const prefix = source.slice(cursor, start);
    const label = source.slice(start + 1, labelEnd);
    text += prefix + label;
    if (mentions.length) {
      scalars += [...prefix].length + [...source.slice(start, end)].length;
      // The discarded delimiters and the validated Telegram URI are ASCII.
      const removed = end - labelEnd + 1;
      mentions.forEach((mention, index) => {
        if (mention.offset >= scalars) offsets[index] -= removed;
      });
    }
    cursor = end;
  }
  return { text: text + source.slice(cursor), mentions: mentions.map((mention, i) => ({ ...mention, offset: offsets[i]! })) };
}

export type AnswerCheckOptions = { handoff: boolean; ignore: boolean; stagedAttachments?: number;
  renderLegacyPlain?: boolean; scrubPlain?: (text: string) => string };
export function checkedAnswerV2(value: unknown, request: ExternalRelayRequest, caps: AnswerCapabilities,
  options: AnswerCheckOptions = { handoff: true, ignore: true }, drops: AnswerDrop[] = []): ExternalRelayDecision | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!caps.rich) {
    const answer = options.renderLegacyPlain && raw.action === "reply" && typeof raw.text === "string"
      ? { ...raw, text: relayPlainText(raw.text, options.scrubPlain) } : raw;
    return checkedAnswer(answer, { ...request, answer: { ...request.answer, max_chars: caps.plainMax } }, options);
  }
  if (!caps.mentions && Array.isArray(raw.mentions) && raw.mentions.length) throw new ExternalRelayError("malformed", 400);
  let mentions = checkedMentions(raw.mentions, typeof raw.text === "string" ? raw.text : "", String(raw.format ?? "plain"), request);
  if (raw.action !== "reply" && mentions.length) throw new ExternalRelayError("malformed", 400);
  if (raw.action === "handoff") return checkedAnswer(value, request, options);
  if (raw.action === "ignore") return options.ignore ? { action: "ignore", text: "", reply_to: null, format: "plain", buttons: [] } : null;
  if (raw.action !== "reply" || typeof raw.text !== "string" || raw.reply_to !== null && typeof raw.reply_to !== "string") return null;
  if ([...raw.text].length > 32000) return null;
  if (raw.format === "rich_markdown") {
    const source = photoReferenceSource(raw.text);
    if (source !== raw.text && !caps.imageRefs) throw new ExternalRelayError("invalid_format", 422);
  } else if (/!\[[^\]]*\]\(attachment:/.test(raw.text)) throw new ExternalRelayError("invalid_format", 422);
  let format: "plain" | "rich_markdown" = raw.format === "rich_markdown" ? "rich_markdown" : "plain";
  let text = raw.text;
  // The service escapes plain text, so Markdown would post literally and its
  // links would not be links. Send it formatted when the rich subset admits
  // it, through the same rich checks; otherwise as readable text.
  if (format === "plain" && relayMarkdownFormatting(text)) {
    if (!mentions.length && !richTextRefusal(text, caps)) format = "rich_markdown";
    else text = relayPlainText(text, options.scrubPlain);
  }
  if (format === "rich_markdown") {
    const normalized = relayMentionLabels(text, mentions);
    if (normalized.text !== text && [...text].length <= caps.richMax) {
      const scrubbed = options.scrubPlain?.(normalized.text) ?? normalized.text;
      if (mentions.length && scrubbed !== normalized.text) throw new ExternalRelayError("malformed", 400);
      text = scrubbed;
      mentions = checkedMentions(normalized.mentions, text, format, request);
    }
    const reason = richTextRefusal(text, caps);
    if (reason && mentions.length) throw new ExternalRelayError("malformed", 400);
    if (reason) {
      drops.push({ part: "text", reason });
      format = "plain";
      text = relayPlainText(text, options.scrubPlain);
      if ([...text].length > caps.plainMax) return null;
    }
  } else if ([...text].length > caps.plainMax) { drops.push({part:"text",reason:"plain_length"}); return null; }
  const files: LocalAttachment[] = [];
  if (caps.generate && Array.isArray(raw.attachments)) raw.attachments.forEach((file, index) => {
    if (index >= caps.maxItems || !file || typeof file.path !== "string" || !["photo", "document"].includes(file.kind) || !caps.kinds.includes(file.kind) || file.caption !== undefined && typeof file.caption !== "string") {
      drops.push({ part: "attachment", index, reason: "attachment_invalid" }); return;
    }
    const caption = checkedCaption(file.caption ?? "");
    if (caption !== (file.caption ?? "")) drops.push({ part: "caption", index, reason: "caption_too_long" });
    files.push({ path: file.path, kind: file.kind, caption });
  });
  if (!text.trim() && !files.length && !(caps.media && (options.stagedAttachments ?? 0) > 0)) return null;
  const answer: ExternalRelayDecision = { action: "reply", text, reply_to: request.input.conversation.some(m => m.id === raw.reply_to) ? raw.reply_to as string : null,
    format, ...(caps.mentions && raw.mentions !== undefined ? { mentions } : {}), buttons: checkedButtons(raw.buttons, caps, drops) };
  localFiles.set(answer, files);
  return answer;
}
export function checkedRoundV2(value: unknown, request: ExternalRelayRequest, caps: AnswerCapabilities, options: AnswerCheckOptions, drops: AnswerDrop[]) {
  if (value && typeof value === "object" && (value as Record<string, unknown>).action === "call") return checkedRound(value, request, options);
  return checkedAnswerV2(value, request, caps, options, drops);
}
export function formatSection(request: ExternalRelayRequest): string {
  const caps = answerCapabilities(request, "");
  if (!caps.rich) return "";
  const guide = `<format>\n${JSON.stringify(request.input.format).replace(/</g, "\\u003c")}\n</format>\n`;
  const { mentionable } = request.input;
  if (!caps.mentions || mentionable === undefined) return guide;
  return guide + `<mentionable>\n${JSON.stringify(mentionable)}\n</mentionable>\nUse only the author keys in <mentionable> for annotations. An empty list permits no mentions.\n`;
}
export function richAnswerInstructions(caps: AnswerCapabilities, owner = false): string {
  return `${owner ? "When relay_answer is available, call it before you finish with text set to your chat reply; its format is rich_markdown unless you set plain, and each call replaces the previous one." : 'Use format "rich_markdown" for formatted replies.'} Choose rich_markdown whenever your text has a link, emphasis, code, a heading or a table, including a short reply; plain is only for text with no Markdown at all. Markdown bold, italic, links, lists, tables, headings and code render following <format>, at most ${caps.richMax} characters. format plain sends literal unformatted text, at most ${caps.plainMax} characters.${caps.mentions ? ` mentions annotates literal person labels using {author_key, offset, length}, at most 16; count offsets and lengths as Unicode scalars in your exact original text. Use only real people from this request, keep spans sorted and disjoint in one ordinary text leaf, at most 128 characters each; use [] for none.` : ""} ${owner ? "relay_answer sets" : "buttons holds"} up to ${caps.rows} rows of ${caps.perRow} https links {"text", "url"}; use [] for none.${caps.generate && !owner ? ` You may create a requested picture with your native image tool. attachments lists up to ${caps.maxItems} images you created in this turn, using the path your image tool reported, kind photo (or document for the original) and a plain caption of at most 1024 characters; use [] for none.` : ""}${owner && caps.media ? ` relay_answer also attaches up to ${caps.maxItems} files by absolute path from the document roots listed for this turn, kind photo, document, audio or video. Use attachment_id from the relay_answer receipt for standalone ![](attachment:id) photo blocks; every selected photo must appear once in attachment order in a contiguous run. With no references, the service appends all photos as one carousel. Never write a local path in the posted message.` : ""}`;
}
