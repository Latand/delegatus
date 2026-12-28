import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { structuredContent } from "@/lib/runtime/structuredContent";
import { resolveOwnerRunDirectory } from "./runDirectory";

// Include legacy UUID-only names in the answer boundary as well.
export const mentionsOwnerContext = (text: string) => /owner-context-[0-9a-f-]{36}\./i.test(text);

// The compact envelope commits to the exact structured input. Confirmation
// can still compare the recipient's digest after run cleanup.
export function ownerContextName(text: string) {
  const digest = Buffer.from(structuredContent(text, []).contentDigest, "hex").toString("base64url");
  return `owner-context-${randomUUID()}.${digest}.txt`;
}

export function ownerContextReference(operationId: string, text: string) {
  if (!(operationId.startsWith("relay-owner-") || operationId.startsWith("spawn_message_"))
    || !text.endsWith("\n</relay_context_file>")) return null;
  const match = /\n<relay_context_file>\n("[^\n]+")\n<\/relay_context_file>$/u.exec(text);
  if (!match) return null;
  let file: unknown;
  try { file = JSON.parse(match[1]!); } catch { return null; }
  if (typeof file !== "string") return null;
  const name = /^owner-context-[0-9a-f-]{36}\.([\w-]{43})\.txt$/u.exec(path.basename(file));
  const request = /\n<owner_request>\n[^\n]*\n<\/owner_request>\n/u.exec(text)?.[0];
  return name ? { file, request, directory: path.dirname(file), contentDigest: Buffer.from(name[1]!, "base64url").toString("hex") } : null;
}

export async function readOwnerContext(ref: NonNullable<ReturnType<typeof ownerContextReference>>) {
  const run = await resolveOwnerRunDirectory(ref.directory);
  if (ref.file !== path.join(run, path.basename(ref.file))) throw new Error("wrong owner run");
  const file = await fs.promises.open(ref.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    // Bound a corrupt file even after the relay's one MiB wire limit and
    // JSON escaping. Never send a partial window.
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024) throw new Error("invalid owner context");
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new Error("owner context size changed");
    const text = data.toString("utf8", 0, offset);
    const payload = structuredContent(text, []);
    if (!ref.request || !text.includes(ref.request) || payload.contentDigest !== ref.contentDigest) throw new Error("owner context changed");
    return { ...payload, text };
  } finally { await file.close(); }
}
