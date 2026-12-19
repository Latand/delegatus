import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { lexicalAllowedRoots, openAdmitted, prototypeSources, realAllowedRoots, resolveLocal, underRoot } from "@/lib/artifact/localFile";
import { SNIFF_BYTES, sniffAgrees } from "@/lib/artifact/serve";
import { PrototypeError } from "@/lib/prototypeReview/input";
import { LIVE_LIMITS, prototypeFileType, type LiveInput } from "./input";

export interface ListedFile { digest: string; bytes: number; type: string }
export type Manifest = Record<string, ListedFile>;
export interface PrototypeWarning { file: string; line: number; message: string }

function agrees(type: string, data: Buffer): boolean {
  const head = data.subarray(0, SNIFF_BYTES);
  const marker = head.subarray(0, 4).toString("latin1");
  switch (type) {
    case "image/x-icon": return head.length >= 6 && head.readUInt32LE() === 0x00010000;
    case "font/woff": return marker === "wOFF";
    case "font/woff2": return marker === "wOF2";
    case "font/ttf": return marker === "\x00\x01\x00\x00" || marker === "true";
    case "font/otf": return marker === "OTTO";
    case "video/mp4": return head.subarray(4, 8).toString("latin1") === "ftyp";
    case "video/webm": return marker === "\x1a\x45\xdf\xa3";
    default: return sniffAgrees(type, head);
  }
}

function inspect(file: string, data: Buffer, type: string, warnings: PrototypeWarning[]) {
  if (!/^(?:text\/|image\/svg)/.test(type)) return;
  const source = data.toString("utf8");
  const checks = [
    [/(?:\b(?:src|href|action)\s*=\s*["']?|\burl\(\s*["']?|\bfetch\(\s*["'])\/(?!\/)/i, "Use a relative URL for prototype files."],
    [/(?:\b(?:src|href|action)\s*=\s*["']|\burl\(\s*["']?|\bfetch\(\s*["'])(?:https?:)?\/\//i, "The sandbox blocks links to other sites as resources."],
    [/\b(?:localStorage|sessionStorage|indexedDB|document\.cookie)\b/, "Storage is unavailable in the opaque-origin sandbox."],
  ] as const;
  for (const [pattern, message] of checks) {
    const index = source.search(pattern);
    if (index >= 0) warnings.push({ file, line: source.slice(0, index).split("\n").length, message });
  }
}

/** Copy one descriptor at a time into owned staging. No source path survives publication. */
export async function collectSource(input: LiveInput, staging: string, previous: { directory: string; files: Manifest } | null,
  signal?: AbortSignal): Promise<{ files: Manifest; warnings: PrototypeWarning[] }> {
  const files: Manifest = Object.create(null);
  const warnings: PrototypeWarning[] = [];
  const names = new Set<string>();
  let total = 0;
  const checkSize = (size: number) => {
    if (size > LIVE_LIMITS.fileBytes || total + size > LIVE_LIMITS.revisionBytes)
      throw new PrototypeError("prototype exceeds 8 MiB per file or 32 MiB per revision", 413);
  };
  const save = async (name: string, data: Buffer) => {
    signal?.throwIfAborted();
    const type = prototypeFileType(name, Boolean(input.files));
    if (!type || names.has(name.toLowerCase())) throw new PrototypeError("invalid or duplicate prototype file path");
    if (names.size >= LIVE_LIMITS.files) throw new PrototypeError("prototype exceeds 400 files", 413);
    checkSize(data.length);
    if (!agrees(type, data)) throw new PrototypeError("prototype file content does not match its extension", 415);
    names.add(name.toLowerCase());
    total += data.length;
    const digest = createHash("sha256").update(data).digest("hex");
    const place = path.join(staging, name);
    await fs.mkdir(path.dirname(place), { recursive: true, mode: 0o700 });
    if (previous?.files[name]?.digest === digest) await fs.link(path.join(previous.directory, name), place);
    else await fs.writeFile(place, data, { mode: 0o400, flag: "wx", flush: true });
    files[name] = { digest, bytes: data.length, type };
    inspect(name, data, type, warnings);
  };

  if (input.files) {
    for (const { path: name, text } of [...input.files].sort((a, b) => a.path.localeCompare(b.path))) await save(name, Buffer.from(text));
  } else {
    const raw = input.dir!;
    if (raw.split(/[\\/]/).includes("..")) throw new PrototypeError("prototype folder cannot contain a parent segment");
    const root = resolveLocal(raw);
    const lexical = lexicalAllowedRoots();
    const resolved = await realAllowedRoots();
    const allowed = prototypeSources(lexical);
    const allowedReal = prototypeSources(resolved);
    if (path.basename(root).startsWith(".") || !allowed(root)) throw new PrototypeError("prototype folder is outside the allowed roots", 403);
    const realRoot = await fs.realpath(root);
    // Allow a platform alias above an admitted root. A link at the chosen
    // folder or below the admitted root never passes.
    const anchors = [...lexical.projects, ...lexical.evidenceReports].filter(candidate => underRoot(root, candidate)).sort((a, b) => b.length - a.length);
    const anchor = anchors[0]!;
    if ((await fs.lstat(anchor)).isSymbolicLink() || realRoot !== path.join(await fs.realpath(anchor), path.relative(anchor, root))
      || (await fs.lstat(root)).isSymbolicLink() || !allowedReal(realRoot))
      throw new PrototypeError("prototype folders must stay in the allowed roots without symbolic links", 403);
    let entries = 0;
    const walk = async (directory: string, parts: string[]) => {
      if (await fs.realpath(directory) !== directory) throw new PrototypeError("prototype source was replaced by a link", 403);
      for await (const item of await fs.opendir(directory)) {
        signal?.throwIfAborted();
        const relative = [...parts, item.name];
        const candidate = path.join(directory, item.name);
        if (++entries > LIVE_LIMITS.files * 8) throw new PrototypeError("prototype contains too many entries", 413);
        if (relative.length > 8 || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/.test(item.name)
          || !allowed(path.join(root, ...relative)) || !allowedReal(candidate))
          throw new PrototypeError("invalid or private prototype file path", 403);
        if (item.isDirectory()) { await walk(candidate, relative); continue; }
        if (!item.isFile()) throw new PrototypeError("prototype folders must contain regular files only", 403);
        if (!prototypeFileType(relative.join("/"))) throw new PrototypeError("unsupported prototype extension", 415);
        const handle = await openAdmitted(candidate);
        try {
          const info = await handle.stat();
          if (!info.isFile()) throw new PrototypeError("prototype folders must contain regular files only", 403);
          checkSize(info.size);
          // Read at most the admitted size plus one, even if the source grows.
          const data = Buffer.alloc(info.size + 1);
          let offset = 0;
          while (offset < data.length) {
            const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
          }
          const end = await handle.stat();
          if (offset !== info.size || end.mtimeMs !== info.mtimeMs || end.ctimeMs !== info.ctimeMs)
            throw new PrototypeError("prototype source changed while it was copied", 409);
          await save(relative.join("/"), data.subarray(0, offset));
        } finally { await handle.close(); }
      }
    };
    await walk(realRoot, []);
  }
  if (!Object.keys(files).length) throw new PrototypeError("prototype has no files");
  return { files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))),
    warnings: warnings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line).slice(0, 40) };
}
