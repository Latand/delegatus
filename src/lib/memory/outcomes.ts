import type { Database } from "bun:sqlite";
import crypto from "node:crypto";
import path from "node:path";
import { queryFor } from "./selection";

export interface OutcomeTurn {
  conversation: string;
  request: string;
  engine: "claude" | "codex";
  replies: string[];
  reads?: { path: string; first: number; last: number }[];
  searches?: { id: string; request: string }[];
}

interface Entry {
  id: string;
  title: string;
  summary: string;
  body: string;
  sourcePath: string;
  first_line: number;
  last_line: number;
}

const citationBlock = /<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/g;
const correction = /\b(?:outdated|obsolete|stale|incorrect|wrong|no longer (?:true|valid|applies))\b|застаріл|застар[іi]в|помилков|неправильн|неактуальн/iu;

function terms(text: string) {
  return new Set(queryFor(text, "recall")?.match(/[\p{L}\p{N}_]{4,}/gu) ?? []);
}

function mentions(entry: Entry, words: Set<string>, text: string, entries: Entry[]) {
  const tokens = new Set(text.toLowerCase().match(/[\p{L}\p{N}_]+/gu));
  const echo = [...words].filter(word => tokens.has(word)).length >= 2;
  const named = tokens.has(entry.id)
    || (text.includes(path.basename(entry.sourcePath)) && !entries.some(other => other !== entry && path.basename(other.sourcePath) === path.basename(entry.sourcePath)))
    || (entry.title.length >= 8 && text.toLowerCase().includes(entry.title.toLowerCase()) && !entries.some(other => other !== entry && other.title === entry.title));
  return { echo, named };
}

/** A turn may gain stronger evidence on a later scan. Preserve independent
 * flags, and project just the strongest outcome onto the original offer. */
