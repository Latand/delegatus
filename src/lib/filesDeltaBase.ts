import { createHash } from "node:crypto";

import { MeasuredCache } from "./cacheTelemetry";
import { deepFreeze } from "./deepFreeze";
import { FILES_DELTA_ROW_KEYS } from "./filesDelta";

/**
 * The base of a v1 delta, kept as digests.
 *
 * A delta carries whole rows of the NEW representation and only the keys and
 * positions of the old one. So the old one needs no content: a digest of each
 * row, record entry and other field tells what changed. The worker used to keep
 * the old body as text and parse both bodies for every delta; on a board of
 * 80 MB that was most of a build, and a base that size could neither stay in
 * memory beside three others nor be written to disk after every build.
 *
 * The delta these functions produce is the one `diffFilesRepresentations`
 * describes for the two bodies, byte for byte.
 */

type Json = Record<string, unknown>;

/** `rows` and `entries` pair each key with the digest of its JSON; `whole` is one digest. */
export type DeltaBaseField =
  | { kind: "rows" | "entries"; keys: string[]; digests: string[] }
  | { kind: "whole"; digest: string };
export interface DeltaBase { v: 1; etag: string; fields: Array<[string, DeltaBaseField]> }

const digestOf = (json: string): string => createHash("sha1").update(json).digest("base64url");
const DIGEST = /^[A-Za-z0-9_-]{27}$/;
const ETAG = /^"[0-9a-f]{40}"$/;

function plainObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && typeof (value as { toJSON?: unknown }).toJSON !== "function";
}

function rowKeys(value: unknown[], key: string): string[] | null {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const row of value) {
    const id = plainObject(row) ? row[key] : undefined;
    if (typeof id !== "string" || seen.has(id)) return null;
    seen.add(id);
    keys.push(id);
  }
  return keys;
}

/** What one field contributes to the delta, as JSON, or null when unchanged. */
type Change = { list: "set" | "rows" | "entries"; json: string } | null;

function rowsChange(before: DeltaBaseField & { keys: string[]; digests: string[] }, keys: string[], digests: string[], json: string[]): string | null {
  const previousIndex = new Map(before.keys.map((key, index) => [key, index] as const));
  const upsert: string[] = [];
  const order: Array<string | [number, number]> = [];
  let run: [number, number] | null = null;
  for (let index = 0; index < keys.length; index += 1) {
    const at = previousIndex.get(keys[index]!);
    if (at === undefined || before.digests[at] !== digests[index]) upsert.push(`[${JSON.stringify(keys[index])},${json[index]}]`);
    if (at === undefined) {
      run = null;
      order.push(keys[index]!);
    } else if (run && run[0] + run[1] === at) run[1] += 1;
    else order.push(run = [at, 1]);
  }
  const sameOrder = keys.length === before.keys.length
    && (!keys.length || order.length === 1 && typeof order[0] !== "string" && order[0]![0] === 0);
  if (!upsert.length && sameOrder) return null;
  return `{"count":${keys.length}${sameOrder ? "" : `,"order":${JSON.stringify(order)}`}${upsert.length ? `,"upsert":[${upsert.join(",")}]` : ""}}`;
}

function entriesChange(before: DeltaBaseField & { keys: string[]; digests: string[] }, keys: string[], digests: string[], json: string[]): string | null {
  const previous = new Map(before.keys.map((key, index) => [key, before.digests[index]!] as const));
  const upsert = keys.flatMap((key, index) => previous.get(key) === digests[index] ? [] : [`[${JSON.stringify(key)},${json[index]}]`]);
  const present = new Set(keys);
  const remove = before.keys.filter(key => !present.has(key));
  if (!upsert.length && !remove.length) return null;
  return `{${[...(upsert.length ? [`"upsert":[${upsert.join(",")}]`] : []), ...(remove.length ? [`"remove":${JSON.stringify(remove)}`] : [])].join(",")}}`;
}

