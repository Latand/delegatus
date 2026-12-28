import { createHash } from "node:crypto";
import fs from "node:fs";
import { z } from "zod";
import { statePath } from "@/lib/configDir";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { ExternalRelayError, relayCall } from "./client";
import { knownRelay } from "./knownRelays";
import { readRelayStore, readRelayStoreAsync, writeRelaySnapshot, type PairedRelay } from "./store";
import { clonePairingIdentity, CloneCapabilitiesDirectory, type CloneCapabilities } from "./cloneCapabilities";

const chatSchema = z.object({ chat_id: z.number().int().safe().negative(), title: z.string().max(1024) });
const targetSchema = z.object({ target_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), name: z.string().max(1024), active: z.boolean(),
  chats: z.array(chatSchema).max(1000), chats_next_cursor: z.string().max(4096).nullable().optional() });
const targetsSchema = z.array(targetSchema).max(100).refine(targets => new Set(targets.map(t => t.target_id)).size === targets.length);
const snapshotSchema = z.object({ relayId: z.string(), apiBase: z.string(), pairedAt: z.string(), fetchedAt: z.number().finite(),
  supported: z.boolean(), targets: targetsSchema }).refine(s => s.targets.every(t => t.chats.length <= 100)
    && s.targets.reduce((sum, t) => sum + t.chats.length, 0) <= 1000);
type Snapshot = z.infer<typeof snapshotSchema>;
const entrySchema = z.object({ relayId: z.string(), apiBase: z.string(), pairedAt: z.string(), attemptedAt: z.number().finite(),
  snapshot: snapshotSchema.nullable() });
type Entry = z.infer<typeof entrySchema>;
export interface CloneRoutePreference { relayId: string; targetId: string }
export interface CloneRouteOptions { discoverFileCapabilities?: boolean; preferred?: CloneRoutePreference; choice?: string }
export interface CloneRoute { id: string; relay: PairedRelay; targetId: string; chatId: string; name: string;
  preferred?: CloneRoutePreference; privateChat?: boolean;
  methodsFeature?: boolean; send?: CloneCapabilities | null; verifiedNoFileMethods?: boolean }
export function isCloneOwnerChat({ relay, chatId, privateChat }: CloneRoute): boolean {
  return privateChat === true && relay.owner.namespace === "telegram" && relay.owner.id === chatId;
}
export function cloneSenderIdentity({ relay, targetId }: Pick<CloneRoute, "relay" | "targetId">): string {
  return `clone:${targetId}:${clonePairingIdentity(relay)}`;
}
/** Stable across restarts. Keep target ids and pairing fingerprints out of chat views. */
export const cloneChoice = (senderId: string) => `clone:${createHash("sha256").update(senderId).digest("hex")}`;
export const cloneRouteId = (relayId: string, targetId: string) => `clone:${relayId}:${targetId}`;
export interface DiscoveredCloneChat { chatId: string; title: string }
export interface CloneDirectoryPorts { file: string; relays(): PairedRelay[]; readRelays?(): Promise<PairedRelay[]>; now(): number; origin: string }
const same = (entry: Pick<Entry, "relayId" | "apiBase" | "pairedAt">, relay: PairedRelay) =>
  entry.relayId === relay.id && entry.apiBase === relay.api_base && entry.pairedAt === relay.pairedAt;
const SOFT_TTL = 15 * 60000, MIN_FETCH_INTERVAL = 60000;

/** One bounded artifact, no timers. A failed fetch's admission survives a
 * process restart, just like a successful snapshot does. */
