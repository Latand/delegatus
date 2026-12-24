import path from "node:path";

import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { agentRegistry, type PlacementView } from "@/lib/agent/registry";
import { projectAliasSnapshot, withProjectAliasSnapshot } from "@/lib/projects/aliases";
import { conversationCatalogEntry, conversationCatalogGeneration, conversationCatalogSnapshot } from "@/lib/scanner/conversationCatalog";
import { openCodeSessionId } from "@/lib/scanner/opencodeNative";
import { EXTS, scanRootEntries } from "@/lib/scanner/roots";
import type { TaskAssignment } from "@/lib/tasks/types";

import { AUTHORED, CONTROLLER_TEXT } from "./memberAccounts";

let view: (PlacementView & { projects: Map<string, string | null> }) | null = null;
/** Runs a projection that places many conversations over one view of the
    registry and of the project aliases. `run` is synchronous: a view that
    outlived its read would place conversations by rows since changed. */
export function inOnePlacementView<T>(run: () => T): T {
  if (view) return run();
  return agentRegistry().withPlacementView(rows => withProjectAliasSnapshot(projectAliasSnapshot(), () => {
    view = { ...rows, projects: new Map() };
    try { return run(); } finally { view = null; }
  }));
}

/** The project a conversation belongs to, from persisted ownership: by its id,
    its transcript path, or `spawn:<launch id>`. Null when no record says. */
export function conversationProjectOf(identity: string, options?: { skipColdKeyInitialization?: boolean }): string | null {
  if (openCodeSessionId(identity)) {
    const entry = conversationCatalogEntry(identity);
    return entry?.engine === "opencode" ? entry.project : null;
  }
  const placed = view ? view.conversationPlacement(identity) : agentRegistry().conversationPlacement(identity, options);
  const listed = conversationCatalogEntry(identity)?.project ?? null;
  if (!placed && !listed) return null;
  const key = () => conversationProjectKey({ project: placed?.ownership }, placed, { project: listed });
  if (!view) return key();
  // Conversations of one launch directory share the answer it takes a disk read to give.
  const facts = JSON.stringify([placed, listed]);
  if (!view.projects.has(facts)) view.projects.set(facts, key());
  return view.projects.get(facts)!;
}

type Assigned = Pick<TaskAssignment, "conversationId" | "launchId" | "path">;
type Row = Record<string, unknown>;

/*
 * A record of one project names conversations, lanes, tasks and projects of
 * others: who created a lane, wrote a note, sent a message, launched a
 * conversation. A reader sees such a reference when they read the project of
 * what it names, and a reference no record places is withheld.
 *
 * A reference is known by its value first, alone, inside a composed key or
 * inside a sentence: a conversation id, `spawn:<launch id>`, a transcript path,
 * a launch id or a native session id, the id of a stored lane or task, a
 * project key. So a field added to a record later is judged without being
 * listed here. The lists below only say what a field means where its value
 * alone does not, and which fields hold what a person or an agent wrote.
 */

/** What an agent or a person wrote, read as it stands. */
const PROSE = new Set(["text", "details", "prompt", "title", "autoTitle", "name", "task", "spec", "headline", "left", "input", "output",
  "question", "answer", "body", "message", "gist", "delta", "lastReport", "stdout", "stderr", "cmd", "cmdDesc", "command", "firstPrompt",
  "objective", "current", "promptEcho", "refinedText", "screenTail", "roundTitle", "note", "comment",
  "findings", "blockedReason", "result", "label", "description", "subject", "line", "lines", "finalText"]);
/** The conversation the record around the field speaks of, not another one. */
const OWN = new Set(["launchId", "sessionId", "threadId", "path", "agentPath", "artifactPath", "transcriptPath"]);
/** A field named for a conversation, whatever its value looks like. */
const NAMED = /(?:conversation|session|thread|launch|transcript)(?:Ids?|Paths?|Key)?$/i;
/** The same for a lane, for a task of the board and for a project, by its key or its name. */
const LANE_FIELD = /(?:pipeline|lane)Ids?$/i;
const TASK_FIELD = /^(?!background|cloud)(?:\w*T|t)askIds?$/;
const PROJECT_FIELD = /^(\w*?)[pP]roject(?:s|Keys?|Ids?|Name|DisplayName)?$/;
/** What `key`, `containerId` or `ref` names in an object of this kind. */
const KINDS: Record<string, RecordKind | "project" | "conversation"> = { pipeline: "lane", lane: "lane", task: "task", flow: "flow", orchestrator: "project",
  conversation: "conversation", launch: "conversation" };