/** Serialise one field once: its JSON, its digests, and its change against `before`. */
function encodeField(field: string, value: unknown, before: DeltaBaseField | undefined): { json: string; parts: string[]; base: DeltaBaseField; change: Change } | null {
  const rowKey = Object.hasOwn(FILES_DELTA_ROW_KEYS, field) ? FILES_DELTA_ROW_KEYS[field] : undefined;
  const keyed = rowKey && Array.isArray(value) ? rowKeys(value, rowKey) : null;
  if (keyed) {
    const json = (value as unknown[]).map(row => JSON.stringify(row));
    const digests = json.map(digestOf);
    const change = before?.kind === "rows" ? rowsChange(before, keyed, digests, json) : undefined;
    const whole = `[${json.join(",")}]`;
    return { json: whole, parts: json, base: { kind: "rows", keys: keyed, digests },
      change: change === undefined ? { list: "set", json: whole } : change === null ? null : { list: "rows", json: change } };
  }
  if (!rowKey && plainObject(value)) {
    const keys: string[] = [], json: string[] = [];
    for (const [key, item] of Object.entries(value)) {
      const text = JSON.stringify(item) as string | undefined;
      if (text !== undefined) { keys.push(key); json.push(text); }
    }
    const digests = json.map(digestOf);
    const change = before?.kind === "entries" ? entriesChange(before, keys, digests, json) : undefined;
    const whole = `{${keys.map((key, index) => `${JSON.stringify(key)}:${json[index]}`).join(",")}}`;
    return { json: whole, parts: json, base: { kind: "entries", keys, digests },
      change: change === undefined ? { list: "set", json: whole } : change === null ? null : { list: "entries", json: change } };
  }
  const json = JSON.stringify(value) as string | undefined;
  if (json === undefined) return null;
  const digest = digestOf(json);
  return { json, parts: [json], base: { kind: "whole", digest },
    change: before?.kind === "whole" && before.digest === digest ? null : { list: "set", json } };
}

/** The JSON of each row, entry and field of one body, in the order of its base's fields. */
export type BodyParts = string[][];

/** The body `JSON.stringify(data)` gives, its ETag, digests and parts, and the
 * delta from `previous` when one is given and the bodies differ. */
export function encodeFilesBody(data: Json, previous?: DeltaBase): { body: string; etag: string; base: DeltaBase; pieces: BodyParts; delta?: { base: string; body: string } } {
  const before = new Map(previous?.fields);
  const parts: string[] = [];
  const fields: DeltaBase["fields"] = [];
  const pieces: BodyParts = [];
  const changes: Record<"set" | "rows" | "entries", string[]> = { set: [], rows: [], entries: [] };
  for (const [field, value] of Object.entries(data)) {
    const encoded = encodeField(field, value, before.get(field));
    if (!encoded) continue;
    const name = JSON.stringify(field);
    parts.push(`${name}:${encoded.json}`);
    fields.push([field, encoded.base]);
    pieces.push(encoded.parts);
    if (previous && encoded.change) changes[encoded.change.list].push(`[${name},${encoded.change.json}]`);
  }
  const body = `{${parts.join(",")}}`;
  const etag = `"${createHash("sha1").update(body).digest("hex")}"`;
  const base: DeltaBase = { v: 1, etag, fields };
  if (!previous || previous.etag === etag) return { body, etag, base, pieces };
  const present = new Set(fields.map(([field]) => field));
  const unset = previous.fields.map(([field]) => field).filter(field => !present.has(field));
  const delta = [`"v":1`, `"base":${JSON.stringify(previous.etag)}`, `"etag":${JSON.stringify(etag)}`];
  if (changes.set.length) delta.push(`"set":[${changes.set.join(",")}]`);
  if (unset.length) delta.push(`"unset":${JSON.stringify(unset)}`);
  if (changes.rows.length) delta.push(`"rows":[${changes.rows.join(",")}]`);
  if (changes.entries.length) delta.push(`"entries":[${changes.entries.join(",")}]`);
  return { body, etag, base, pieces, delta: { base: previous.etag, body: `{${delta.join(",")}}` } };
}

/** The digests of a certified body this process did not build. */
export function deltaBaseOfBody(body: string, etag: string): DeltaBase {
  return { ...encodeFilesBody(JSON.parse(body) as Json).base, etag };
}

/** A stored base, or null when it is not one: the next delta then starts from
 * a body the parent certifies, never from a guess. */
