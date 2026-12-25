/**
 * Dictation audio kept in this browser until a transcription of it succeeds.
 *
 * The recorder hands every captured chunk here as it arrives; chunks are
 * written in batches of about a second, and audio the provider has confirmed
 * (its words are already in the draft) is deleted as the seam moves on. What
 * remains is exactly the audio no transcription has accounted for yet, so a
 * recording whose final transcription failed, or a page closed mid-recording,
 * can be transcribed again later, also after a reload.
 *
 * Two object stores: `recordings` (one row per recording, keyed by id, indexed
 * by the composer scope it belongs to) and `chunks` (keyed by recording id and
 * the chunk's first absolute sample). Every write goes through one queue; the
 * first failed write marks the store broken, so callers never claim audio was
 * saved when it was not.
 */

import { batchResult, DICTATION_BATCH_MS, dictationWav, type BatchFailure } from "./dictationSession";

const DATABASE = "delegatus-dictation-audio-v1";
const RECORDINGS = "recordings";
const CHUNKS = "chunks";
/** A batch is written once it holds this many seconds of audio, or on the timer below. */
const FLUSH_SECONDS = 1;
export const DICTATION_STORE_FLUSH_MS = 1_000;
/** A recording row not refreshed for this long belongs to no live recorder (the page was closed or reloaded). */
export const DICTATION_STORE_ABANDONED_MS = 20_000;
/** Stored audio older than this is pruned when a composer opens the store. */
export const DICTATION_STORE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** "unclaimed" ended while no composer could keep its shown words (the composer unmounted). */
export type StoredRecordingStatus = "recording" | "unclaimed" | "failed";

export interface StoredRecordingMeta {
  id: string;
  scope: string;
  sampleRate: number;
  language: string;
  startedAt: number;
  updatedAt: number;
  status: StoredRecordingStatus;
  /** First absolute sample not yet confirmed by any transcription. */
  base: number;
  /** One past the last absolute sample written. */
  end: number;
  /** The unconfirmed words that were on screen for this audio, which the composer kept in the field. */
  shownText: string;
  /** UTF-16 offset where the composer inserted shownText. Older rows have no verified position. */
  shownStart?: number;
}

interface ChunkRow {
  id: string;
  start: number;
  samples: number;
  pcm: ArrayBuffer;
}

type Factory = Pick<IDBFactory, "open">;

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function validMeta(value: unknown): value is StoredRecordingMeta {
  const row = value as Partial<StoredRecordingMeta> | null;
  return !!row && typeof row.id === "string" && typeof row.scope === "string" && Number.isFinite(row.sampleRate) && row.sampleRate! > 0
    && typeof row.language === "string" && Number.isFinite(row.startedAt) && Number.isFinite(row.updatedAt)
    && (row.status === "recording" || row.status === "unclaimed" || row.status === "failed") && Number.isSafeInteger(row.base) && Number.isSafeInteger(row.end)
    && typeof row.shownText === "string";
}

interface Active {
  meta: StoredRecordingMeta;
  pending: Int16Array[];
  pendingStart: number;
  pendingSamples: number;
  /** Chunk rows written for this recording, oldest first, so confirmed ones are deleted by key. */
  written: Array<{ start: number; end: number }>;
  timer: ReturnType<typeof setTimeout> | null;
}

export class DictationAudioStore {
  private db: Promise<IDBDatabase> | null = null;
  private queue: Promise<void> = Promise.resolve();
  private active = new Map<string, Active>();
  /** Set by the first write that failed; nothing written after it is trusted. */
  broken = false;

  constructor(private readonly factory: Factory, private readonly now: () => number = () => Date.now()) {}

