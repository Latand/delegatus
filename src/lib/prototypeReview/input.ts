import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { codePointText } from "@/lib/textLimitSchema";
import { ISSUE_REPORT_CHOICES } from "@/lib/issueReports/approvalForm";
import { homeRoot, evidenceRoots, fencedStores, inFencedStore, resolveLocal, underRoot, realAllowedRoots } from "@/lib/artifact/localFile";
import type { PublishPrototypeInput } from "./types";

export const PROTOTYPE_LIMITS = {
  variants: 9, media: 240, imageBytes: 4 * 1024 * 1024, videoBytes: 64 * 1024 * 1024,
  imageSetBytes: 48 * 1024 * 1024, setBytes: 192 * 1024 * 1024,
  storeBytes: 2 * 1024 * 1024 * 1024, storedRounds: 200, comment: 20_000,
  /* One task's history in the task store: rounds, and bytes of their metadata at publication. */
  taskRounds: 30, taskMetadataBytes: 1024 * 1024,
} as const;
const localPath = codePointText(4096, 1, false, null).refine(value => !/[\0\r\n]/.test(value));
export const prototypeQuestionsSchema = z.array(z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).describe("Unique question id: 1–40 ASCII letters/digits/hyphens, beginning with a letter or digit. Preserve it exactly."),
  text: codePointText(300, 1, true).describe("Question: 1–300 Unicode code points after trimming; recommended target 240. Preserve the complete approval scope. On refusal, shorten explicitly and retry after proving no effect."),
  options: z.array(z.object({ label: codePointText(120, 1, true).describe("Option label: 1–120 Unicode code points after trimming; recommended target 90. Preserve option identity; exactly one recommended option per question."), recommended: z.boolean().optional() }).strict()).min(2).max(6),
  multiple: z.boolean().optional(), other: z.boolean().optional(),
  skippable: z.boolean().optional().describe("false removes the question's \"Already decided\" row, so it can only be answered. Only for a form without taskId: task rounds are copied to linked installations, and older copies reject unknown fields."),
}).strict()).min(1).max(7).superRefine((questions, ctx) => {
  if (new Set(questions.map(q => q.id)).size !== questions.length) ctx.addIssue({ code: "custom", message: "question ids must be unique" });
  questions.forEach((q, i) => {
    if (q.options.filter(o => o.recommended).length !== 1) ctx.addIssue({ code: "custom", path: [i, "options"], message: `${q.id}: exactly one recommended option is required` });
    if (new Set(q.options.map(o => o.label)).size !== q.options.length) ctx.addIssue({ code: "custom", path: [i, "options"], message: `${q.id}: option labels must be unique` });
  });
});
export const prototypePublishSchema = z.object({
  clientRequestId: codePointText(160, 1, false, null), taskId: z.string().min(1).optional(),
  title: codePointText(120, 1, true).optional(), issueReport: z.string().regex(/^[a-f0-9]{7,64}$/i).optional(),
  issueReportRecommend: z.enum(ISSUE_REPORT_CHOICES).optional().describe("With issueReport: the choice you recommend. publish (default), publish-and-fix, fix-locally or decline."), dir: localPath.optional(),
  variants: z.array(z.object({
    number: z.number().int().min(1).max(9), name: codePointText(60, 1, true),
    description: codePointText(300, 1, true),
    frames: z.array(z.object({ path: localPath, originalPath: localPath.optional(), caption: codePointText(200),
      width: z.number().int().min(240).max(3840).optional(), lang: z.enum(["en", "uk"]).optional(),
    })).max(240).optional(),
    videos: z.array(z.object({ path: localPath, caption: codePointText(200) })).max(240).optional(),
  })).max(9).optional(),
  questions: prototypeQuestionsSchema.optional(),
  operatorOnly: z.boolean().optional().describe("true for the design questions before new operator work that is not urgent. Scope the ask briefly first, then ask one or two questions, recommended option first, and hold the task {kind: operator, ref: reviewId, note}. Needs a task. Only a person answers it, with no deadline: autonomy, Legatus and connectors are refused, and until it is answered no agent can withdraw it, replace it with another kind of form, close its task or start write-capable work on it by any route (OPERATOR_DECISION_PENDING). Read-only research stays allowed. The operator's High on the card also ends the wait. Urgent work gets no form."),
}).strict();

