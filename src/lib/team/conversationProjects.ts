import path from "node:path";

import { conversationProjectKey } from "@/lib/accounts/conversationProject";
import { agentRegistry } from "@/lib/agent/registry";
import { conversationCatalogEntry, conversationCatalogGeneration, conversationCatalogSnapshot } from "@/lib/scanner/conversationCatalog";
import { openCodeSessionId } from "@/lib/scanner/opencodeNative";
import { EXTS, scanRootEntries } from "@/lib/scanner/roots";
import type { TaskAssignment } from "@/lib/tasks/types";

import { AUTHORED, CONTROLLER_TEXT } from "./memberAccounts";

/** The project a conversation belongs to, from persisted ownership: by its id,
    its transcript path, or `spawn:<launch id>`. Null when no record says. */
export function conversationProjectOf(identity: string, options?: { skipColdKeyInitialization?: boolean }): string | null {
  if (openCodeSessionId(identity)) {
    const entry = conversationCatalogEntry(identity);
    return entry?.engine === "opencode" ? entry.project : null;
  }
  const registry = agentRegistry();
  if (identity.startsWith("spawn:")) {
    const receipt = registry.spawnReceipt(identity.slice(6));
    const owner = receipt ? registry.conversation(receipt.conversationId, options) : null;
    return receipt ? conversationProjectKey(owner?.projectOwnership, receipt.launchProfile) : null;
  }
  const conversation = identity.startsWith("conversation_")
    ? registry.conversation(identity as `conversation_${string}`, options)
    : registry.conversationForPath(identity, options);
  const profile = conversation?.generations.at(-1)?.launchProfile ?? registry.launchProfileForPath(identity, options);
  const entry = conversationCatalogEntry(identity);
  return conversationProjectKey(conversation?.projectOwnership, profile, entry ? { project: entry.project } : {});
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

/** Where a text names something: from, to, and whether that is a conversation by its own id. */
type Span = readonly [start: number, end: number, identity: boolean];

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
  /** The record without what it says of anything out of reach. */
  project<T>(record: T, about?: RecordAbout): T;
}