  private database(): Promise<IDBDatabase> {
    this.db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = this.factory.open(DATABASE, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(RECORDINGS)) db.createObjectStore(RECORDINGS, { keyPath: ["id"] }).createIndex("scope", "scope");
        if (!db.objectStoreNames.contains(CHUNKS)) db.createObjectStore(CHUNKS, { keyPath: ["id", "start"] }).createIndex("recording", "id");
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); this.db = null; };
        resolve(db);
      };
      req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
    });
    return this.db;
  }

  private enqueue<T>(work: (db: IDBDatabase) => Promise<T>): Promise<T> {
    const run = this.queue.then(() => this.database()).then(work);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** A write: a failure marks the store broken and resolves false. */
  private write(work: (db: IDBDatabase) => Promise<void>): Promise<boolean> {
    return this.enqueue(work).then(() => !this.broken, () => { this.broken = true; return false; });
  }

  private putMeta(db: IDBDatabase, meta: StoredRecordingMeta): Promise<void> {
    const tx = db.transaction(RECORDINGS, "readwrite");
    tx.objectStore(RECORDINGS).put({ ...meta });
    return done(tx);
  }

  /** Starts keeping audio for one recording. */
  begin(meta: Pick<StoredRecordingMeta, "id" | "scope" | "sampleRate" | "language" | "startedAt">): Promise<boolean> {
    const row: StoredRecordingMeta = { ...meta, updatedAt: this.now(), status: "recording", base: 0, end: 0, shownText: "" };
    this.active.set(meta.id, { meta: row, pending: [], pendingStart: 0, pendingSamples: 0, written: [], timer: null });
    return this.write(db => this.putMeta(db, row));
  }

  /** Queues one captured chunk that begins at absolute sample `start`. */
  append(id: string, chunk: Int16Array, start: number): void {
    const active = this.active.get(id);
    if (!active || !chunk.length) return;
    if (!active.pendingSamples) active.pendingStart = start;
    active.pending.push(chunk);
    active.pendingSamples += chunk.length;
    if (active.pendingSamples >= active.meta.sampleRate * FLUSH_SECONDS) void this.flush(id);
    else active.timer ??= setTimeout(() => { active.timer = null; void this.flush(id); }, DICTATION_STORE_FLUSH_MS);
  }

  /** The words on screen for the unconfirmed audio, kept beside it on the next write. */
  shown(id: string, text: string): void {
    const active = this.active.get(id);
    if (active) active.meta.shownText = text;
  }

  /** Writes the queued audio and refreshes the recording row. */
  flush(id: string): Promise<boolean> {
    const active = this.active.get(id);
    if (!active) return Promise.resolve(!this.broken);
    if (active.timer !== null) { clearTimeout(active.timer); active.timer = null; }
    const samples = active.pendingSamples;
    const start = active.pendingStart;
    const pcm = new Int16Array(samples);
    let offset = 0;
    for (const part of active.pending) { pcm.set(part, offset); offset += part.length; }
    active.pending = []; active.pendingSamples = 0;
    if (samples) {
      active.written.push({ start, end: start + samples });
      active.meta.end = Math.max(active.meta.end, start + samples);
    }
    active.meta.updatedAt = this.now();
    const meta = { ...active.meta };
    return this.write(async db => {
      if (samples) {
        const tx = db.transaction(CHUNKS, "readwrite");
        tx.objectStore(CHUNKS).put({ id, start, samples, pcm: pcm.buffer } satisfies ChunkRow);
        await done(tx);
      }
      await this.putMeta(db, meta);
    });
  }

  /** Audio before `through` has been transcribed: its rows are deleted and the seam moves on. */
  confirm(id: string, through: number): void {
    const active = this.active.get(id);
    if (!active || through <= active.meta.base) return;
    active.meta.base = through;
    const gone: number[] = [];
    while (active.written.length && active.written[0].end <= through) gone.push(active.written.shift()!.start);
    if (active.pendingSamples && active.pendingStart + active.pendingSamples <= through) {
      active.pending = []; active.pendingSamples = 0;
    }
    const meta = { ...active.meta };
    void this.write(async db => {
      if (gone.length) {
        const tx = db.transaction(CHUNKS, "readwrite");
        const store = tx.objectStore(CHUNKS);
        for (const start of gone) store.delete([id, start]);
        await done(tx);
      }
      await this.putMeta(db, meta);
    });
  }

  /** The recording ended without a transcription for its retained audio: keep it for a retry.
   * Resolves whether every sample of it reached the store. */
  async fail(id: string, shownText: string, status: "failed" | "unclaimed" = "failed", shownStart?: number): Promise<boolean> {
    const active = this.active.get(id);
    if (!active) return false;
    active.meta.shownText = shownText;
    active.meta.shownStart = shownStart;
    active.meta.status = status;
    const saving = this.flush(id);
    this.active.delete(id);
    return (await saving) && !this.broken;
  }

  /** A later edit invalidated the original position. Queue this after fail()
   * even when its write is still pending. Never recreate a deleted recording. */
  forgetPosition(id: string): Promise<boolean> {
    return this.write(async db => {
      const tx = db.transaction(RECORDINGS, "readwrite");
      const store = tx.objectStore(RECORDINGS);
      const row = await request(store.get([id]) as IDBRequest<unknown>);
      if (validMeta(row) && row.status === "failed" && row.shownStart !== undefined) {
        store.put({ ...row, shownStart: undefined });
      }
      await done(tx);
    });
  }

  /** Forgets a recording and every chunk of it. */
  remove(id: string): Promise<boolean> {
    const active = this.active.get(id);
    if (active?.timer != null) clearTimeout(active.timer);
    this.active.delete(id);
    return this.write(async db => {
      const read = db.transaction(CHUNKS, "readonly");
      const rows = await request(read.objectStore(CHUNKS).index("recording").getAll(id) as IDBRequest<ChunkRow[]>);
      const tx = db.transaction(CHUNKS, "readwrite");
      const store = tx.objectStore(CHUNKS);
      for (const row of rows) store.delete([id, row.start]);
      await done(tx);
      const meta = db.transaction(RECORDINGS, "readwrite");
      meta.objectStore(RECORDINGS).delete([id]);
      await done(meta);
    });
  }

  /** Recordings of this scope that still wait for a transcription: failed ones, and ones
   * whose recorder stopped refreshing them. An abandoned one is marked failed here, once,
   * and reported with `adopted` so exactly one caller restores its words to the draft. */
  async pending(scope: string): Promise<Array<StoredRecordingMeta & { adopted: boolean }>> {
    const now = this.now();
    return this.enqueue(async db => {
      const tx = db.transaction(RECORDINGS, "readwrite");
      const store = tx.objectStore(RECORDINGS);
      const rows = (await request(store.index("scope").getAll(scope) as IDBRequest<unknown[]>)).filter(validMeta);
      const out: Array<StoredRecordingMeta & { adopted: boolean }> = [];
      for (const row of rows) {
        if (this.active.has(row.id)) continue;
        if (now - row.startedAt > DICTATION_STORE_RETENTION_MS) continue;
        if (row.status === "recording" && now - row.updatedAt < DICTATION_STORE_ABANDONED_MS) continue;
        const adopted = row.status !== "failed";
        if (adopted) store.put({ ...row, status: "failed" });
        if (row.end > row.base) out.push({ ...row, status: "failed", adopted });
      }
      await done(tx);
      return out.sort((a, b) => a.startedAt - b.startedAt);
    });
  }

  /** Deletes recordings past retention and empty failed ones, in every scope. */
  async prune(scope: string): Promise<void> {
    const now = this.now();
    const stale = await this.enqueue(async db => {
      const tx = db.transaction(RECORDINGS, "readonly");
      const rows = (await request(tx.objectStore(RECORDINGS).index("scope").getAll(scope) as IDBRequest<unknown[]>)).filter(validMeta);
      return rows.filter(row => !this.active.has(row.id) && (now - row.startedAt > DICTATION_STORE_RETENTION_MS
        || (row.status === "failed" && row.end <= row.base))).map(row => row.id);
    }).catch(() => [] as string[]);
    for (const id of stale) await this.remove(id);
  }

  /** The retained audio of a recording from its seam on, in order. */
  async load(id: string): Promise<{ meta: StoredRecordingMeta; pcm: Int16Array } | null> {
    await this.flush(id);
    return this.enqueue(async db => {
      const metaTx = db.transaction(RECORDINGS, "readonly");
      const meta = await request(metaTx.objectStore(RECORDINGS).get([id]) as IDBRequest<unknown>);
      if (!validMeta(meta)) return null;
      const tx = db.transaction(CHUNKS, "readonly");
      const rows = (await request(tx.objectStore(CHUNKS).index("recording").getAll(id) as IDBRequest<ChunkRow[]>))
        .filter(row => row && Number.isSafeInteger(row.start) && row.pcm instanceof ArrayBuffer)
        .sort((a, b) => a.start - b.start);
      const parts: Int16Array[] = [];
      let at = meta.base;
      for (const row of rows) {
        const pcm = new Int16Array(row.pcm);
        const end = row.start + pcm.length;
        if (end <= at) continue;
        parts.push(pcm.subarray(Math.max(0, at - row.start)));
        at = end;
      }
      const total = parts.reduce((sum, part) => sum + part.length, 0);
      const pcm = new Int16Array(total);
      let offset = 0;
      for (const part of parts) { pcm.set(part, offset); offset += part.length; }
      return { meta, pcm };
    });
  }
}

