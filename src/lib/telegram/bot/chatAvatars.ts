import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { ensureTelegramStateDir } from "../sessionStore";

import type { ChatPhotoRead } from "./service";

/**
 * Chat avatars for the report-group picker (`SeatReports`): each chat's small
 * Telegram photo, read through the bot on the server and kept on disk under
 * `<state>/telegram/avatars`, so the browser loads an image from this Viewer
 * and never sees the bot token or Telegram's file URL.
 *
 * One cache per process ({@link chatAvatarCache}) owns the directory. Bounds:
 * one photo is at most {@link AVATAR_MAX_BYTES}; the directory holds at most
 * {@link AVATAR_CACHE_MAX_ENTRIES} entries and {@link AVATAR_CACHE_MAX_BYTES}
 * of photos, and a write evicts expired entries first, then the oldest. An
 * entry lives {@link AVATAR_TTL_MS}; a chat without a photo is remembered the
 * same way so the picker does not ask Telegram on every open. A transient
 * failure is never written: it is held in memory for
 * {@link AVATAR_FAILURE_BACKOFF_MS} and answered as the placeholder.
 */

export const AVATAR_TTL_MS = 24 * 60 * 60 * 1000;
export const AVATAR_FAILURE_BACKOFF_MS = 5 * 60 * 1000;
export const AVATAR_MAX_BYTES = 256 * 1024;
export const AVATAR_CACHE_MAX_ENTRIES = 256;
export const AVATAR_CACHE_MAX_BYTES = 8 * 1024 * 1024;
/** How long the browser keeps a placeholder answer at most. */
export const AVATAR_PLACEHOLDER_MAX_AGE_SECONDS = 60 * 60;

export type ChatAvatarAnswer =
  | { kind: "photo"; bytes: Uint8Array; contentType: string; etag: string; maxAgeSeconds: number; source: "cache" | "telegram" }
  | { kind: "placeholder"; reason: "unknown" | "none" | "failed"; maxAgeSeconds: number };

export interface ChatAvatarPorts {
  /** The numeric id of a chat the Viewer knows, or null. */
  knownChatId(reference: string): string | null;
  chatPhoto(chatId: string, options: { maxBytes: number; signal?: AbortSignal }): Promise<ChatPhotoRead>;
  /** The cache directory's parent; created owner-only on first write. */
  directory(): string | null;
  now(): number;
}

type Meta = { version: 1; kind: "photo" | "none"; fetchedAt: number; contentType?: string; etag?: string; size?: number };

/** The image types Telegram serves for chat photos, by their first bytes. */
export function sniffImageType(bytes: Uint8Array): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF" && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") return "image/webp";
  return null;
}

const entryName = (chatId: string) => createHash("sha256").update(`chat-avatar:${chatId}`).digest("hex").slice(0, 32);
const ENTRY = /^[0-9a-f]{32}\.json$/;

function readMeta(value: unknown): Meta | null {
  if (!value || typeof value !== "object") return null;
  const meta = value as Partial<Meta>;
  if (meta.version !== 1 || (meta.kind !== "photo" && meta.kind !== "none") || typeof meta.fetchedAt !== "number" || !Number.isFinite(meta.fetchedAt)) return null;
  if (meta.kind === "photo" && (typeof meta.contentType !== "string" || typeof meta.etag !== "string" || typeof meta.size !== "number")) return null;
  return meta as Meta;
}

