import { shortenHashesInText } from "@/lib/shortIds";
import fs from "node:fs/promises";
import os from "node:os";
import { claudeAccountsForPrivacy } from "@/lib/accounts/claude";
import { codexAccountsForPrivacy } from "@/lib/accounts/codex";
import { copilotAccountsForPrivacy } from "@/lib/accounts/copilot";
import { EMPTY_DENY_LIST, privateMatches, type PublicDenyList } from "@/lib/bridge/publicSafe";
import { isOpaqueProjectKey, projectDisplayName } from "@/lib/displayNames";
import { canonicalProject, projectAliasSnapshot } from "@/lib/projects/aliases";
import { projectCurationSnapshot } from "@/lib/projects/curation";
import { presentationName, projectPresentation } from "@/lib/projects/presentation";
import { repositoryReportName } from "@/lib/projects/settings";
import { projectDirectoryFallbacks } from "@/lib/scanner/projectDirectories";
import { readProjectCatalog } from "@/lib/scanner/projectCatalogStore";
import crypto from "node:crypto";
import sharp from "sharp";
import { taskFeedSource } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";
import { telegramBotService, TelegramBotError, type TelegramRichMessage } from "@/lib/telegram/bot/service";
import { isTelegramDestinationConfigurationReason, telegramPostFailureDetail } from "./telegramPostFailure";
import { isTelegramBotError } from "@/lib/telegram/bot/http";
import { isTelegramBotErrorCode } from "@/lib/telegram/bot/contracts";
import { prototypeRoot, storedMediaPath, findPrototypeRound, mutatePrototypeRound, withPrototypeState } from "./store";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import path from "node:path";
import { withFileTransaction } from "@/lib/state/fileTransaction";
import type { OwnerDestinationFailure } from "@/lib/externalRelay/ownerDestination";
import type { CloneSendLimits } from "@/lib/externalRelay/cloneMethods";
import type { PrototypeTelegramPost } from "./types";
import { formPublicationReference, revisionUrl } from "@/lib/forge/publicationReference";
import { prototypeCopyLine, prototypeReference } from "./telegramAnswer";
import type { PrototypeFrame, PrototypeReviewRound } from "./types";
import { prototypeTelegramLink } from "./telegramLink";