let shared: { factory: Factory; store: DictationAudioStore } | null = null;
/** One store per page and IndexedDB factory, so every composer in the tab sees which recordings are live. */
export function dictationAudioStore(): DictationAudioStore | null {
  const factory = (globalThis as { indexedDB?: Factory }).indexedDB;
  if (!factory || typeof factory.open !== "function") return null;
  if (shared?.factory !== factory) shared = { factory, store: new DictationAudioStore(factory) };
  return shared.store;
}

/** Longest stored span sent in one upload: five minutes, under the route's 16 MB limit at the upload rate. */
export const DICTATION_RETRY_SEGMENT_SECONDS = 300;

/** Transcribes stored audio through the batch route, in order, in segments the route accepts.
 * Return the first failure: a partial answer is never taken for the whole. */
export async function transcribeStoredAudio(pcm: Int16Array, sampleRate: number, language: string): Promise<string | { failure: BatchFailure }> {
  const step = Math.max(1, Math.floor(DICTATION_RETRY_SEGMENT_SECONDS * sampleRate));
  const texts: string[] = [];
  for (let from = 0; from < pcm.length; from += step) {
    const form = new FormData();
    form.append("file", dictationWav([pcm.subarray(from, Math.min(pcm.length, from + step))], sampleRate), "dictation.wav");
    form.append("language", language);
    const signal = AbortSignal.timeout(DICTATION_BATCH_MS);
    try {
      const result = await batchResult(await fetch("/api/transcribe", { method: "POST", body: form, signal }));
      if ("failure" in result) return result;
      if (result.text) texts.push(result.text);
    } catch { return { failure: signal.aborted ? "deadline" : "network" }; }
  }
  return texts.length ? texts.join(" ") : { failure: "noSpeech" };
}
