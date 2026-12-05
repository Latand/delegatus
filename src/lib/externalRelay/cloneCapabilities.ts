import fs from "node:fs";
import { createHash } from "node:crypto";
import { z } from "zod";
import { checkApiBase, readRelayJsonUrl, relayCall } from "./client";
import { cloneSendLimitsSchema, cloneSendRightsSchema, type CloneSendLimits, type CloneSendRights } from "./cloneMethods";
import { writeRelaySnapshot, type PairedRelay } from "./store";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { RELAY_PUBLICATION_KIND_FEATURE } from "./clonePublication";

const TTL = 60000;
const PUBLICATION_TTL = 300_000;
const descriptor = z.object({ features: z.array(z.string()).default([]), api_base: z.string(),
  limits: z.object({ clone_send: cloneSendLimitsSchema.optional() }).optional().catch(undefined) });
const rightsPage = z.object({ chats: z.array(z.object({ chat_id: z.number().int().safe().negative(),
  send_rights: cloneSendRightsSchema.nullish().catch(null) })).max(25), next_cursor: z.string().max(4096).nullable() });
const entrySchema = z.object({ identity: z.string(), attemptedAt: z.number(), fetchedAt: z.number(),
  limits: cloneSendLimitsSchema.nullable(), descriptorFeature: z.boolean().nullable().optional(), admissions: z.array(z.number()).max(6),
  publication: z.object({ startedAt: z.number().optional(), checkedAt: z.number(), supported: z.boolean() }).optional(),
  targets: z.record(z.string(), z.object({ attemptedAt: z.number(),
    chats: z.record(z.string(), cloneSendRightsSchema.nullable()).refine(c => Object.keys(c).length <= 100) })).refine(t => Object.keys(t).length <= 100),
});
type Entry = z.infer<typeof entrySchema>;
export const clonePairingIdentity = (r: PairedRelay) => createHash("sha256").update(JSON.stringify([r.id, r.origin, r.api_base, r.pairedAt, r.credential])).digest("hex");
export interface CloneCapabilities { limits: CloneSendLimits; rights: CloneSendRights | null }

/** Independent, hard-expiring rights and descriptor caches. Persist the page
 * admissions before HTTP so restarting cannot reset the six-page window. */