export class PrototypeError extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) { super(message); }
}
export function parsePrototypeInput(raw: unknown): PublishPrototypeInput {
  const parsed = prototypePublishSchema.safeParse(raw);
  if (!parsed.success) throw new PrototypeError(`invalid prototype publication: ${parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
  if (!parsed.data.title || parsed.data.issueReport || parsed.data.issueReportRecommend) throw new PrototypeError("a composed form needs a title");
  if (parsed.data.taskId !== undefined && parsed.data.questions?.some(question => question.skippable !== undefined)) throw new PrototypeError("skippable is for a form published without taskId: a task round is copied to linked installations, which reject the field");
  if (new Set((parsed.data.variants ?? []).map(v => v.number)).size !== (parsed.data.variants ?? []).length) throw new PrototypeError("variant numbers must be unique");
  if (parsed.data.dir && (parsed.data.variants ?? []).some(v => v.frames?.length || v.videos?.length)) throw new PrototypeError("use dir or explicit frames and videos in variants");
  if (!parsed.data.variants?.length && !parsed.data.questions?.length) throw new PrototypeError("publish variants or questions");
  if (parsed.data.operatorOnly && !parsed.data.questions?.length) throw new PrototypeError("operatorOnly is for questions a person answers: give the form 1–7 questions");
  if (parsed.data.dir && !parsed.data.variants?.length) throw new PrototypeError("dir requires variants");
  return { ...parsed.data, title: parsed.data.title };
}
function quote(value: string) { return `'${value.replaceAll("'", "'\\''")}'`; }
export function unreadableSource(raw: string): PrototypeError {
  const roots = evidenceRoots().join(", ");
  return new PrototypeError(`${raw} is outside what Delegatus reads or is unreadable. Frames are read from: your worktree (the capture drivers write to .artifacts/ in it); the stage's own directory ($TMPDIR); ${roots}. Nothing was published. Copy the frames and call again with the copy: cp -r ${quote(raw)} ${quote(path.join(evidenceRoots()[0] ?? homeRoot(), "prototype-frames"))}`, 403);
}
/** The image route's roots; evidence video admission is scoped to publishing. */
export async function admittedSource(raw: string): Promise<string> {
  const abs = resolveLocal(raw);
  const fromHome = underRoot(abs, homeRoot());
  if ((!fromHome && !evidenceRoots().some(root => underRoot(abs, root))) || inFencedStore(abs, fencedStores())) throw unreadableSource(raw);
  try {
    const real = await fs.realpath(abs);
    const roots = await realAllowedRoots();
    const inEvidence = roots.evidence.some(root => underRoot(real, root));
    // A stored copy belongs to its task's review; it is never the source of another.
    if (inFencedStore(real, roots.fenced) || !(fromHome ? underRoot(real, roots.home) || inEvidence : inEvidence)) throw unreadableSource(raw);
    return real;
  } catch { throw unreadableSource(raw); }
}
export async function expandPrototypeInput(input: PublishPrototypeInput): Promise<PublishPrototypeInput> {
  if (!input.dir) return input;
  const dir = await admittedSource(input.dir);
  let entries;
  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { throw unreadableSource(input.dir); }
  const variants = (input.variants ?? []).map(v => ({ ...v, frames: [...v.frames ?? []], videos: [...v.videos ?? []] }));
  const names = new Set(entries.filter(file => !file.isDirectory()).map(file => file.name));
  for (const file of entries.sort((a,b) => a.name.localeCompare(b.name, "en", { numeric: true }))) {
    if (file.isDirectory() || !/\.(png|jpe?g|webp|mp4|webm)$/i.test(file.name)) continue;
    if (/[-_]original\.(png|jpe?g|webp)$/i.test(file.name)) {
      if (!names.has(file.name.replace(/([-_])original(?=\.)/i,"$1changed"))) throw new PrototypeError("an original filename needs its matching changed picture");
      continue;
    }
    const words = path.parse(file.name).name.split(/[-_]/);
    const match = path.parse(file.name).name.match(/(?:^|[-_])(?:variant[-_]|v)([1-9])(?:[-_]|$)/i);
    const variant = variants.find(v => v.number === Number(match?.[1]));
    if (!variant) throw new PrototypeError("every media filename must name a declared variant (variant-N or vN)");
    const variantEnd = match!.index! + match![0].length - 1;
    const tail = path.parse(file.name).name.slice(variantEnd).split(/[-_]/);
    const widthWord = tail.find(word => /^\d+(?:x\d+)?$/.test(word) && Number(word.split("x")[0]) >= 240 && Number(word.split("x")[0]) <= 3840);
    const lang = words.find(word => word === "en" || word === "uk") as "en" | "uk" | undefined;
    const caption = words.filter(word => word !== "variant" && word !== `v${variant.number}` && word !== String(variant.number) && word !== widthWord && word !== lang).join(" ").slice(0,200);
    const entry = { path: path.join(dir, file.name), caption };
    if (/\.(mp4|webm)$/i.test(file.name)) variant.videos.push(entry);
    else {
      const originalName = file.name.replace(/([-_])changed(?=\.)/i,"$1original");
      const originalPath = originalName !== file.name && names.has(originalName) ? path.join(dir,originalName) : undefined;
      variant.frames.push({ ...entry, ...(originalPath ? { originalPath } : {}), ...(widthWord ? { width: Number(widthWord.split("x")[0]) } : {}), ...(lang ? { lang } : {}) });
    }
  }
  return { ...input, variants };
}