const inline = (text: string) => text.replace(/\s+/g, " ").replace(/([\\`*_{}\[\]()#+.!|<>~-])/g, "\\$1");
const escapeText = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const attribute = (text: string) => escapeText(text).replace(/"/g, "&quot;");
export interface PrototypeSlide { id: string; variantNumber: number; caption: string; blob: Blob }

// Bound the serialized Markdown as well as Telegram's parsed text.
const RICH_TEXT_MAX_BYTES = 32_000;

function shorten(value: string, limit: number): string {
  const points = Array.from(value);
  return points.length <= limit ? value : points.slice(0, limit - 1).join("") + "…";
}

function shortenDistinctLabels(labels: readonly string[], initialLimit = 32): string[] {
  const distinctLabels = new Set(labels);
  const maxLength = Math.max(1, ...labels.map(label => Array.from(label).length));
  let limit = Math.min(initialLimit, maxLength);
  while (true) {
    const shortened = labels.map(label => {
      const points = Array.from(label);
      if (points.length <= limit) return label;
      const retained = limit - 1;
      const head = Math.ceil(retained / 2);
      return `${points.slice(0, head).join("")}…${points.slice(points.length - (retained - head)).join("")}`;
    });
    if (new Set(shortened).size === distinctLabels.size || limit >= maxLength) return shortened;
    limit = Math.min(limit + 8, maxLength);
  }
}

function reviewTextDenyList(): PublicDenyList {
  const accounts = [...claudeAccountsForPrivacy(), ...codexAccountsForPrivacy(), ...copilotAccountsForPrivacy()];
  return { ...EMPTY_DENY_LIST, accounts: accounts.flatMap(account => [account.id, account.label]),
    local: [os.userInfo().username, path.basename(os.homedir()), os.hostname().split(".")[0]!] };
}

function reviewText(value: string, deny: PublicDenyList): string {
  // The owner's private review can include web links and repository names.
  // Screen machine paths, secrets and identities before escaping or shortening.
  const normalized = value.replaceAll("\\", "/");
  const matches = privateMatches(normalized, deny)
    .filter(match => ["path", "account", "host", "email", "secret"].includes(match.class))
    .sort((left, right) => left.start - right.start || right.end - left.end);
  // The shared matcher points at the drive-path prefix. Extend it through the
  // remaining Windows components so profile and nested folder names disappear.
  const windowsPath = /(?<![\p{L}\p{N}_])[a-z]:(?:\\|\/)(?!\/)(?:[^\\/\s]+(?:[ \t]+[^\\/\s]+)*(?:\\|\/))*[^\\/\s]+/giu;
  for (const match of normalized.matchAll(windowsPath)) {
    matches.push({ class: "path", start: match.index!, end: match.index! + match[0].length });
  }
  matches.sort((left, right) => left.start - right.start || right.end - left.end);
  let cursor = 0;
  let text = "";
  for (const match of matches) {
    if (match.start >= cursor) text += value.slice(cursor, match.start) + "[приховано]";
    cursor = Math.max(cursor, match.end);
  }
  return text + value.slice(cursor);
}

function reviewProjectName(project: string, deny: PublicDenyList): string {
  const key = canonicalProject(project);
  const alias = projectAliasSnapshot().displayNames[key];
  const manual = !alias && projectCurationSnapshot().manualProjects.find(row => canonicalProject(row.project) === key);
  const catalogName = [...readProjectCatalog().files.values()].find(file => file.project === key)?.projectName;
  const name = alias || (manual && manual.displayName) || repositoryReportName(key) || catalogName;
  const root = !name && isOpaqueProjectKey(key) ? projectDirectoryFallbacks([key])[key] : undefined;
  const fallback = projectDisplayName(key, name || (root && path.basename(root.replaceAll("\\", "/"))));
  const label = presentationName(projectPresentation(key), fallback).trim();
  return isOpaqueProjectKey(label) || reviewText(label, deny) !== label ? "Проєкт без назви" : shorten(label, 120);
}

type PostSubject = NonNullable<PrototypeTelegramPost["subject"]> | null;

/** What the form is about, for the owner's private chat: its pull request and
 * the revision a review judged. Without a pull request the form's own page,
 * which every rendering already links, is the reference. */
function subjectLines(reference: PostSubject): { markdown: string[]; plain: string[] } {
  if (!reference?.pr) return reference?.revision
    ? { markdown: [`Перевірена версія: \`${reference.revision.slice(0, 12)}\``, ""], plain: [`Перевірена версія: ${reference.revision.slice(0, 12)}`, ""] }
    : { markdown: [], plain: [] };
  const { number, url } = reference.pr;
  const revision = revisionUrl(reference);
  return { markdown: [`[${inline(`PR #${number}`)}](<${url}>)${revision ? ` · [перевірена версія](<${revision}>)` : ""}`, ""],
    plain: [`PR #${number}: ${url}`, ...(revision ? [`Перевірена версія: ${revision}`] : []), ""] };
}

function reviewCopy(round: PrototypeReviewRound, slides: readonly PrototypeSlide[], taskTitle: string, reference: PostSubject = null) {
  const deny = reviewTextDenyList();
  const clean = (value: string) => reviewText(value, deny);
  return {
    round: { ...round, title: clean(round.title),
      questions: round.questions?.map(q => ({ ...q, text: clean(q.text),
        options: q.options.map(o => ({ ...o, label: clean(o.label) })),
        links: q.links?.map(link => ({ ...link, label: clean(link.label) })) })),
      variants: round.variants.map(v => ({ ...v, name: clean(v.name), description: clean(v.description) })) },
    slides: slides.map(s => ({ ...s, caption: clean(s.caption) })),
    taskTitle: shorten(clean(taskTitle.split("\n")[0]!), 200),
    projectName: reviewProjectName(round.project, deny),
    subject: subjectLines(reference),
  };
}
type ReviewCopy = ReturnType<typeof reviewCopy>;

function renderCompact(copy: ReviewCopy, shortenOptions: boolean, sample = false, includeLink = true): TelegramRichMessage {
  const { round, slides } = copy;
  const variants = round.variants.map(v => ({ ...v, description: shorten(v.description, 80) }));
  const previews = round.variants.flatMap(v => slides.filter(s => s.variantNumber === v.number).slice(0, 1)
    .map(s => ({ ...s, caption: shorten(s.caption, 80) })));
  const condensed = { ...copy, round: { ...round, variants }, slides: previews };
  if (!shortenOptions) {
    const withFullOptions = renderReview(condensed, true, sample, includeLink);
    if (Buffer.byteLength(withFullOptions.markdown) <= RICH_TEXT_MAX_BYTES) return withFullOptions;
  }
  // Retain both ends and grow the retained context until labels stay distinct.
  const questions = round.questions?.map(q => {
    const labels = shortenDistinctLabels(q.options.map(option => shortenHashesInText(option.label)));
    return { ...q, options: q.options.map((option, i) => ({ ...option, label: labels[i]! })) };
  });
  const withShortOptions = renderReview({ ...condensed, round: { ...condensed.round, questions } }, true, sample, includeLink);
  if (Buffer.byteLength(withShortOptions.markdown) <= RICH_TEXT_MAX_BYTES) return withShortOptions;
  const distinctOptions = round.questions?.map(question => ({ ...question, options: question.options.map((option, index) => ({
    ...option, label: `${shorten(shortenHashesInText(option.label), 8)} · ${String.fromCharCode(97 + index)}`,
  })) }));
  const final = renderReview({ ...copy, slides: [], round: { ...round, questions: distinctOptions,
    title: shorten(round.title, 80), variants: variants.map(v => ({ ...v, name: shorten(v.name, 32), description: "" })) } }, true, sample, includeLink);
  if (Buffer.byteLength(final.markdown) > RICH_TEXT_MAX_BYTES)
    throw new Error("Telegram review exceeds the rich message byte budget after compact rendering");
  return final;
}

/** A definitive Telegram limit refusal uses this smaller rich carousel. */
export function renderPrototypeTelegramSummary(round: PrototypeReviewRound, slides: readonly PrototypeSlide[], taskTitle = "",
  reference: PostSubject = null): TelegramRichMessage {
  return renderCompact(reviewCopy(round, slides, taskTitle, reference), true);
}

/** First valid frame of each variant gets priority when the round exceeds 50. */
export async function prototypeSlides(round: PrototypeReviewRound): Promise<PrototypeSlide[]> {
  if (round.mediaRemovedAt) return [];
  let root: string;
  try { root = await fs.realpath(prototypeRoot()); } catch { return []; }
  const variants = [...round.variants].sort((a, b) => a.number - b.number);
  const groups = variants.map(variant => ({ variant, next: 0, slides: [] as PrototypeSlide[] }));
  let count = 0;
  const fill = async (group: typeof groups[number], limit: number) => {
    const { variant, slides } = group;
    while (group.next < variant.frames.length && count < 50 && slides.length < limit) {
      const index = group.next++;
      const frame = variant.frames[index]!;
      const blob = await frameBlob(root, round.id, frame);
      if (blob) { slides.push({ id: `v${variant.number}f${index + 1}`, variantNumber: variant.number, caption: `${variant.number} · ${variant.name} — ${frame.caption}`, blob }); count++; }
    }
  };
  // Reserve variant coverage before filling the preview. Decode and retain at
  // most 50 valid frames, even when the full review contains 240 files.
  for (const group of groups) await fill(group, 1);
  for (const group of groups) await fill(group, 50);
  // Keep the exact renderer order across every batch boundary. Promoting all
  // variant covers here changes the frame sequence for long reviews.
  return groups.flatMap(g => g.slides);
}
async function frameBlob(root: string, reviewId: string, frame: PrototypeFrame): Promise<Blob | null> {
  try {
    const filename = storedMediaPath(root, reviewId, frame.image);
    if (await fs.realpath(filename) !== filename || !(await fs.lstat(filename)).isFile()) return null;
    const bytes = await fs.readFile(filename);
    if (bytes.length > 4 * 1024 * 1024 || bytes.length !== frame.image.bytes
      || crypto.createHash("sha256").update(bytes).digest("hex") !== frame.image.id) return null;
    const metadata = await sharp(bytes, { failOn: "warning" }).metadata();
    const width = metadata.width ?? 0, height = metadata.height ?? 0;
    if (!["png", "jpeg", "webp"].includes(metadata.format ?? "") || !width || !height || width + height > 10_000
      || Math.max(width, height) / Math.min(width, height) > 20) return null;
    await sharp(bytes, { failOn: "warning" }).raw().toBuffer();
    return new Blob([Uint8Array.from(bytes)], { type: frame.image.mime });
  } catch { return null; /* Missing, retired or invalid media still leaves the questions usable. */ }
}

export function renderPrototypeTelegram(round: PrototypeReviewRound, slides: readonly PrototypeSlide[], taskTitle = "", sample = false,
  reference: PostSubject = null): TelegramRichMessage {
  return renderBounded(reviewCopy(round, slides, taskTitle, reference), sample);
}

function renderBounded(copy: ReviewCopy, sample = false, includeLink = true): TelegramRichMessage {
  const full = renderReview(copy, false, sample, includeLink);
  if (Buffer.byteLength(full.markdown) <= RICH_TEXT_MAX_BYTES) return full;
  return renderCompact(copy, false, sample, includeLink);
}

async function renderRelayReview(copy: ReviewCopy, limits: CloneSendLimits, fitsMarked?: (message: TelegramRichMessage) => boolean): Promise<TelegramRichMessage[]> {
  const photo = limits.files.photo;
  const format = (["jpeg", "png", "webp"] as const).find(candidate => photo?.mime_types.includes(`image/${candidate}`));
  if (!photo || !format || (!fitsMarked && format !== "jpeg")) return [renderBounded(copy)];
  const encode = async (slide: PrototypeSlide, image: ReturnType<typeof sharp>, edge: number) => {
    const bytes = await image.clone().resize({ width: edge, height: edge, fit: "inside", withoutEnlargement: true })
      .toFormat(format, { quality: 85 }).toBuffer();
    return { ...slide, blob: new Blob([Uint8Array.from(bytes)], { type: `image/${format}` }) };
  };
  const slides: PrototypeSlide[] = [];
  for (const slide of copy.slides) {
    const image = sharp(Buffer.from(await slide.blob.arrayBuffer()));
    const { width = 0, height = 0 } = await image.metadata();
    if (photo.mime_types.includes(slide.blob.type) && slide.blob.size <= photo.max_bytes
      && (!photo.max_pixels || width * height <= photo.max_pixels)) {
      slides.push(slide);
      continue;
    }
    const edge = photo.max_pixels ? Math.floor(Math.sqrt(photo.max_pixels)) : 4096;
    slides.push(await encode(slide, image, edge));
  }
  let batches: PrototypeSlide[][] = [[]];
  let bytes = 0;
  for (const slide of slides) {
    let batch = batches.at(-1)!;
    if (batch.length >= limits.max_files || (batch.length && bytes + slide.blob.size > limits.max_total_file_bytes)) {
      batch = []; batches.push(batch); bytes = 0;
    }
    batch.push(slide); bytes += slide.blob.size;
  }
  const main = renderBounded({ ...copy, slides: batches[0]! }, false, batches.length === 1);
  if (main.images.length !== batches[0]!.length) batches.unshift([]);
  for (;;) {
    const parts = batches.map((batch, index) => index === 0 ? renderBounded({ ...copy, slides: batch }, false, batches.length === 1)
      : renderRelaySlides(copy.round, batch, index + 1, batches.length));
    if (!fitsMarked) return parts;
    const split = batches.flatMap((batch, index) => {
      if (!batch.length || (index > 0 && batch.length === 1) || fitsMarked(parts[index]!)) return [batch];
      // A frame that won't fit with the full form can still fit by itself on
      // a continuation. Every split preserves the original slideshow order.
      const at = batch.length === 1 ? 0 : Math.ceil(batch.length / 2);
      return [batch.slice(0, at), batch.slice(at)];
    });
    if (split.length !== batches.length) {
      // Part counts and the trailing link are in the measured Markdown.
      batches = split;
      continue;
    }
    // The part numbers are final. Re-encode an oversized single frame and
    // measure the complete marked request at each size before any dispatch.
    for (const [index, batch] of batches.entries()) {
      if (index === 0 || batch.length !== 1 || fitsMarked(parts[index]!)) continue;
      const slide = batch[0]!;
      const image = sharp(Buffer.from(await slide.blob.arrayBuffer()));
      const { width, height } = await image.metadata();
      let fitted = false;
      for (let edge = Math.max(width, height); edge >= 1; edge = Math.floor(edge / 2)) {
        const part = renderRelaySlides(copy.round, [await encode(slide, image, edge)], index + 1, parts.length);
        if (!fitsMarked(part)) continue;
        parts[index] = part;
        fitted = true;
        break;
      }
      if (!fitted) throw new TelegramBotError("document_too_large", "A review frame exceeds the marked clone relay request limit.");
    }
    return parts;
  }
}

function renderRelaySlides(round: PrototypeReviewRound, slides: PrototypeSlide[], part: number, parts: number): TelegramRichMessage {
  const title = `🧪 Кадри прототипу · ${part}/${parts}`;
  const reference = prototypeReference(round);
  const link = prototypeTelegramLink(round);
  const reply = "Дайте текстову відповідь на це повідомлення або надішліть відповідь із форми.";
  const markdown = [`# ${inline(title)}\n${reference}`];
  const plain = [`${title}\n${reference}`];
  for (const number of new Set(slides.map(slide => slide.variantNumber))) {
    const group = slides.filter(slide => slide.variantNumber === number);
    const frames = group.map(slide => `![](tg://photo?id=${slide.id} ${JSON.stringify(shorten(slide.caption.replace(/[\r\n]/g, " "), 300))})`);
    markdown.push(["<tg-slideshow>", ...frames, "</tg-slideshow>"].join("\n"));
    plain.push(group.map(slide => slide.caption).join("\n"));
  }
  markdown.push([reply, ...(part === parts ? [`[Повне рев’ю у Delegatus](<${link}>)`] : [])].join("\n"));
  plain.push([reply, ...(part === parts ? [link] : [])].join("\n"));
  return { markdown: markdown.join("\n\n---\n\n"), plainText: plain.join("\n\n────────\n\n"),
    images: slides.map(({ id, blob }) => ({ id, blob })) };
}

function renderReview({ round, slides, taskTitle, projectName, subject }: ReviewCopy, compact: boolean, sample = false, includeLink = true): TelegramRichMessage {
  const title = `${sample ? "Зразок · " : ""}${round.variants.length ? "Прототип" : "Форма рішення"} · ${round.title}`;
  const reference = prototypeReference(round);
  const lines = [`# 🧪 ${inline(title)}`, reference, `<p>Проєкт: <b>${escapeText(projectName)}</b></p>`, "", ...subject.markdown,
    ...(taskTitle ? [`${inline(taskTitle)}`, ""] : [])];
  const plain = [`🧪 ${title}`, reference, `Проєкт: ${projectName}`, "", ...subject.plain, ...(taskTitle ? [taskTitle, ""] : [])];
  if (sample) {
    const notice = "Це зразок нового повідомлення для перегляду на телефоні.";
    lines.push(notice, "");
    plain.push(notice, "");
  }
  const divide = () => {
    lines.push("---", "");
    plain.push("────────", "");
  };
  const questions = round.questions ?? [];
  for (const [i, question] of questions.entries()) {
    divide();
    const heading = `Питання ${i + 1}/${questions.length} · ${question.text.replace(/\s+/g, " ")}${question.multiple ? " (можна кілька)" : ""}`;
    const options = question.options.map((option, j) => `${String.fromCharCode(97 + j)}) ${shortenHashesInText(option.label).replace(/\s+/g, " ")}${option.recommended ? " ✅" : ""}`);
    if (question.other) options.push("+ Інше — у коментарі");
    lines.push(`<p><b>${escapeText(heading)}</b><br>${options.map(escapeText).join("<br>")}</p>`, "");
    plain.push(heading, ...options, "");
    for (const link of question.links ?? []) {
      lines.push(`[${inline(link.label)}](<${link.href}>)`, "");
      plain.push(`${link.label}: ${link.href}`, "");
    }
  }
  const variants = [...round.variants].sort((a, b) => a.number - b.number);
  for (const variant of variants) {
    divide();
    lines.push(`**${variant.number} · ${inline(variant.name)}**`, "");
    if (variant.description) lines.push(inline(variant.description), "");
    const frames = slides.filter(slide => slide.variantNumber === variant.number);
    if (frames.length) lines.push("<tg-slideshow>", ...frames.map(s => `![](tg://photo?id=${s.id} ${JSON.stringify(s.caption.replace(/[\r\n]/g, " "))})`), "</tg-slideshow>", "");
    else lines.push("Кадри — у Delegatus.", "");
    plain.push(`${variant.number} · ${variant.name}`);
    if (variant.description) plain.push(variant.description);
    plain.push(...frames.map(s => s.caption), "");
  }
  divide();
  const link = prototypeTelegramLink(round);
  const count = variants.reduce((n, v) => n + v.frames.length, 0);
  const frames = count ? `${compact ? "Скорочене рев’ю · " : ""}Кадри: ${slides.length}/${count}. ` : "";
  if (includeLink) {
    lines.push(`${frames}[Повне рев’ю у Delegatus](<${link}>)`, "");
    plain.push(`${frames}Повне рев’ю у Delegatus: ${link}`, "");
  }
  const example = questions.map((_, index) => `${index + 1}a`).join(", ");
  const reply = questions.length
    ? `Дайте текстову відповідь на це повідомлення. Наприклад, ${example}, «рекомендовані» або відповідь своїми словами. Застереження теж збережуться.`
    : "Дайте текстову відповідь на це повідомлення з номером варіанта й коментарем.";
  lines.push(reply, "");
  plain.push(reply, "");
  const button = (label: string, text: string, recommended = false) => `<tg-button type="copy_text"${recommended ? ' style="success"' : ""} text="${attribute(text)}">${label}</tg-button>`;
  if (questions.length) {
    const copied = prototypeCopyLine(round);
    lines.push('<tg-button-row align="center">', button("Скопіювати рекомендовані", copied, true), "</tg-button-row>");
    plain.push(`Скопіювати рекомендовані: ${copied}`);
  }
  for (let i = 0; i < variants.length; i += 8) lines.push('<tg-button-row align="center">', ...variants.slice(i, i + 8).map(v => button(`Варіант ${v.number}`, prototypeCopyLine(round, v.number))), "</tg-button-row>");
  for (const variant of variants) plain.push(`Варіант ${variant.number}: ${prototypeCopyLine(round, variant.number)}`);
  return { markdown: lines.join("\n"), plainText: plain.join("\n"), images: slides.map(({ id, blob }) => ({ id, blob })) };
}

/** A form whose reference cannot be read still goes out with its own page. */
async function formSubject(round: PrototypeReviewRound, task: BoardTask | null): Promise<PostSubject> {
  try {
    const { pr, revision } = await withPrototypeState(() => formPublicationReference(round, task));
    return { pr, revision };
  }
  catch { console.warn("prototype Telegram reference unavailable"); return null; }
}

export async function postPrototypeReviewToTelegram(round: PrototypeReviewRound, key = round.id): Promise<PrototypeTelegramPost | undefined> {
  return withViewerOperation("prototype.telegram", () => postRound(round, key));
}
async function postRound(round: PrototypeReviewRound, requestedKey: string): Promise<PrototypeTelegramPost | undefined> {
  return withFileTransaction(path.join(prototypeRoot(), `${round.id}.telegram.lock`), "Telegram review post is busy", async () => {
    const current = await withPrototypeState(() => findPrototypeRound(round.taskId, round.id));
    if (!current) return undefined;
    if (current.telegramPost?.state === "sent") return current.telegramPost;
    const key = current.telegramPost?.state === "failed" && current.telegramPost.reason === "rate_limited"
      ? current.telegramPost.key : requestedKey;
    if (key === round.id && current.telegramPost && current.telegramPost.key !== key) return current.telegramPost;
    if (round.telegramPost?.state === "pending" && round.telegramPost.key === key && current.telegramPost?.key !== key) return current.telegramPost;
    if (current.telegramPost?.state === "uncertain" || current.telegramPost?.state === "pending" && current.telegramPost.key !== key) return current.telegramPost;
    // A durable pending claim survives a stopped process. The bot's journal
    // reconciles it under this same key without issuing a duplicate send.
    if (current.telegramPost?.key === key && current.telegramPost.state !== "pending"
      && !(current.telegramPost.state === "failed" && current.telegramPost.reason === "rate_limited")) return current.telegramPost;
    const priorReceiptMayBeUnresolved = !(current.telegramPost?.state === "failed" && current.telegramPost.reason === "rate_limited");
    // The journal holds a retried key to its first message, and a pull request
    // or a review can appear in between. A refused post without a stored
    // subject was written before subjects existed and named nothing.
    const earlier = current.telegramPost?.key === key ? current.telegramPost : undefined;
    let subject = earlier?.subject === undefined && earlier?.state === "failed" ? null : earlier?.subject;
    const record = async (state: PrototypeTelegramPost["state"], reason?: string, destinationDetail?: PrototypeTelegramPost["destinationDetail"], reasonDetail?: string) => {
      const reconcileClientRequestId = current.telegramPost?.reconcileClientRequestId
        ?? (priorReceiptMayBeUnresolved && current.telegramPost?.key !== key ? current.telegramPost?.key : undefined);
      const needsFailureId = (state === "failed" || state === "uncertain") && !isTelegramDestinationConfigurationReason(reason);
      const post: PrototypeTelegramPost = { key, state, at: new Date().toISOString(),
        ...(reconcileClientRequestId ? { reconcileClientRequestId } : {}), ...(reason ? { reason } : {}),
        ...(subject !== undefined && (state === "pending" || state === "failed" && reason === "rate_limited") ? { subject } : {}),
        ...(needsFailureId ? { failureId: crypto.randomUUID() } : {}),
        ...(destinationDetail ? { destinationDetail } : {}), ...(reasonDetail ? { reasonDetail } : {}) };
      await withPrototypeState(() => mutatePrototypeRound(round.taskId, round.id, held => { held.telegramPost = post; }));
      return post;
    };
    await record("pending");
    try {
      const task = await withPrototypeState(() => round.taskId === null ? undefined : taskFeedSource()?.get(round.taskId));
      if (subject === undefined) {
        subject = await formSubject(current, task ?? null);
        // Stored before the send, so a stopped process resumes the same message.
        await record("pending");
      }
      const slides = await prototypeSlides(current);
      const copy = reviewCopy(current, slides, task?.text ?? "", subject);
      const fallback = renderBounded({ ...copy, slides: [] });
      let unavailable: OwnerDestinationFailure | undefined;
      const result = await telegramBotService().sendOwnerReview({ clientRequestId: key, publicationKind: "form",
        reconcileClientRequestId: current.telegramPost?.reconcileClientRequestId
          ?? (priorReceiptMayBeUnresolved && current.telegramPost?.key !== key ? current.telegramPost?.key : undefined),
        message: renderBounded(copy), fallbackMarkdown: fallback.markdown, fallbackPlainText: fallback.plainText,
        plainReview: () => ({ link: prototypeTelegramLink(current),
          text: renderReview({ ...copy, slides: [] }, true, false, false).plainText ?? "" }),
        limitFallback: renderCompact(copy, true), cloneParts: (limits, fitsMarked) => renderRelayReview(copy, limits, fitsMarked) },
        failure => { unavailable = failure; });
      if (!result) return record("failed", unavailable?.reason ?? "destination_unavailable", unavailable?.detail);
      return record("sent");
    } catch (error) {
      let reason = "unavailable";
      try {
        if (error instanceof TelegramBotError || isTelegramBotError(error)) {
          // Structural checks can invoke getters. Validate the captured value
          // that will enter the receipt, even if an earlier read was valid.
          const code: unknown = error.code;
          if (isTelegramBotErrorCode(code)) reason = code;
        }
      } catch { /* An uninspectable refusal must still settle the pending receipt. */ }
      const detail = telegramPostFailureDetail(reason);
      console.warn("prototype Telegram post refused", reason, detail);
      return record(reason === "send_uncertain" || reason === "send_partial" ? "uncertain" : "failed", reason, undefined, detail);
    }
  });
}