export function parseDeltaBase(text: string): DeltaBase | null {
  let value: Partial<DeltaBase> | null;
  try { value = JSON.parse(text) as Partial<DeltaBase> | null; } catch { return null; }
  const strings = (list: unknown): list is string[] => Array.isArray(list) && list.every(item => typeof item === "string");
  return value?.v === 1 && typeof value.etag === "string" && ETAG.test(value.etag) && Array.isArray(value.fields)
    && value.fields.every(entry => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === "string" && !!entry[1]
      && (entry[1].kind === "whole" ? typeof entry[1].digest === "string" && DIGEST.test(entry[1].digest)
        : (entry[1].kind === "rows" || entry[1].kind === "entries") && strings(entry[1].keys) && strings(entry[1].digests)
          && entry[1].keys.length === entry[1].digests.length && entry[1].digests.every(digest => DIGEST.test(digest))))
    ? value as DeltaBase : null;
}

export const DELTA_BASE_LIMITS = { scopes: 4, bytes: 16 * 1024 * 1024 } as const;

/** The newest base of each board scope, least recently built out first. Both
 * limits are totals; a base over the byte limit alone is not kept, and the
 * parent then sends the body it certified with the next request. */
export class DeltaBases {
  private readonly held = new MeasuredCache<string, { base: DeltaBase; bytes: number }>("deltaBases", "filesResponseWorker", entry => entry.bytes, "encoded-json");
  constructor(private readonly limits: { scopes: number; bytes: number } = DELTA_BASE_LIMITS) {}

  get(scope: string): DeltaBase | undefined { return this.held.get(scope)?.base; }

  /** Keeps `base`; returns its serialised form, or null when it is too large to keep. */
  remember(scope: string, base: DeltaBase): string | null {
    const text = JSON.stringify(base), bytes = Buffer.byteLength(text);
    this.held.delete(scope);
    if (bytes > this.limits.bytes) return null;
    this.held.set(scope, { base, bytes });
    while (this.held.size > this.limits.scopes || this.size().bytes > this.limits.bytes) this.held.delete(this.held.keys().next().value!);
    return text;
  }

  size(): { count: number; bytes: number } {
    let bytes = 0;
    for (const entry of this.held.values()) bytes += entry.bytes;
    return { count: this.held.size, bytes };
  }
}

/** The most JSON one held board may be built from. */
export const HELD_BOARD_MAX_BYTES = 128 * 1024 * 1024;

/**
 * The newest board of one scope as objects, for a reader in this process that
 * would otherwise take the whole body through a file and parse it again.
 *
 * The objects are parsed from the body's own JSON, so no store can change them
 * later, and are frozen, so no reader can. A part whose digest the previous
 * board already had keeps its object: a build parses only what changed.
 */
export class HeldBoard {
  private readonly held = new MeasuredCache<string, { value: Json; etag: string; parts: Map<string, unknown>; bytes: number }>("heldBoard", "filesResponseWorker", entry => entry.bytes, "encoded-json");
  /** Parts parsed by the last `hold`; the rest were taken over. */
  parsed = 0;
  constructor(private readonly maxBytes = HELD_BOARD_MAX_BYTES) {}

  /** The scope's board, or undefined when another scope's or none is held. */
  get(scope: string, etag?: string): Json | undefined {
    const entry = this.held.get(scope);
    return etag === undefined || entry?.etag === etag ? entry?.value : undefined;
  }
  bytes(): number { return [...this.held.values()][0]?.bytes ?? 0; }

  /** Replaces whatever board was held. One over the limit is not held at all. */
  hold(scope: string, base: DeltaBase, pieces: BodyParts, bytes: number): boolean {
    const previous = this.held.get(scope)?.parts;
    this.held.clear();
    this.parsed = 0;
    if (bytes > this.maxBytes) return false;
    const parts = new Map<string, unknown>();
    const part = (digest: string, json: string): unknown => {
      if (parts.has(digest)) return parts.get(digest);
      let value = previous?.get(digest);
      if (value === undefined) { value = deepFreeze(JSON.parse(json) as unknown); this.parsed += 1; }
      parts.set(digest, value);
      return value;
    };
    const value = Object.fromEntries(base.fields.map(([field, shape], at) => {
      const json = pieces[at]!;
      if (shape.kind === "whole") return [field, part(shape.digest, json[0]!)];
      const items = shape.digests.map((digest, index) => part(digest, json[index]!));
      return [field, Object.freeze(shape.kind === "rows" ? items : Object.fromEntries(shape.keys.map((key, index) => [key, items[index]])))];
    }));
    this.held.set(scope, { etag: base.etag, value: Object.freeze(value), parts, bytes });
    return true;
  }
}