export function attributeTurn(db: Database, turn: OutcomeTurn) {
  const { conversation, request } = turn;
  if (!conversation || !request) return;
  const entries = db.query<Entry, [string, string]>(`
    SELECT e.id,e.title,e.summary,e.body,e.sourcePath,r.first_line,r.last_line
    FROM memory_offers o JOIN memory_entries e ON e.id=o.memory_id
    JOIN memory_ranges r ON r.source=e.sourcePath AND r.memory_id=e.id
    WHERE o.conversation_id=? AND o.request_id=? AND o.channel='inject'`).all(conversation, request);
  const offered = new Set(entries.map(e => e.id));
  const changed = new Set<string>();
  // Bind a citation or read to the lines resolved on its first observation.
  // Even a full journal rebuild after a source reorder cannot reassign it.
  const claim = (...identity: unknown[]) => {
    const key = crypto.createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    return db.query("INSERT OR IGNORE INTO memory_event_claims VALUES (?)").run(key).changes === 1;
  };
  const record = (id: string, signal: string) => {
    if (db.query("INSERT OR IGNORE INTO memory_signals VALUES (?,?,?,?)").run(id, conversation, request, signal).changes)
      changed.add(id);
  };
  for (const reply of turn.replies) {
    if (turn.engine !== "codex") continue;
    for (const [block] of reply.matchAll(citationBlock)) {
      for (const [, file, from, to] of block.matchAll(/^([^<>\r\n]+?):(\d+)(?:-(\d+))?\|note=/gm)) {
        const first = Number(from), last = Number(to ?? from);
        if (!first || last < first || !Number.isSafeInteger(last)) continue;
        const suffix = "/" + file;
        const sources = db.query<{ source: string }, [string, string, number, string]>(`
          SELECT DISTINCT source FROM memory_ranges WHERE basename=? AND
          (source=? OR substr(source,-?)=?) LIMIT 2`).all(path.basename(file), file, suffix.length, suffix);
        if (sources.length !== 1 || !claim("citation", conversation, request, file, first, last)) continue;
        const hits = db.query<{ id: string; engine: string }, [string, number, number]>(`
          SELECT e.id,e.engine FROM memory_ranges r JOIN memory_entries e ON e.id=r.memory_id
          WHERE r.source=? AND r.first_line<=? AND r.last_line>=?`).all(sources[0].source, last, first);
        for (const hit of hits) if (offered.has(hit.id) || hit.engine === "codex") record(hit.id, "cited");
      }
    }
  }
  const reads = entries.length ? turn.reads?.filter(read =>
    claim("read", conversation, request, read.path, read.first, read.last)) : [];
  const vocabulary = entries.map(e => terms(e.summary + " " + e.body));
  for (const [i, entry] of entries.entries()) {
    const words = new Set([...vocabulary[i]].filter(w => !vocabulary.some((other, j) => i !== j && other.has(w))));
    for (const reply of turn.replies) {
      const prose = reply.replace(citationBlock, "");
      for (const sentence of prose.split(/[!?\n]|\.\s/u)) {
        if (!correction.test(sentence)) continue;
        const { named, echo } = mentions(entry, words, sentence, entries);
        if (echo || named) record(entry.id, "contradicted");
      }
      if (mentions(entry, words, prose, entries).echo) record(entry.id, "echoed");
    }
    if (reads?.some(read => read.path === entry.sourcePath && read.first <= entry.last_line && read.last >= entry.first_line))
      record(entry.id, "opened");
    for (const search of turn.searches ?? []) {
      if (!/^m_[a-f0-9]{7,24}$/.test(search.id) || !entry.id.startsWith(search.id)) continue;
      const key = crypto.createHash("sha256").update(conversation + "\0" + search.request).digest("hex");
      if (db.query(`SELECT 1 FROM memory_offers WHERE memory_id=? AND conversation_id=? AND request_id=?
        AND channel='search' AND outcome='opened'`).get(entry.id, conversation, key)
        && claim("search", key, entry.id))
        record(entry.id, "opened");
    }
  }
  for (const id of changed) {
    if (!offered.has(id)) continue;
    db.query(`UPDATE memory_offers SET outcome=(SELECT signal FROM memory_signals
      WHERE memory_id=? AND conversation=? AND request=?
      ORDER BY CASE signal WHEN 'contradicted' THEN 1 WHEN 'cited' THEN 2 WHEN 'opened' THEN 3 ELSE 4 END LIMIT 1),
      outcome_at=? WHERE memory_id=? AND conversation_id=? AND request_id=? AND channel='inject'`)
      .run(id, conversation, request, new Date().toISOString(), id, conversation, request);
  }
}

// Legacy conversation-wide outcomes lack turn proof. Only matched signals
// contribute, with one weight per injection and a separate native count.
export function usefulness(db: Database, id: string) {
  const row = db.query<{ offers: number; weightedUses: number; contradictions: number; nativeOnly: number }, [string, string]>(`
    WITH evidence AS (
      SELECT conversation, request, max(signal='cited') cited, max(signal='contradicted') flagged,
        max(CASE signal WHEN 'echoed' THEN 0.5 WHEN 'contradicted' THEN 0 ELSE 1 END) weight
      FROM memory_signals WHERE memory_id=? GROUP BY conversation, request
    ), offers AS (
      SELECT conversation_id,request_id FROM memory_offers WHERE memory_id=? AND channel='inject'
    )
    SELECT count(*) offers, total(CASE WHEN flagged THEN 0 ELSE weight END) weightedUses,
      total(flagged) contradictions, (SELECT count(*) FROM evidence e WHERE cited AND NOT EXISTS
        (SELECT 1 FROM offers WHERE conversation_id=e.conversation AND request_id=e.request)) nativeOnly
    FROM offers LEFT JOIN evidence ON conversation=conversation_id AND request=request_id`).get(id, id)!;
  return { ...row, score: row.offers >= 5 ? row.weightedUses / row.offers : null };
}