export class CloneDirectory {
  readonly #capabilities: CloneCapabilitiesDirectory;
  readonly #entries = new Map<string, Entry>();
  #pendingEntries: Entry[] = [];
  readonly #flights = new Map<string, Promise<void>>();
  readonly #maps = new WeakMap<Snapshot, Map<string, Snapshot["targets"]>>();
  #writing = Promise.resolve();
  #authorityRelays: PairedRelay[] = [];
  constructor(private readonly ports: CloneDirectoryPorts) {
    this.#capabilities = new CloneCapabilitiesDirectory(`${ports.file}.send.json`, () => this.relays(), ports.now);
    try {
      if (fs.statSync(ports.file).size > 128 * 1024 * 1024) return;
      const parsed = z.object({ v: z.literal(1), entries: z.array(entrySchema).max(100) }).parse(JSON.parse(fs.readFileSync(ports.file, "utf8")));
      this.#pendingEntries = parsed.entries;
    } catch { /* Missing or invalid artifacts provide no coverage. */ }
  }
  private relays() { return this.#authorityRelays.filter(relay => !relay.paused && relay.origin === this.ports.origin); }
  private async refreshAuthority(): Promise<PairedRelay[]> {
    const records = this.ports.readRelays ? await this.ports.readRelays() : this.ports.relays();
    this.#authorityRelays = records.filter(relay => relay.origin === this.ports.origin).slice(0, 100);
    for (const entry of this.#pendingEntries) {
      const relay = this.#authorityRelays.find(candidate => !candidate.paused && same(entry, candidate));
      if (relay && (!entry.snapshot || same(entry.snapshot, relay))) this.#entries.set(entry.relayId, entry);
    }
    this.#pendingEntries = [];
    for (const [id, entry] of this.#entries) {
      const relay = this.#authorityRelays.find(candidate => !candidate.paused && same(entry, candidate));
      if (!relay || (entry.snapshot && !same(entry.snapshot, relay))) this.#entries.delete(id);
    }
    return this.#authorityRelays.filter(relay => !relay.paused);
  }
  async refreshAuthoritySnapshot(): Promise<void> { await this.refreshAuthority(); }
  async recordPublicationDescriptor(relay: PairedRelay, startedAt: number, descriptor?: { api_base: string; features?: string[] }): Promise<void> {
    if (relay.origin !== this.ports.origin || relay.owner.namespace !== "telegram" || relay.paused) return;
    await this.refreshAuthority();
    await this.#capabilities.recordPublicationDescriptor(relay, startedAt, descriptor);
  }
  supportsPublicationKind(route: CloneRoute): boolean {
    return isCloneOwnerChat(route) && this.#capabilities.supportsPublicationKind(route.relay);
  }
  private persist() {
    const relays = this.relays();
    for (const [id, entry] of this.#entries) if (!relays.some(r => same(entry, r))) this.#entries.delete(id);
    const pending = this.#writing.then(() => writeRelaySnapshot(this.ports.file, { v: 1, entries: [...this.#entries.values()] }));
    this.#writing = pending.catch(() => {});
    return pending;
  }
  private snapshot(relay: PairedRelay) {
    const entry = this.#entries.get(relay.id);
    return entry && same(entry, relay) ? entry.snapshot : null;
  }
  private refresh(relay: PairedRelay): Promise<void> {
    const held = this.#flights.get(relay.id);
    if (held) return held;
    const old = this.#entries.get(relay.id), now = this.ports.now();
    if (old && same(old, relay) && now - old.attemptedAt < MIN_FETCH_INTERVAL) return Promise.resolve();
    const entry: Entry = { relayId: relay.id, apiBase: relay.api_base, pairedAt: relay.pairedAt,
      attemptedAt: now, snapshot: old && same(old, relay) ? old.snapshot : null };
    this.#entries.set(relay.id, entry);
    const work = withViewerOperation("external-relay.clone-directory", async () => {
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 5000);
      let outcome = "failed", status: number | null = null;
      const request = (route: string) => relayCall(relay.api_base, route, "GET", undefined, relay.credential,
        { timeoutMs: 0, signal: controller.signal, maxBytes: 1024 * 1024,
          onResponseStatus: value => { status = value; },
          beforeSend: () => { if (!this.relays().some(r => same(entry, r) && r.credential === relay.credential)) throw new Error("pairing changed"); } });
      try {
        // Admission is durable before HTTP, including across a restart.
        await this.persist();
        let targets: Snapshot["targets"] = [], supported = false;
        try {
          const answer = await request("/targets?include=chats");
          const parsed = z.object({ targets: targetsSchema }).safeParse(answer.body);
          supported = answer.status === 200 && parsed.success;
          if (supported && parsed.success) targets = parsed.data.targets;
        } catch (error) { if (!(error instanceof ExternalRelayError && error.status === 400)) throw error; }
        let total = 0;
        for (const target of targets) {
          target.chats = target.chats.slice(0, Math.min(100, 1000 - total));
          const seen = new Set<string>();
          while (target.chats_next_cursor && target.chats.length < 100 && total + target.chats.length < 1000) {
            const cursor = target.chats_next_cursor;
            if (seen.has(cursor) || seen.size >= 100) break;
            seen.add(cursor);
            const page = await request(`/targets/${encodeURIComponent(target.target_id)}/chats?cursor=${encodeURIComponent(cursor)}&limit=100`);
            const parsed = z.object({ chats: z.array(chatSchema).max(100), next_cursor: z.string().max(4096).nullable() }).parse(page.body);
            target.chats.push(...parsed.chats.slice(0, Math.min(100 - target.chats.length, 1000 - total - target.chats.length)));
            target.chats_next_cursor = parsed.next_cursor;
          }
          total += target.chats.length;
          target.chats_next_cursor = null;
        }
        if (this.relays().some(r => same(entry, r) && r.credential === relay.credential) && this.#entries.get(relay.id) === entry) {
          entry.snapshot = { relayId: relay.id, apiBase: relay.api_base, pairedAt: relay.pairedAt, fetchedAt: this.ports.now(), supported, targets };
          await this.persist();
        }
        outcome = supported ? "supported" : "unsupported";
      } catch { /* Preserve the last validated artifact on transport failure. */ }
      finally {
        clearTimeout(timer);
        console.info(`[relay clone-directory] ${JSON.stringify({ outcome, status, elapsedMs: Math.max(0, this.ports.now() - now) })}`);
      }
    });
    this.#flights.set(relay.id, work);
    void work.finally(() => { if (this.#flights.get(relay.id) === work) this.#flights.delete(relay.id); });
    return work;
  }
  private schedule(relay: PairedRelay) {
    const snapshot = this.snapshot(relay);
    if (!snapshot || this.ports.now() - snapshot.fetchedAt >= SOFT_TTL) void this.refresh(relay);
    return snapshot;
  }
  private chatMap(snapshot: Snapshot) {
    let map = this.#maps.get(snapshot);
    if (map) return map;
    map = new Map<string, Snapshot["targets"]>();
    for (const target of snapshot.targets) for (const chat of target.chats) {
      const id = String(chat.chat_id);
      const targets = map.get(id);
      if (!targets) map.set(id, [target]);
      else if (targets.at(-1) !== target) targets.push(target);
    }
    this.#maps.set(snapshot, map);
    return map;
  }
  private *groupTargets(chatId: string, refresh: boolean, automatic: boolean) {
    for (const relay of this.relays()) {
      const snapshot = refresh ? this.schedule(relay) : this.snapshot(relay);
      if (!snapshot?.supported) continue;
      const targets = this.chatMap(snapshot).get(chatId);
      // Automatic routing still skips an ambiguous pairing, even when one binding is disabled.
      if (!targets || (automatic && targets.length !== 1)) continue;
      for (const target of targets) {
        if (target.active && relay.targets.some(t => t.id === target.target_id && t.enabled))
          yield { relay, target, privateChat: false };
      }
    }
  }
  groupRoutes(chatId: string): CloneRoute[] {
    return Array.from(this.groupTargets(chatId, true, false), covered =>
      this.routeFromCoverage(covered, chatId, { relayId: covered.relay.id, targetId: covered.target.target_id }));
  }
  private coveredTarget(chatId: string, refresh: boolean, preferred?: CloneRoutePreference, choice?: string) {
    if (!/^-?[1-9]\d*$/.test(chatId) || !Number.isSafeInteger(Number(chatId))) return null;
    if (!chatId.startsWith("-")) {
      if (choice) return null;
      const relays = this.relays();
      for (const relay of this.privateRelays(relays, chatId, preferred)) {
        const snapshot = refresh ? this.schedule(relay) : this.snapshot(relay);
        if (!snapshot?.supported) continue;
        // Target refresh rewrites binding order. Use the lowest eligible ID.
        let target: Snapshot["targets"][number] | undefined;
        for (const binding of relay.targets) {
          if (!binding.enabled || (preferred ? binding.id !== preferred.targetId : binding.answered_by !== "install")) continue;
          if (!target || binding.id < target.target_id) {
            target = snapshot.targets.find(t => t.target_id === binding.id && t.active) ?? target;
          }
        }
        if (target) return { relay, target, privateChat: true };
      }
      return null;
    }
    for (const covered of this.groupTargets(chatId, refresh, !preferred && !choice)) {
      const { relay, target } = covered;
      if (preferred && (relay.id !== preferred.relayId || target.target_id !== preferred.targetId)) continue;
      if (choice && cloneChoice(cloneSenderIdentity({ relay, targetId: target.target_id })) !== choice) continue;
      return covered;
    }
    return null;
  }
  private privateRelays(relays: PairedRelay[], chatId: string, preferred?: CloneRoutePreference) {
    const telegram = relays.filter(relay => relay.owner.namespace === "telegram");
    if (preferred) return telegram.filter(relay => relay.id === preferred.relayId);
    const owners = telegram.filter(relay => relay.owner.id === chatId);
    // Discovery names active senders. The send endpoint decides whether the
    // immutable private recipient can receive from the chosen sender.
    return owners.length ? owners : telegram;
  }
  peek(chatId: string, preferred?: CloneRoutePreference, choice?: string): CloneRoute | null {
    const covered = this.coveredTarget(chatId, true, preferred, choice);
    if (!covered) return null;
    return this.routeFromCoverage(covered, chatId, choice ? { relayId: covered.relay.id, targetId: covered.target.target_id } : preferred);
  }
  private routeFromCoverage(covered: NonNullable<ReturnType<CloneDirectory["coveredTarget"]>>, chatId: string, preferred?: CloneRoutePreference): CloneRoute {
    const { relay, target, privateChat } = covered;
    const send = this.#capabilities.peek(relay, target.target_id, chatId);
    return { id: cloneRouteId(relay.id, target.target_id), relay: { ...relay, owner: { ...relay.owner } }, targetId: target.target_id, chatId, name: target.name,
      ...(privateChat ? { privateChat } : {}), ...(send ? { methodsFeature: true, send } : {}),
      ...(preferred ? { preferred: { ...preferred } } : {}),
      ...(this.#capabilities.descriptorHasNoFileMethods(relay) ? { verifiedNoFileMethods: true } : {}) };
  }
  async route(chatId: string, options: CloneRouteOptions = {}): Promise<CloneRoute | null> {
    // A cold lookup has one five-second budget across pairings, not per pairing.
    const live = await this.refreshAuthority();
    const relays = chatId.startsWith("-") ? live : this.privateRelays(live, chatId, options.preferred);
    const lookup = () => this.peek(chatId, options.preferred, options.choice);
    let route = lookup();
    if (!route) {
      await Promise.all(relays.filter(r => !this.snapshot(r)).map(r => this.refresh(r)));
      route = lookup();
    }
    // The active pairing and its pinned API origin authorize descriptor
    // discovery; older pairing records may not store a features list.
    if (route && (options.discoverFileCapabilities || route.relay.features?.includes("clone_send_methods"))) {
      await this.#capabilities.refresh(route.relay, route.targetId, { descriptorOnly: route.privateChat });
      return lookup();
    }
    return route;
  }
  privateRefusal(): string | null {
    const paired = this.#authorityRelays.filter(relay => relay.owner.namespace === "telegram");
    if (!paired.length) return null;
    return paired.every(relay => relay.paused) ? "Celestia pairing is paused" : "Celestia has no verified active clone for this private chat";
  }
  hasPairing(): boolean {
    return this.#authorityRelays.some(relay => relay.owner.namespace === "telegram");
  }
  async discoverChats(): Promise<DiscoveredCloneChat[]> {
    const relays = await this.refreshAuthority();
    await Promise.all(relays.map(relay => {
      const snapshot = this.snapshot(relay);
      return !snapshot || this.ports.now() - snapshot.fetchedAt >= SOFT_TTL ? this.refresh(relay) : Promise.resolve();
    }));
    for (const relay of this.relays()) {
      if (!relay.features?.includes("clone_send_methods")) continue;
      for (const target of this.snapshot(relay)?.targets ?? []) {
        if (target.active && relay.targets.some(binding => binding.id === target.target_id && binding.enabled)) {
          await this.#capabilities.refresh(relay, target.target_id);
        }
      }
    }
    const chats = new Map<string, DiscoveredCloneChat>();
    for (const relay of this.relays()) {
      const snapshot = this.snapshot(relay);
      if (!snapshot?.supported) continue;
      for (const target of snapshot.targets) {
        if (!target.active || !relay.targets.some(binding => binding.id === target.target_id && binding.enabled)) continue;
        for (const chat of target.chats) {
          const chatId = String(chat.chat_id);
          if (!chats.has(chatId)) chats.set(chatId, { chatId, title: chat.title });
        }
      }
    }
    return [...chats.values()];
  }
  async idle(): Promise<void> { await Promise.all(this.#flights.values()); await this.#writing; }
  valid(route: CloneRoute, chatId: string) {
    // Dispatch checks the current artifact without scheduling network or disk work.
    if (route.chatId !== chatId) return false;
    const covered = this.coveredTarget(chatId, false, route.preferred);
    if (!covered || covered.target.target_id !== route.targetId || covered.relay.credential !== route.relay.credential
      || covered.relay.owner.id !== route.relay.owner.id || covered.relay.owner.namespace !== route.relay.owner.namespace
      || !same({ relayId: route.relay.id, apiBase: route.relay.api_base, pairedAt: route.relay.pairedAt }, covered.relay)) return false;
    // Private sends use the limits selected for the operation. Long carousels
    // can outlive the descriptor cache, and Relay rechecks the chat on each part.
    if (covered.privateChat) return true;
    const current = this.routeFromCoverage(covered, chatId);
    return route.methodsFeature === current.methodsFeature && (!route.methodsFeature || JSON.stringify(current.send) === JSON.stringify(route.send));
  }
  invalidate(route: CloneRoute, kind: "stale" | "unsupported") {
    this.#capabilities.invalidate(route.relay, route.targetId);
    const entry = this.#entries.get(route.relay.id);
    if (!entry || !same(entry, route.relay) || !entry.snapshot) return;
    entry.snapshot = { ...entry.snapshot, fetchedAt: 0, ...(kind === "unsupported" ? { supported: false } : {}) };
    // The in-memory refusal must take effect even when the artifact cannot be
    // replaced; callers can then safely continue with the bot path.
    void this.persist().catch(() => {});
  }
  readTarget(relays = this.relays()): { relay: PairedRelay; targetId: string } | null {
    for (const relay of relays.filter(r => !r.paused && r.origin === this.ports.origin)) {
      const snapshot = this.schedule(relay);
      const target = snapshot?.supported && snapshot.targets.find(t => t.active && relay.targets.some(s => s.id === t.target_id && s.enabled));
      if (target) return { relay, targetId: target.target_id };
    }
    return null;
  }
}
const sharedKey = Symbol.for("delegatus.cloneDirectory");
const shared = globalThis as typeof globalThis & { [sharedKey]?: { file: string; directory: CloneDirectory } };
export function cloneDirectory(): CloneDirectory {
  const file = statePath("external-relay/clone-directory.json");
  if (shared[sharedKey]?.file !== file) shared[sharedKey] = { file, directory: new CloneDirectory({ file,
    relays: () => readRelayStore().relays, readRelays: async () => (await readRelayStoreAsync()).relays,
    now: Date.now, origin: knownRelay("celestia")!.origin }) };
  return shared[sharedKey]!.directory;
}
