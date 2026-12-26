import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { statePath } from "@/lib/configDir";
import type { RunRecord } from "./store";

/*
 * Whom a relay run answered in each Viewer conversation it bound, kept after
 * the run ledger drops the row (docs/design/clone-telegram-hands.md D6a, D0).
 * The operator-origin stamp every relay launch carries cannot tell the owner
 * from a trusted requester or a guest, and the ledger forgets a run once it
 * settles, so leave_lesson and the owner-tools proposal read this record.
 *
 * Every ledger write passes its rows through recordRelayPrincipals under the
 * ledger lock before the ledger itself is written. A row names its
 * conversation in some write before any later write can drop it, so the record
 * holds every conversation the ledger ever bound from the first write after
 * this file appeared. A principal only ever gets stricter: one requester or
 * guest turn marks the conversation for good. One short row per relay
 * conversation, the same growth as the agent registry's conversations.
 *
 * `incomplete` marks a record created after the chain file it copies had been
 * lost. A requester or guest it names stays refused; for anyone else it proves
 * nothing, so they read as "unreadable". Nothing clears the mark by itself.
 */
export type RelayPrincipal = "owner" | "requester" | "guest";
const rank: Record<RelayPrincipal, number> = { owner: 1, requester: 2, guest: 3 };
const isPrincipal = (value: unknown): value is RelayPrincipal => value === "owner" || value === "requester" || value === "guest";
/** The conversations' principals; `incomplete` when a source of them was lost. */
type Rows = Map<string, RelayPrincipal> & { incomplete?: true };
export const relayPrincipalsFile = () => statePath("external-relay/principals.json");

export function guestOwnerTurn(turn: NonNullable<RunRecord["ownerTurn"]>): boolean {
  return (turn.rawRequest as { delivery?: unknown } | undefined)?.delivery === "guest";
}

export function verifiedGuestHandoff(run: RunRecord): boolean {
  const requester = (run.ownerTurn?.rawRequest as { input?: { requester?: { is_owner?: unknown; is_anonymous_admin?: unknown } } } | undefined)?.input?.requester;
  return run.ownerTurn?.seatHandoff === true && run.ownerTurn.entry?.tier === "owner"
    && requester?.is_owner === true && requester.is_anonymous_admin === false;
}

/** What one ledger row proves about its conversation. A row from before
 * entries were saved records the stricter requester: its grant is no longer provable. */
export function runPrincipal(run: RunRecord): { conversationId: string; principal: RelayPrincipal } | null {
  if (!run.ownerTurn || run.ownerTurn.prototype || typeof run.conversationId !== "string" || !run.conversationId) return null;
  const principal: RelayPrincipal = guestOwnerTurn(run.ownerTurn) && !verifiedGuestHandoff(run) ? "guest"
    : run.ownerTurn.entry?.tier === "owner" ? "owner" : "requester";
  return { conversationId: run.conversationId, principal };
}

/** null for a foreign version or shape: the caller refuses on it. */
function parse(text: string): Rows | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  const record = value as { v?: unknown; incomplete?: unknown; conversations?: unknown } | null;
  if (!record || record.v !== 1 || (record.incomplete !== undefined && record.incomplete !== true) || !record.conversations || typeof record.conversations !== "object" || Array.isArray(record.conversations)) return null;
  const rows: Rows = new Map<string, RelayPrincipal>();
  if (record.incomplete) rows.incomplete = true;
  for (const [id, principal] of Object.entries(record.conversations)) {
    if (!isPrincipal(principal)) return null;
    rows.set(id, principal);
  }
  return rows;
}

/* One parsed copy, keyed by the file's identity, so a ledger write costs a
   stat while the record is unchanged. Bounded to one entry and owned here. */
type Cached = { ino: number; size: number; mtimeMs: number; rows: Rows | null };
const cacheHost = globalThis as typeof globalThis & { __llvRelayPrincipals?: Map<string, Cached> };
const cache = cacheHost.__llvRelayPrincipals ??= new Map();
const sameFile = (a: Pick<fs.Stats, "ino" | "size" | "mtimeMs">, b: Pick<fs.Stats, "ino" | "size" | "mtimeMs">) =>
  a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;

/** The parsed record (null when unreadable as a record); an fs error, ENOENT included, is thrown. */
function readRows(file: string): Rows | null {
  const before = fs.statSync(file);
  const cached = cache.get(file);
  if (cached && sameFile(cached, before)) return cached.rows;
  const rows = parse(fs.readFileSync(file, "utf8"));
  const after = fs.statSync(file);
  cache.clear();
  if (sameFile(before, after)) cache.set(file, { ino: after.ino, size: after.size, mtimeMs: after.mtimeMs, rows });
  return rows;
}