async function writeAtomic(file: string, data: Uint8Array | string): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, data, { mode: 0o600, flag: "wx" });
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export class ChatAvatarCache {
  readonly #inflight = new Map<string, Promise<ChatAvatarAnswer>>();
  readonly #failedUntil = new Map<string, number>();

  constructor(private readonly ports: ChatAvatarPorts) {}

  async read(reference: string, signal?: AbortSignal): Promise<ChatAvatarAnswer> {
    const chatId = reference.trim() && reference.length <= 128 ? this.ports.knownChatId(reference) : null;
    if (!chatId) return { kind: "placeholder", reason: "unknown", maxAgeSeconds: 0 };
    const pending = this.#inflight.get(chatId);
    if (pending) return pending;
    const work = this.#read(chatId, signal).finally(() => this.#inflight.delete(chatId));
    this.#inflight.set(chatId, work);
    return work;
  }

  async #directory(create: boolean): Promise<string | null> {
    const parent = this.ports.directory();
    if (!parent) return null;
    const directory = path.join(parent, "avatars");
    try {
      const stat = await fs.lstat(directory);
      return stat.isDirectory() && !stat.isSymbolicLink() ? directory : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !create) return null;
      await fs.mkdir(directory, { mode: 0o700 }).catch((made: NodeJS.ErrnoException) => { if (made.code !== "EEXIST") throw made; });
      return directory;
    }
  }

  async #cached(chatId: string, now: number): Promise<ChatAvatarAnswer | null> {
    const directory = await this.#directory(false);
    if (!directory) return null;
    const name = entryName(chatId);
    let meta: Meta | null;
    try { meta = readMeta(JSON.parse(await fs.readFile(path.join(directory, `${name}.json`), "utf8"))); } catch { return null; }
    if (!meta || meta.fetchedAt > now || now - meta.fetchedAt >= AVATAR_TTL_MS) return null;
    const remaining = Math.max(1, Math.floor((meta.fetchedAt + AVATAR_TTL_MS - now) / 1000));
    if (meta.kind === "none") return { kind: "placeholder", reason: "none", maxAgeSeconds: Math.min(remaining, AVATAR_PLACEHOLDER_MAX_AGE_SECONDS) };
    let bytes: Uint8Array;
    try { bytes = new Uint8Array(await fs.readFile(path.join(directory, `${name}.bin`))); } catch { return null; }
    /* A torn or replaced file is a miss, never served. */
    if (bytes.byteLength !== meta.size || createHash("sha256").update(bytes).digest("hex").slice(0, 32) !== meta.etag) return null;
    return { kind: "photo", bytes, contentType: meta.contentType!, etag: meta.etag!, maxAgeSeconds: remaining, source: "cache" };
  }

  async #read(chatId: string, signal?: AbortSignal): Promise<ChatAvatarAnswer> {
    const now = this.ports.now();
    const cached = await this.#cached(chatId, now).catch(() => null);
    if (cached) return cached;
    const held = this.#failedUntil.get(chatId);
    if (held !== undefined && held > now) return { kind: "placeholder", reason: "failed", maxAgeSeconds: 0 };
    this.#failedUntil.delete(chatId);
    let photo: ChatPhotoRead;
    try {
      photo = await this.ports.chatPhoto(chatId, { maxBytes: AVATAR_MAX_BYTES, signal });
    } catch {
      photo = { kind: "failed" };
    }
    if (photo.kind === "failed") {
      this.#holdFailure(chatId, now);
      return { kind: "placeholder", reason: "failed", maxAgeSeconds: 0 };
    }
    const contentType = photo.kind === "photo" ? sniffImageType(photo.bytes) : null;
    if (photo.kind === "photo" && contentType && photo.bytes.byteLength <= AVATAR_MAX_BYTES) {
      const etag = createHash("sha256").update(photo.bytes).digest("hex").slice(0, 32);
      await this.#store(chatId, { version: 1, kind: "photo", fetchedAt: now, contentType, etag, size: photo.bytes.byteLength }, photo.bytes).catch(() => {});
      return { kind: "photo", bytes: photo.bytes, contentType, etag, maxAgeSeconds: Math.floor(AVATAR_TTL_MS / 1000), source: "telegram" };
    }
    /* No photo, or bytes that are not an image this route serves. */
    await this.#store(chatId, { version: 1, kind: "none", fetchedAt: now }, null).catch(() => {});
    return { kind: "placeholder", reason: "none", maxAgeSeconds: AVATAR_PLACEHOLDER_MAX_AGE_SECONDS };
  }

  #holdFailure(chatId: string, now: number): void {
    for (const [key, until] of this.#failedUntil) if (until <= now) this.#failedUntil.delete(key);
    /* Bounded like the disk: the oldest hold gives way. */
    while (this.#failedUntil.size >= AVATAR_CACHE_MAX_ENTRIES) this.#failedUntil.delete(this.#failedUntil.keys().next().value!);
    this.#failedUntil.set(chatId, now + AVATAR_FAILURE_BACKOFF_MS);
  }

  async #store(chatId: string, meta: Meta, bytes: Uint8Array | null): Promise<void> {
    const directory = await this.#directory(true);
    if (!directory) return;
    const name = entryName(chatId);
    if (bytes) await writeAtomic(path.join(directory, `${name}.bin`), bytes);
    else await fs.rm(path.join(directory, `${name}.bin`), { force: true });
    /* The meta lands last: a reader that sees it finds the bytes it names. */
    await writeAtomic(path.join(directory, `${name}.json`), JSON.stringify(meta));
    await this.#evict(directory, meta.fetchedAt);
  }

  async #evict(directory: string, now: number): Promise<void> {
    const entries: Array<{ name: string; fetchedAt: number; size: number }> = [];
    for (const file of await fs.readdir(directory)) {
      if (file.endsWith(".tmp")) {
        /* A temporary file older than a minute was left by a crash. */
        const stat = await fs.stat(path.join(directory, file)).catch(() => null);
        if (stat && now - stat.mtimeMs > 60_000) await fs.rm(path.join(directory, file), { force: true }).catch(() => {});
        continue;
      }
      if (!ENTRY.test(file)) continue;
      const name = file.slice(0, -5);
      let meta: Meta | null = null;
      try { meta = readMeta(JSON.parse(await fs.readFile(path.join(directory, file), "utf8"))); } catch { /* unreadable: evicted below */ }
      entries.push({ name, fetchedAt: meta && meta.fetchedAt <= now && now - meta.fetchedAt < AVATAR_TTL_MS ? meta.fetchedAt : -Infinity, size: meta?.kind === "photo" ? meta.size ?? 0 : 0 });
    }
    entries.sort((a, b) => a.fetchedAt - b.fetchedAt);
    let count = entries.length;
    let bytes = entries.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of entries) {
      if (entry.fetchedAt !== -Infinity && count <= AVATAR_CACHE_MAX_ENTRIES && bytes <= AVATAR_CACHE_MAX_BYTES) break;
      await fs.rm(path.join(directory, `${entry.name}.json`), { force: true });
      await fs.rm(path.join(directory, `${entry.name}.bin`), { force: true });
      count -= 1;
      bytes -= entry.size;
    }
  }
}

const host = globalThis as typeof globalThis & { __llvChatAvatarCache?: ChatAvatarCache };

/** The process's one cache, over the Telegram bot service. */
export async function chatAvatarCache(): Promise<ChatAvatarCache> {
  if (host.__llvChatAvatarCache) return host.__llvChatAvatarCache;
  const { telegramBotService } = await import("./service");
  return host.__llvChatAvatarCache ??= new ChatAvatarCache({
    knownChatId: (reference) => telegramBotService().knownChatId(reference),
    chatPhoto: (chatId, options) => telegramBotService().chatPhoto(chatId, options),
    directory: () => ensureTelegramStateDir(true),
    now: () => Date.now(),
  });
}

/** Tests only; `null` drops the installed cache. */
export function setChatAvatarCacheForTests(cache: ChatAvatarCache | null): void {
  if (cache) host.__llvChatAvatarCache = cache;
  else delete host.__llvChatAvatarCache;
}