const KIND_FIELDS = new Set(["key", "containerId", "ref"]);
/** What an engine reports of its own turn. Its tools name files and ids of
    every kind there, so only what a record places elsewhere is withheld. */
const NATIVE = new Set(["request", "item", "liveTurn", "voiceDeliveries", "voiceTranscript"]);
/** An object that is nothing but its reference. */
const WHOLE = new Set(["parentRemoved", "supersededBy", "continues", "conversationSource", "redirectedTo"]);

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Ids carry a digit or a hyphen; `conversation_messages` is a tool's name. */
const ID = /(?<![A-Za-z0-9_])conversation_[A-Za-z0-9_]*[0-9-][\w-]*|(?<![A-Za-z0-9_])(?:codex|claude|copilot|antigravity)_[0-9a-f]{24}(?![0-9a-f])|(?<![A-Za-z0-9_])spawn:[\w-]+/g;
const TRANSCRIPT = /(?<![\w./])\/(?!\/)[^:|,\s"']*\.jsonl\b/g;
/** Ids that only a record tells apart: a session, a launch or a task by its
    uuid, a lane by its short hex id, each of them inside a longer word too. The
    first part of a uuid is no lane, and a task's revision is no id. */
const UUIDS = /(?<![0-9a-f]|task-v1:)[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![0-9a-f])/gi;
const LANES = /(?<![0-9A-Za-z])(?:[0-9a-f]{16}|[0-9a-f]{8})(?![0-9A-Za-z]|-[0-9a-f]{4}-)/g;
const WORDS = /[\w-]+/g;
/** A field's own name, as against a map keyed by what it holds. */
const PLAIN_FIELD = /^[A-Za-z]+$/;
interface Field {
  plain: boolean; prose: boolean; own: boolean; kind: boolean; native: boolean; whole: boolean; authored: boolean; controller: boolean;
  conversation: boolean; named: boolean; lane: boolean; task: boolean;
  /** Any of these four: the whole value is an id. */
  refers: boolean;
  /** What stands before the word in a project's field: `` in `project`, `sender` in `senderProject`. */
  project: string | null;
}
const fields = new Map<string, Field>();
/** What a field's name says, read once per name: a board repeats a few hundred
    names over every row. */
function fieldOf(name: string): Field {
  let field = fields.get(name);
  if (!field) {
    field = { plain: PLAIN_FIELD.test(name), prose: PROSE.has(name), own: OWN.has(name), kind: KIND_FIELDS.has(name), native: NATIVE.has(name),
      whole: WHOLE.has(name), authored: AUTHORED.has(name), controller: CONTROLLER_TEXT.has(name),
      conversation: /conversationIds?$/i.test(name), named: NAMED.test(name), lane: LANE_FIELD.test(name), task: TASK_FIELD.test(name),
      refers: false, project: PROJECT_FIELD.exec(name)?.[1] ?? null };
    field.refers = field.conversation || field.named || field.lane || field.task;
    // A map keyed by ids has names without end, and those are not kept.
    if (field.plain && fields.size < 4096) fields.set(name, field);
  }
  return field;
}
const INSTANT = /^\d{4}-\d\d-\d\dT[\d:.]+Z$/;
/** What an answer across projects says in place of one. */
const EVERY_PROJECT = "*";
const PROJECT_KEY = /^(?:(?:repo|dir)-|-)/;
const CANONICAL_KEY = /^(?:repo|dir)-[0-9a-f]{32}$/;

export type RecordKind = "lane" | "task" | "flow";

/** What the stores say of the other records a record can name. */
export interface RecordProjects {
  /** The project of a lane, a task or a flow, archived ones included; null when no store holds it. */
  of(kind: RecordKind, id: string): string | null;
  /** The project of a listed lane or task, whichever the id belongs to. */
  listed(id: string): string | null;
  /** The project whose seat this conversation holds, by its id or its path. */
  seated(identity: string): string | null;
  /** Whether a store knows this project key. */
  known(project: string): boolean;
  /** Whether this is the name of a project in reach, or of the project the
      conversations `own` work in. */
  named(name: string, own: readonly string[]): boolean;
}

/** A reader with no stores beside it knows a record's reference by nothing. */
const NO_RECORDS: RecordProjects = { of: () => null, listed: () => null, seated: () => null, known: () => false, named: () => false };

/** Whether a value may be the id of a lane or a task. An issue's number, a
    link, a path and a sentence are not. */
export const recordIdShaped = (value: string): boolean => /^[\w-]{1,128}$/.test(value) && /[\d-]/.test(value) && !/^\d{1,7}$/.test(value);

let nameless: Field | null = null;
/** The field of a bare value. Read at its first use: `AUTHORED` may still be
    loading while this module does, because the two reach each other. */
const unnamed = (): Field => nameless ??= fieldOf("");

/** Where a text names something: from, to, and whether that is a conversation by its own id. */
type Span = readonly [start: number, end: number, identity: boolean];

const NOTHING: Span[] = [];
interface Text { transcript: boolean; spaced: boolean; spans: readonly Span[] | null }
/** What every reference but a field's own bare id has in it. */
const REFERRING = /[\d\-/:]/;

/** The text without the marked spans, each with the word it stands in, the
    space before it and the words that belong to it. */
function cut(text: string, spans: readonly Span[]): string {
  let out = "", from = 0;
  for (let [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (end <= from) continue;
    while (start > from && /[\w:/.@-]/.test(text[start - 1]!)) start--;
    while (end < text.length && /[\w:/@-]/.test(text[end]!)) end++;
    const self = " (parallel self ";
    if (text.slice(from, start).endsWith(self) && text[end] === ")") { start -= self.length; end++; }
    else if (start > from && text[start - 1] === " ") start--;
    else if (start === 0 && text[end] === " ") end++;
    out += text.slice(from, start);
    from = end;
  }
  return out + text.slice(from);
}

/** Native session ids to transcripts, rebuilt when the catalog is published. */
let nativePaths: { generation: number; paths: ReadonlyMap<string, string> } | null = null;
function nativeTranscript(id: string): string | null {
  const generation = conversationCatalogGeneration();
  if (nativePaths?.generation !== generation) {
    const paths = new Map<string, string>();
    for (const entry of conversationCatalogSnapshot()) {
      const own = /([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.[a-z]+$/i.exec(entry.path)?.[1];
      if (own) paths.set(own.toLowerCase(), entry.path);
    }
    nativePaths = { generation, paths };
  }
  return nativePaths.paths.get(id.toLowerCase()) ?? null;
}

export interface RecordAbout {
  /** The identities of the conversation the record belongs to, which the reader
      was already admitted to. */
  own?: readonly (string | null | undefined)[];
  /** The id of the lane or the task the record is or speaks of, admitted the same way. */
  id?: string | null;
  /** Answers for a conversation that persisted ownership does not place. */
  placed?: (identity: string) => string | null;
}

export interface ConversationReader {
  /** Whether the reader sees an assignment of a task: they do when they read
      the project of its own conversation. A lane of another project can put its
      conversation on a task, and that lane may since have closed or been
      archived, so no list of lanes answers this. */
  assignment(row: Assigned): boolean;
  /** Whether a conversation, by its id, its path, its launch or its native
      session, is placed in a project the reader reads. */
  reaches(identity: string): boolean;
  /** The record without what it says of anything out of reach. A part that
      says nothing of the kind is the caller's own object: read it only. */
  project<T>(record: T, about?: RecordAbout): T;
}

export function conversationReader(reads: (project: string) => boolean, records: RecordProjects = NO_RECORDS): ConversationReader {
  const projects = new Map<string, string | null>();
  const projectOf = (identity: string) => {
    let project = projects.get(identity);
    if (project === undefined) projects.set(identity, project = conversationProjectOf(identity) ?? records.seated(identity));
    return project;
  };
  const opaque = new Map<string, string | null>();
  /** A launch id, a native session id or the bare id of a conversation, which
      only a record tells apart from any other id. */
  const opaqueProject = (id: string): string | null => {
    if (!opaque.has(id)) {
      const native = nativeTranscript(id), owner = (view ?? agentRegistry()).uuidOwner(id);
      const identities = [owner?.launch ? `spawn:${id}` : null, native, owner?.artifactPath, owner?.conversationId];
      opaque.set(id, identities.reduce<string | null>((project, identity) => project ?? (identity ? projectOf(identity) : null), null));
    }
    return opaque.get(id)!;
  };
  const foreignKey = (value: string): boolean => (CANONICAL_KEY.test(value) || records.known(value)) && !reads(value);
  const placedElsewhere = (project: string | null): boolean => project !== null && !reads(project);
  let roots: string[] | null = null;
  const isTranscript = (value: string): boolean => EXTS.some(ext => value.endsWith(ext)) && path.isAbsolute(value) && !value.includes("\n")
    && (value.endsWith(".jsonl") || (roots ??= scanRootEntries().map(([, root]) => root + path.sep)).some(root => value.startsWith(root)));
  /** What a text may have to lose: every conversation it names, which the
      record around it still judges, and what stands in a project out of reach. */
  const marks = (value: string): readonly Span[] => {
    if (INSTANT.test(value)) return NOTHING;
    const spans: Span[] = [];
    const mark = (shape: RegExp, identity: boolean, out: (found: string) => boolean) => {
      for (const { index, 0: found } of value.matchAll(shape)) if (out(found)) spans.push([index, index + found.length, identity]);
    };
    if (/_|spawn:/.test(value)) mark(ID, true, () => true);
    if (value.includes(".jsonl")) mark(TRANSCRIPT, true, () => true);
    if (value.length >= 36) mark(UUIDS, false, id => placedElsewhere(opaqueProject(id)) || placedElsewhere(records.listed(id)));
    if (value.length >= 8) mark(LANES, false, id => placedElsewhere(records.of("lane", id)));
    mark(WORDS, false, word => /[\d-]/.test(word) && (placedElsewhere(records.listed(word)) || PROJECT_KEY.test(word) && foreignKey(word)));
    return spans.length ? spans : NOTHING;
  };
  const texts = new Map<string, Text>();
  /** A text's own shape, which no field changes. Boards repeat the short ones. */
  const textOf = (value: string): Text => {
    let text = texts.get(value);
    if (!text) {
      text = { transcript: isTranscript(value), spaced: /\s/.test(value), spans: null };
      if (value.length <= 256) texts.set(value, text);
    }
    return text;
  };

  return {
    assignment(row) {
      const project = (row.conversationId ? projectOf(row.conversationId) : null)
        ?? (row.launchId ? projectOf(`spawn:${row.launchId}`) : null) ?? (row.path ? projectOf(row.path) : null);
      return project !== null && reads(project);
    },
    reaches(identity) {
      const project = projectOf(identity) ?? opaqueProject(identity);
      return project !== null && reads(project);
    },
    project(record, { own = [], id = null, placed } = {}) {
      const conversations = own.filter(identity => typeof identity === "string");
      const mine = id === null ? conversations : [...conversations, id];
      const readable = (identity: string): boolean => {
        if (mine.includes(identity)) return true;
        const project = projectOf(identity) ?? placed?.(identity) ?? null;
        return project !== null && reads(project);
      };
      /* `vouched`: the conversation this part of the record speaks of is in
         reach, so its own path or session stays even before a scan places it. */
      const placedOut = (field: Field, project: string | null, vouched: boolean, native: boolean): boolean =>
        project === null ? !(vouched && field.own) && !(native && !field.named) : !reads(project);
      const recordOut = (kind: RecordKind | "project" | "conversation", value: string, native: boolean): boolean => {
        if (kind === "project") return native ? foreignKey(value) : !reads(value);
        const project = kind === "conversation" ? projectOf(value) ?? opaqueProject(value) ?? placed?.(value) ?? null : records.of(kind, value);
        return project === null ? !native : !reads(project);
      };
      /** Where a text names what is out of reach. In an engine's own report a
          reference that no record places is a word like any other. */
      const outOfReach = (value: string, native: boolean): readonly Span[] => {
        const text = textOf(value), spans = text.spans ??= marks(value);
        return !spans.length ? spans : spans.filter(([start, end, identity]) => {
          const found = value.slice(start, end);
          if (mine.includes(found)) return false;
          if (!identity) return true;
          const project = projectOf(found) ?? placed?.(found) ?? null;
          return project === null ? !native : !reads(project);
        });
      };
      /** One text as the reader sees it, or null for one that is withheld. */
      const judged = (field: Field, value: string, vouched: boolean, authored: boolean, native: boolean): string | null => {
        if (field.prose || !field.refers && !REFERRING.test(value) || !value || mine.includes(value)) return value;
        const { transcript, spaced } = textOf(value);
        if (transcript) return placedOut(field, projectOf(value) ?? placed?.(value) ?? null, vouched, native) ? null : value;
        if (!spaced) {
          if (field.conversation) return readable(value) ? value : null;
          if (field.lane) return recordOut("lane", value, native) ? null : value;
          if (field.task) return recordOut("task", value, native) ? null : value;
          // An id nothing places is a reference only where the field says so.
          if (field.named && (UUID.test(value) || !/[:/]/.test(value) && !value.startsWith("conversation_"))) return placedOut(field, opaqueProject(value), vouched, native) ? null : value;
        }
        // What a person or an agent wrote under the name of a controller's line.
        else if (authored && field.controller) return value;
        const spans = outOfReach(value, native && spaced);
        return !spans.length ? value : spaced ? cut(value, spans) : null;
      };
      /** A project's key or its name. A name is judged by the conversation or
          the key beside it, and one that stands alone by the projects in reach. */
      const projectSeen = (row: Row, beside: string, value: string, native: boolean): boolean => {
        if (value === EVERY_PROJECT || reads(value)) return true;
        const conversation = row[beside ? `${beside}ConversationId` : "conversationId"];
        // A name in reach may be the key of another project, never shaped like one.
        if (typeof conversation === "string" && !native) return readable(conversation) && !(PROJECT_KEY.test(value) && foreignKey(value));
        if (foreignKey(value)) return false;
        if (native) return true;
        const key = row[beside ? `${beside}Project` : "project"];
        return typeof key === "string" && key !== value ? reads(key) : records.named(value, conversations);
      };
      /** A container, a key or a ref whose object says what kind of record it names. */
      const kindOut = (row: Row, value: string, native: boolean): boolean => {
        const kind = typeof row.kind === "string" ? KINDS[row.kind] : undefined;
        return kind !== undefined && (kind === "project" || kind === "conversation" || recordIdShaped(value)) && !mine.includes(value) && recordOut(kind, value, native);
      };
      const namesUnreadable = (value: unknown): boolean => {
        const { conversationId, path: transcript } = (value ?? {}) as Row;
        const identity = conversationId ?? transcript;
        return typeof identity === "string" && !readable(identity);
      };
      /* A part with nothing out of reach is handed on as it stands: a board is
         thousands of rows, and few of them name anything of another project. */
      const walk = (value: unknown, key: string, vouched: boolean, authored: boolean, native: boolean): unknown => {
        if (Array.isArray(value)) {
          const field = fieldOf(key);
          const seen: unknown[] = [];
          let changed = false;
          for (const item of value) {
            let shown: unknown;
            if (typeof item === "string") {
              shown = field.project !== null ? projectSeen({}, field.project, item, native) ? item : null : judged(field, item, vouched, authored, native);
              if (shown === null) { changed = true; continue; }
            } else {
              // A membership is nothing but its container's.
              const container = (item as Row | null)?.containerId;
              if (typeof container === "string" && kindOut(item as Row, container, native)) { changed = true; continue; }
              shown = walk(item, key, vouched, authored, native);
            }
            if (shown !== item) changed = true;
            seen.push(shown);
          }
          return changed ? seen : value;
        }
        if (typeof value === "string") return judged(fieldOf(key), value, vouched, authored, native);
        if (!value || typeof value !== "object") return value;
        const row = value as Row;
        const known = typeof row.conversationId === "string" ? readable(row.conversationId) : vouched;
        const names = Object.keys(row);
        let out: Row | null = null;
        for (let at = 0; at < names.length; at++) {
          const name = names[at]!, item = row[name], field = fieldOf(name);
          let dropped = !field.plain && judged(unnamed(), name, false, false, native) !== name;
          let shown: unknown = item;
          if (dropped) { /* The name itself is what is out of reach. */ }
          else if (typeof item === "string") {
            if (field.project !== null) shown = projectSeen(row, field.project, item, native) ? item : null;
            // The message beside a `field` says why a request's field was refused: the engine's words, not an author's.
            else shown = field.kind && kindOut(row, item, native) ? null
              : judged(name === "message" && typeof row.field === "string" ? unnamed() : field, item, known, authored, native);
          }
          else if (field.whole && namesUnreadable(item)) dropped = true;
          else shown = walk(item, name, known, authored || field.authored, native || field.native);
          if (out === null && (dropped || shown !== item)) {
            out = {};
            for (let before = 0; before < at; before++) out[names[before]!] = row[names[before]!];
          }
          if (out !== null && !dropped) out[name] = shown;
        }
        return out ?? value;
      };
      return walk(record, "", conversations.length > 0, false, false) as typeof record;
    },
  };
}