function stricter(rows: Map<string, RelayPrincipal>, id: string, principal: RelayPrincipal): boolean {
  const prior = rows.get(id);
  if (prior && rank[prior] >= rank[principal]) return false;
  rows.set(id, principal);
  return true;
}

/** Adds one chain file's conversations; false when any of its rows cannot be read. */
function addChainRows(rows: Rows, text: string): boolean {
  let conversations: unknown;
  try { conversations = (JSON.parse(text) as { conversations?: unknown } | null)?.conversations; }
  catch { return false; }
  if (!Array.isArray(conversations)) return false;
  let whole = true;
  for (const row of conversations as ({ conversationId?: unknown; authority?: unknown } | null)[]) {
    if (row && typeof row === "object" && (row.conversationId === null || row.conversationId === undefined)) continue;
    if (typeof row?.conversationId !== "string" || !row.conversationId) { whole = false; continue; }
    stricter(rows, row.conversationId, row.authority === "owner-tier" ? "owner" : "requester");
  }
  return whole;
}

/**
 * Settled chain conversations from before this record existed: none without
 * the file, null while it exists and cannot be read as the chain's record. The
 * relay renames a chain file it cannot use to conversations.json.corrupt-* and
 * starts another (conversations.ts), so the set-aside files are read too, and
 * one that cannot be read leaves the rows incomplete. They are listed after
 * the chain is read: a rename in between is then seen on one side or the other.
 */
function chainRows(): Rows | null {
  const rows: Rows = new Map<string, RelayPrincipal>();
  const chain = statePath("external-relay/conversations.json"), directory = path.dirname(chain);
  try { if (!addChainRows(rows, fs.readFileSync(chain, "utf8"))) return null; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null; }
  let names: string[];
  try { names = fs.readdirSync(directory); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? rows : null; }
  for (const name of names) {
    if (!name.startsWith(`${path.basename(chain)}.corrupt-`)) continue;
    let read = false;
    try { read = addChainRows(rows, fs.readFileSync(path.join(directory, name), "utf8")); } catch { /* lost */ }
    if (!read) rows.incomplete = true;
  }
  return rows;
}

/** What the rows prove about a conversation: with a source lost, only a refusal. */
function principalIn(rows: Rows | null, conversationId: string): RelayPrincipal | null | "unreadable" {
  const found = rows?.get(conversationId) ?? null;
  return !rows || rows.incomplete && found !== "requester" && found !== "guest" ? "unreadable" : found;
}

/** Whom the chain names for a conversation while the record is absent: the
 * same rows the first ledger write copies into it. */
export function chainRelayPrincipal(conversationId: string): RelayPrincipal | null | "unreadable" {
  return principalIn(chainRows(), conversationId);
}

/** Called under the run-ledger lock with the rows about to be written, before
 * they are. An unreadable record is left as it is, for the reader to refuse.
 * An unreadable chain leaves the record absent for the same reason: created
 * without the chain's rows, it would admit the requesters only they name. One
 * the relay already set aside is gone for good, so the record is created then,
 * marked incomplete. */
export function recordRelayPrincipals(runs: readonly RunRecord[]): void {
  const file = relayPrincipalsFile();
  let rows: Rows | null;
  try { rows = readRows(file); if (!rows) return; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    rows = null;
  }
  const created = !rows;
  const known = rows ?? chainRows();
  if (!known) return;
  const next: Rows = new Map(known);
  let changed = created;
  for (const run of runs) {
    const found = runPrincipal(run);
    if (found && stricter(next, found.conversationId, found.principal)) changed = true;
  }
  if (!changed) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify({ v: 1, ...(known.incomplete ? { incomplete: true } : {}), conversations: Object.fromEntries(next) }) + "\n", { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
  cache.clear();
}

/**
 * The recorded principal for a conversation: null when the record exists and
 * does not name it, "absent" before the first ledger write created the record,
 * "unreadable" for any other read failure, a foreign version, a bad row, or a
 * conversation an incomplete record cannot clear.
 */
export function recordedRelayPrincipal(conversationId: string): RelayPrincipal | null | "absent" | "unreadable" {
  let rows: Rows | null;
  try { rows = readRows(relayPrincipalsFile()); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable"; }
  return principalIn(rows, conversationId);
}