export function conversationReader(reads: (project: string) => boolean, records: RecordProjects = NO_RECORDS): ConversationReader {
  const projects = new Map<string, string | null>();
  const projectOf = (identity: string) => {
    if (!projects.has(identity)) projects.set(identity, conversationProjectOf(identity) ?? records.seated(identity));
    return projects.get(identity)!;
  };
  const opaque = new Map<string, string | null>();
  /** A launch id, a native session id or the bare id of a conversation, which
      only a record tells apart from any other id. */
  const opaqueProject = (id: string): string | null => {
    if (!opaque.has(id)) {
      const native = nativeTranscript(id), owner = agentRegistry().uuidOwner(id);
      const identities = [owner?.launch ? `spawn:${id}` : null, native, owner?.artifactPath, owner?.conversationId];
      opaque.set(id, identities.reduce<string | null>((project, identity) => project ?? (identity ? projectOf(identity) : null), null));
    }
    return opaque.get(id)!;
  };
  const foreignKey = (value: string): boolean => (CANONICAL_KEY.test(value) || records.known(value)) && !reads(value);
  const placedElsewhere = (project: string | null): boolean => project !== null && !reads(project);
  const marked = new Map<string, readonly Span[]>();
  /** What a text may have to lose: every conversation it names, which the
      record around it still judges, and what stands in a project out of reach. */
  const marks = (value: string): readonly Span[] => {
    if (!/[\d\-/:]/.test(value) || INSTANT.test(value)) return [];
    const known = marked.get(value);
    if (known) return known;
    const spans: Span[] = [];
    const mark = (shape: RegExp, identity: boolean, out: (found: string) => boolean) => {
      for (const { index, 0: found } of value.matchAll(shape)) if (out(found)) spans.push([index, index + found.length, identity]);
    };
    if (/_|spawn:/.test(value)) mark(ID, true, () => true);
    if (value.includes(".jsonl")) mark(TRANSCRIPT, true, () => true);
    if (value.length >= 36) mark(UUIDS, false, id => placedElsewhere(opaqueProject(id)) || placedElsewhere(records.listed(id)));
    if (value.length >= 8) mark(LANES, false, id => placedElsewhere(records.of("lane", id)));
    mark(WORDS, false, word => /[\d-]/.test(word) && (placedElsewhere(records.listed(word)) || PROJECT_KEY.test(word) && foreignKey(word)));
    if (value.length <= 256) marked.set(value, spans);
    return spans;
  };
  let roots: string[] | null = null;
  const isTranscript = (value: string): boolean => path.isAbsolute(value) && !value.includes("\n") && (value.endsWith(".jsonl")
    || EXTS.some(ext => value.endsWith(ext)) && (roots ??= scanRootEntries().map(([, root]) => root + path.sep)).some(root => value.startsWith(root)));

  return {
    assignment(row) {
      for (const identity of [row.conversationId, row.launchId ? `spawn:${row.launchId}` : null, row.path]) {
        const project = identity ? projectOf(identity) : null;
        if (project) return reads(project);
      }
      return false;
    },
    reaches(identity) {
      const project = projectOf(identity) ?? opaqueProject(identity);
      return project !== null && reads(project);
    },
    project(record, { own = [], id = null, placed } = {}) {
      const conversations = own.filter(identity => typeof identity === "string");
      const mine = new Set(id === null ? conversations : [...conversations, id]);
      const readable = (identity: string): boolean => {
        if (mine.has(identity)) return true;
        const project = projectOf(identity) ?? placed?.(identity) ?? null;
        return project !== null && reads(project);
      };
      /* `vouched`: the conversation this part of the record speaks of is in
         reach, so its own path or session stays even before a scan places it. */
      const placedOut = (key: string, project: string | null, vouched: boolean, native: boolean): boolean =>
        project === null ? !(vouched && OWN.has(key)) && !(native && !NAMED.test(key)) : !reads(project);
      const recordOut = (kind: RecordKind | "project" | "conversation", value: string, native: boolean): boolean => {
        if (kind === "project") return native ? foreignKey(value) : !reads(value);
        const project = kind === "conversation" ? projectOf(value) ?? opaqueProject(value) ?? placed?.(value) ?? null : records.of(kind, value);
        return project === null ? !native : !reads(project);
      };
      /** Where a text names what is out of reach. In an engine's own report a
          reference that no record places is a word like any other. */
      const outOfReach = (value: string, native: boolean): Span[] => marks(value).filter(([start, end, identity]) => {
        const found = value.slice(start, end);
        if (mine.has(found)) return false;
        if (!identity) return true;
        const project = projectOf(found) ?? placed?.(found) ?? null;
        return project === null ? !native : !reads(project);
      });
      /** One text as the reader sees it, or null for one that is withheld. */
      const judged = (key: string, value: string, vouched: boolean, authored: boolean, native: boolean): string | null => {
        if (!value || mine.has(value) || PROSE.has(key)) return value;
        if (isTranscript(value)) return placedOut(key, projectOf(value) ?? placed?.(value) ?? null, vouched, native) ? null : value;
        const spaced = /\s/.test(value);
        if (!spaced) {
          if (/conversationIds?$/i.test(key)) return readable(value) ? value : null;
          if (LANE_FIELD.test(key)) return recordOut("lane", value, native) ? null : value;
          if (TASK_FIELD.test(key)) return recordOut("task", value, native) ? null : value;
          // An id nothing places is a reference only where the field says so.
          if (NAMED.test(key) && (UUID.test(value) || !/[:/]/.test(value) && !value.startsWith("conversation_"))) return placedOut(key, opaqueProject(value), vouched, native) ? null : value;
        }
        // What a person or an agent wrote under the name of a controller's line.
        else if (authored && CONTROLLER_TEXT.has(key)) return value;
        const spans = outOfReach(value, native && spaced);
        return !spans.length ? value : spaced ? cut(value, spans) : null;
      };
      /** A project's key or its name. A name is judged by the conversation or
          the key beside it, and one that stands alone by the projects in reach. */
      const projectSeen = (row: Row, field: string, value: string, native: boolean): boolean => {
        if (value === EVERY_PROJECT || reads(value)) return true;
        const beside = PROJECT_FIELD.exec(field)![1]!;
        const conversation = row[beside ? `${beside}ConversationId` : "conversationId"];
        // A name in reach may be the key of another project, never shaped like one.
        if (typeof conversation === "string" && !native) return readable(conversation) && !(PROJECT_KEY.test(value) && foreignKey(value));
        if (foreignKey(value)) return false;
        if (native) return true;
        const key = row[beside ? `${beside}Project` : "project"];
        return typeof key === "string" && key !== value ? reads(key) : records.named(value, conversations);
      };
      /** A container, a key or a ref whose object says what kind of record it names. */
      const kindOut = (row: Row, field: string, value: string, native: boolean): boolean => {
        const kind = KIND_FIELDS.has(field) && typeof row.kind === "string" ? KINDS[row.kind] : undefined;
        return kind !== undefined && (kind === "project" || kind === "conversation" || recordIdShaped(value)) && !mine.has(value) && recordOut(kind, value, native);
      };
      const namesUnreadable = (value: unknown): boolean => {
        const { conversationId, path: transcript } = (value ?? {}) as Row;
        const identity = conversationId ?? transcript;
        return typeof identity === "string" && !readable(identity);
      };
      const walk = (value: unknown, key: string, vouched: boolean, authored: boolean, native: boolean): unknown => {
        if (Array.isArray(value)) {
          return value.flatMap(item => {
            if (typeof item === "string") {
              const seen = PROJECT_FIELD.test(key) ? projectSeen({}, key, item, native) ? item : null : judged(key, item, vouched, authored, native);
              return seen === null ? [] : [seen];
            }
            // A membership is nothing but its container's.
            const container = (item as Row | null)?.containerId;
            return typeof container === "string" && kindOut(item as Row, "containerId", container, native) ? [] : [walk(item, key, vouched, authored, native)];
          });
        }
        if (typeof value === "string") return judged(key, value, vouched, authored, native);
        if (!value || typeof value !== "object") return value;
        const row = value as Row;
        const known = typeof row.conversationId === "string" ? readable(row.conversationId) : vouched;
        const out: Row = {};
        for (const [field, item] of Object.entries(row)) {
          if (!PLAIN_FIELD.test(field) && judged("", field, false, false, native) !== field) continue;
          if (typeof item === "string") {
            if (PROJECT_FIELD.test(field)) out[field] = projectSeen(row, field, item, native) ? item : null;
            else out[field] = kindOut(row, field, item, native) ? null : judged(field, item, known, authored, native);
          }
          else if (WHOLE.has(field) && namesUnreadable(item)) continue;
          else out[field] = walk(item, field, known, authored || AUTHORED.has(field), native || NATIVE.has(field));
        }
        return out;
      };
      return walk(record, "", conversations.length > 0, false, false) as typeof record;
    },
  };
}