export class CloneCapabilitiesDirectory {
  readonly #entries = new Map<string, Entry>();
  readonly #flights = new Map<string, Promise<void>>();
  #writing = Promise.resolve();
  constructor(private readonly file: string, private readonly relays: () => PairedRelay[], private readonly now: () => number) {
    try {
      if (fs.statSync(file).size > 16 * 1024 * 1024) return;
      const data = z.array(entrySchema).max(100).parse(JSON.parse(fs.readFileSync(file, "utf8")));
      for (const entry of data) this.#entries.set(entry.identity, entry);
    } catch { /* No valid artifact means no file capability. */ }
  }
  private active(relay: PairedRelay) {
    // Pairing metadata may predate the relay's file-method descriptor. The
    // signed pairing and pinned API base authorize discovery; the live
    // descriptor itself decides whether clone methods are supported.
    const key = clonePairingIdentity(relay);
    return !relay.paused && this.relays().some(r => !r.paused && clonePairingIdentity(r) === key);
  }
  private persist() {
    const live = new Set(this.relays().slice(0, 100).map(clonePairingIdentity));
    for (const key of this.#entries.keys()) if (!live.has(key)) this.#entries.delete(key);
    // Evict the oldest target as the bounded artifact fills. Admissions and
    // descriptor evidence survive eviction; only rights need another read.
    while (Buffer.byteLength(JSON.stringify([...this.#entries.values()])) > 8 * 1024 * 1024) {
      const oldest = [...this.#entries.values()].flatMap(entry => Object.entries(entry.targets).map(([id, target]) => ({ entry, id, at: target.attemptedAt })))
        .sort((a, b) => a.at - b.at || a.entry.identity.localeCompare(b.entry.identity) || a.id.localeCompare(b.id))[0];
      if (!oldest) throw new Error("clone capability artifact exceeds its bound");
      delete oldest.entry.targets[oldest.id];
    }
    const pending = this.#writing.then(() => writeRelaySnapshot(this.file, [...this.#entries.values()]));
    this.#writing = pending.catch(() => {});
    return pending;
  }
  peek(relay: PairedRelay, targetId: string, chatId: string): CloneCapabilities | null {
    if (!this.active(relay)) return null;
    const entry = this.#entries.get(clonePairingIdentity(relay));
    if (!entry?.limits || this.now() - entry.fetchedAt >= TTL || entry.fetchedAt > this.now()) return null;
    const rights = entry.targets[targetId]?.chats[chatId];
    const time = rights ? Date.parse(rights.read_at) : 0;
    return { limits: entry.limits, rights: rights && time <= this.now() && this.now() - time < TTL ? rights : null };
  }
  descriptorHasNoFileMethods(relay: PairedRelay): boolean {
    if (!this.active(relay)) return false;
    const entry = this.#entries.get(clonePairingIdentity(relay));
    return entry?.descriptorFeature === false && this.now() - entry.fetchedAt < TTL && entry.fetchedAt <= this.now();
  }
  supportsPublicationKind(relay: PairedRelay): boolean {
    if (!this.active(relay)) return false;
    const publication = this.#entries.get(clonePairingIdentity(relay))?.publication;
    return publication?.supported === true && publication.checkedAt <= this.now() && this.now() - publication.checkedAt < PUBLICATION_TTL;
  }
  async recordPublicationDescriptor(relay: PairedRelay, startedAt: number, descriptor?: { api_base: string; features?: string[] }): Promise<void> {
    if (!this.active(relay)) return;
    const entry = this.entry(clonePairingIdentity(relay));
    if (entry && this.recordPublication(entry, relay, startedAt, descriptor)) await this.persist();
  }
  private recordPublication(entry: Entry, relay: PairedRelay, startedAt: number, descriptor?: { api_base: string; features?: string[] }) {
    const previous = entry.publication;
    const supported = descriptor?.api_base === relay.api_base && descriptor.features?.includes(RELAY_PUBLICATION_KIND_FEATURE) === true;
    if (previous) {
      // The poller and the file lookup can finish out of order. When their
      // timestamps tie, treat withdrawal or missing evidence conservatively.
      const priorStart = previous.startedAt ?? previous.checkedAt;
      if (startedAt < priorStart || (startedAt === priorStart && !previous.supported && supported)) return false;
    }
    entry.publication = { startedAt, checkedAt: this.now(), supported };
    return true;
  }
  invalidate(relay: PairedRelay, targetId: string) {
    const entry = this.#entries.get(clonePairingIdentity(relay));
    const target = entry?.targets[targetId];
    if (!target) return;
    target.chats = {};
    void this.persist().catch(() => {});
  }
  async refresh(relay: PairedRelay, targetId: string, { descriptorOnly = false } = {}): Promise<void> {
    if (!this.active(relay)) return;
    const key = clonePairingIdentity(relay), held = this.#flights.get(key);
    if (held) { await held; return this.refresh(relay, targetId, { descriptorOnly }); }
    const work = withViewerOperation("external-relay.clone-directory", () => this.fetch(relay, targetId, key, descriptorOnly));
    this.#flights.set(key, work);
    try { await work; } finally { if (this.#flights.get(key) === work) this.#flights.delete(key); }
  }
  private entry(key: string) {
    let entry = this.#entries.get(key);
    if (!entry) {
      const live = new Set(this.relays().map(clonePairingIdentity));
      for (const previous of this.#entries.keys()) if (!live.has(previous)) this.#entries.delete(previous);
      if (this.#entries.size >= 100) return;
      entry = { identity: key, attemptedAt: 0, fetchedAt: 0, limits: null, descriptorFeature: null, admissions: [], targets: {} };
      this.#entries.set(key, entry);
    }
    return entry;
  }
  private async fetch(relay: PairedRelay, targetId: string, key: string, descriptorOnly: boolean) {
    const now = this.now(), entry = this.entry(key);
    if (!entry) return;
    const authorize = () => { if (!this.active(relay) || clonePairingIdentity(relay) !== key) throw new Error("pairing changed"); };
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 25000);
    try {
      if (now - entry.attemptedAt >= TTL) {
        entry.attemptedAt = now; entry.limits = null; entry.descriptorFeature = null;
        await this.persist();
        let raw: z.infer<typeof descriptor>;
        try {
          raw = descriptor.parse(await readRelayJsonUrl(`${relay.origin}/.well-known/delegatus-relay.json`, { signal: controller.signal }));
          authorize(); checkApiBase(relay.origin, raw.api_base);
        } catch (error) {
          if (this.active(relay) && this.recordPublication(entry, relay, now)) await this.persist();
          throw error;
        }
        this.recordPublication(entry, relay, now, raw);
        if (raw.api_base === relay.api_base) {
          entry.descriptorFeature = raw.features.includes("clone_send_methods");
          entry.fetchedAt = this.now();
          entry.limits = entry.descriptorFeature ? raw.limits?.clone_send ?? null : null;
        }
        await this.persist();
        if (raw.api_base !== relay.api_base) return;
      }
      if (descriptorOnly || !entry.limits || this.now() - entry.fetchedAt >= TTL) return;
      if (entry.targets[targetId] && this.now() - entry.targets[targetId].attemptedAt < TTL) return;
      if (!entry.targets[targetId] && Object.keys(entry.targets).length >= 100) {
        const oldest = Object.keys(entry.targets).sort((a, b) => entry!.targets[a].attemptedAt - entry!.targets[b].attemptedAt || a.localeCompare(b))[0];
        delete entry.targets[oldest];
      }
      const target = { attemptedAt: this.now(), chats: {} as Record<string, CloneSendRights | null> };
      entry.targets[targetId] = target; await this.persist();
      let cursor: string | null = null;
      const seen = new Set<string>();
      do {
        authorize();
        entry.admissions = entry.admissions.filter(t => this.now() - t < TTL);
        if (entry.admissions.length >= 6) break;
        entry.admissions.push(this.now()); await this.persist();
        const response = await relayCall(relay.api_base, `/targets/${encodeURIComponent(targetId)}/chats?include=rights&limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
          "GET", undefined, relay.credential, { signal: controller.signal, timeoutMs: 0, maxBytes: 1024 * 1024, beforeSend: authorize });
        authorize();
        const page = rightsPage.parse(response.body);
        for (const chat of page.chats) target.chats[String(chat.chat_id)] = chat.send_rights ?? null;
        cursor = page.next_cursor;
        if (cursor && seen.has(cursor)) break;
        if (cursor) seen.add(cursor);
      } while (cursor && Object.keys(target.chats).length < 100);
      authorize(); await this.persist();
    } catch {
      console.info('[relay clone-capabilities] {"outcome":"unavailable"}');
    } finally { clearTimeout(timer); }
  }
}
