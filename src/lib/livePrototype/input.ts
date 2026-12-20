import { z } from "zod";
import { PrototypeError } from "@/lib/prototypeReview/input";

const MiB = 1024 * 1024;
export const LIVE_LIMITS = { files: 400, fileBytes: 8 * MiB, revisionBytes: 32 * MiB, inlineBytes: MiB,
  storeBytes: 1024 * MiB, revisions: 5, frames: 96, metadata: 16 * 1024, lifetime: 30 * 86400_000 };
export const LIVE_ID = /^lp_[a-f0-9]{32}$/;

const textTypes = new Map([
  ["html", "text/html"], ["htm", "text/html"], ["css", "text/css"], ["js", "text/javascript"], ["mjs", "text/javascript"],
  ["json", "application/json"], ["map", "application/json"], ["svg", "image/svg+xml"], ["txt", "text/plain"],
]);
const binaryTypes = new Map([
  ["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"], ["webp", "image/webp"], ["gif", "image/gif"],
  ["avif", "image/avif"], ["ico", "image/x-icon"], ["woff", "font/woff"], ["woff2", "font/woff2"],
  ["ttf", "font/ttf"], ["otf", "font/otf"], ["mp4", "video/mp4"], ["webm", "video/webm"],
]);
export function prototypeFileType(name: string, inline = false): string | undefined {
  const segments = name.split("/");
  if (segments.length > 8 || segments.some(segment => !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/.test(segment))) return;
  const extension = /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
  return textTypes.get(extension) ?? (inline ? undefined : binaryTypes.get(extension));
}

const entry = z.string().max(807).refine(name => prototypeFileType(name) === "text/html", "expected a relative HTML path");
const location = z.string().max(1024).refine(value => {
  const pathname = value.split(/[?#]/, 1)[0]!;
  // eslint-disable-next-line no-control-regex -- URL parsers discard control characters.
  return !/[\\\u0000-\u0020\u007f]/.test(value) && (pathname ? prototypeFileType(pathname) === "text/html" : /^[?#]/.test(value));
}, "expected a relative HTML path, query or hash");
const variant = z.object({ number: z.number().int().min(1).max(9), name: z.string().trim().min(1).max(60),
  description: z.string().trim().min(1).max(300), url: location.optional() }).strict();
const state = z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/), name: z.string().trim().min(1).max(60), url: location.optional() }).strict();

export const livePrototypeSchema = z.object({
  clientRequestId: z.string().trim().min(1).max(160), taskId: z.string().min(1).max(200).optional(),
  prototypeId: z.string().regex(LIVE_ID).optional(), title: z.string().trim().min(1).max(120).optional(),
  dir: z.string().min(1).max(4096).optional(),
  files: z.array(z.object({ path: z.string().max(807).refine(name => Boolean(prototypeFileType(name, true))), text: z.string().max(MiB) }).strict()).min(1).max(LIVE_LIMITS.files).optional(),
  entry: entry.optional(), variants: z.array(variant).min(1).max(9).optional(), states: z.array(state).min(1).max(8).optional(),
  themes: z.union([z.tuple([z.literal("light")]), z.tuple([z.literal("light"), z.literal("dark")])]).optional(),
}).strict().superRefine((input, ctx) => {
  const check = (invalid: boolean, field: string, message: string) => {
    if (invalid) ctx.addIssue({ code: "custom", path: [field], message });
  };
  check(Boolean(input.dir) === Boolean(input.files), "files", "pass exactly one of dir or files");
  check(!input.prototypeId && !input.title, "title", "title is required on create");
  check(new Set(input.files?.map(file => file.path.toLowerCase())).size !== (input.files?.length ?? 0), "files", "duplicate file paths");
  check((input.files?.reduce((bytes, file) => bytes + Buffer.byteLength(file.text), 0) ?? 0) > LIVE_LIMITS.inlineBytes, "files", "inline files exceed 1 MiB");
  check(new Set(input.variants?.map(item => item.number)).size !== (input.variants?.length ?? 0), "variants", "duplicate variant numbers");
  check(new Set(input.states?.map(item => item.id)).size !== (input.states?.length ?? 0), "states", "duplicate state ids");
});

export type LiveInput = z.infer<typeof livePrototypeSchema>;
export const declarationSchema = z.object({
  title: z.string().min(1).max(120), entry, variants: z.array(variant).min(1).max(9),
  states: z.array(z.union([state, z.object({ id: z.literal("start") }).strict()])).min(1).max(8),
  themes: z.union([z.tuple([z.literal("light")]), z.tuple([z.literal("light"), z.literal("dark")])]),
}).strict();
export type Declaration = z.infer<typeof declarationSchema>;

export function declaration(input: LiveInput, previous?: Declaration): Declaration {
  const title = input.title ?? previous?.title;
  if (!title) throw new PrototypeError("title is required on create");
  const result: Declaration = {
    title, entry: input.entry ?? previous?.entry ?? "index.html",
    variants: input.variants ?? previous?.variants ?? [{ number: 1, name: "Prototype", description: title }],
    states: input.states ?? previous?.states ?? [{ id: "start" }],
    themes: input.themes ?? previous?.themes ?? ["light"],
  };
  if (result.variants.length * result.states.length * result.themes.length * 4 > LIVE_LIMITS.frames)
    throw new PrototypeError("declaration exceeds 96 frames");
  return result;
}
