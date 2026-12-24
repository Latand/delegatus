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
 * A record of one project names conversations of others: who created a lane,
 * wrote a note, launched a conversation. A reader sees such a reference when
 * they read the project of the conversation it names, and a reference no
 * record places is withheld.
 *
 * A reference is known by its value first: a conversation id, `spawn:<launch
 * id>`, a transcript path, or an id that a launch or a native session answers
 * to, alone or inside a composed key. So a field added to a record later is
 * judged without being listed here. The lists below only say what a field
 * means where its value alone does not.
 */

/** What an agent or a person wrote, read as it stands. */
const PROSE = new Set(["text", "details", "prompt", "title", "autoTitle", "name", "task", "spec", "headline", "left", "input", "output",
  "question", "answer", "body", "message", "gist", "delta", "lastReport", "stdout", "stderr", "cmd", "cmdDesc", "command", "firstPrompt",
  "objective", "current", "promptEcho", "refinedText", "screenTail", "roundTitle", "note", "comment"]);
/** The conversation the record around the field speaks of, not another one. */
const OWN = new Set(["launchId", "sessionId", "threadId", "path", "agentPath", "artifactPath", "transcriptPath"]);
/** A field named for a conversation, whatever its value looks like. */
const NAMED = /(?:conversation|session|thread|launch|transcript)(?:Ids?|Paths?|Key)?$/i;
/** What an engine reports of its own turn. Its tools name files and ids of
    every kind there, so only what a record places elsewhere is withheld. */
const NATIVE = new Set(["request", "item", "liveTurn", "voiceDeliveries", "voiceTranscript"]);
/** An object that is nothing but its reference. */
const WHOLE = new Set(["parentRemoved", "supersededBy", "continues", "conversationSource", "redirectedTo"]);

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Ids carry a digit or a hyphen; `conversation_messages` is a tool's name. */
const ID = /(?<![A-Za-z0-9_])conversation_[A-Za-z0-9_]*[0-9-][\w-]*|(?<![A-Za-z0-9_])(?:codex|claude|copilot|antigravity)_[0-9a-f]{24}(?![0-9a-f])|(?<![A-Za-z0-9_])spawn:[\w-]+/g;
const TRANSCRIPT = /(?<![\w./])\/(?!\/)[^:|,\s]*\.jsonl\b/g;

/** The same inside a sentence, with the space or the words that belong to it. */
const IN_SENTENCE = [ID, TRANSCRIPT].map(({ source }) => new RegExp(` \\(parallel self (${source})\\)| ?(${source})`, "g"));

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

const ENGINES = ["claude", "codex", "copilot", "antigravity"] as const;

export interface ConversationReader {
  /** Whether the reader sees an assignment of a task: they do when they read
      the project of its own conversation. A lane of another project can put its
      conversation on a task, and that lane may since have closed or been
      archived, so no list of lanes answers this. */
  assignment(row: Assigned): boolean;
  /** The record without what it says of conversations out of reach. `own` are
      the identities of the conversation the record itself belongs to, which the
      reader was already admitted to; `placed` answers for a conversation that
      persisted ownership does not place. */
  project<T>(record: T, own?: readonly (string | null | undefined)[], placed?: (identity: string) => string | null): T;
}

export function conversationReader(reads: (project: string) => boolean): ConversationReader {
  const projects = new Map<string, string | null>();
  const projectOf = (identity: string) => {
    if (!projects.has(identity)) projects.set(identity, conversationProjectOf(identity));
    return projects.get(identity)!;
  };
  const opaque = new Map<string, string | null>();
  /** A launch id or a native session id, which only a record tells apart from any other id. */
  const opaqueProject = (id: string, named: boolean): string | null => {
    const key = `${named}:${id}`;
    if (!opaque.has(key)) {
      const path = nativeTranscript(id)
        ?? (named ? ENGINES.map(engine => agentRegistry().hostEntry(`${engine}:${id}`)?.artifactPath).find(Boolean) : null);
      opaque.set(key, projectOf(`spawn:${id}`) ?? (path ? projectOf(path) : null));
    }
    return opaque.get(key)!;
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
    project(record, own = [], placed) {
      const mine = new Set(own.filter(identity => typeof identity === "string"));
      const readable = (identity: string): boolean => {
        if (mine.has(identity)) return true;
        const project = projectOf(identity) ?? placed?.(identity) ?? null;
        return project !== null && reads(project);
      };
      /* `vouched`: the conversation this part of the record speaks of is in
         reach, so its own path or session stays even before a scan places it. */
      const withheld = (key: string, value: string, vouched: boolean, native: boolean): boolean => {
        if (!value || mine.has(value) || PROSE.has(key)) return false;
        const placedOut = (project: string | null) => project === null ? !(vouched && OWN.has(key)) && !(native && !NAMED.test(key)) : !reads(project);
        if (isTranscript(value)) return placedOut(projectOf(value) ?? placed?.(value) ?? null);
        if (/\s/.test(value)) return false;
        if (/conversationIds?$/i.test(key)) return !readable(value);
        if (UUID.test(value) || NAMED.test(key) && !/[:/]/.test(value) && !value.startsWith("conversation_")) {
          const project = opaqueProject(value, NAMED.test(key));
          // An id nothing places is a reference only where the field says so.
          return (project !== null || NAMED.test(key)) && placedOut(project);
        }
        return [...value.match(ID) ?? [], ...value.match(TRANSCRIPT) ?? []].some(identity => !readable(identity));
      };
      /** A sentence the controller composed around a conversation keeps its words. */
      const sentence = (value: string): string => IN_SENTENCE.reduce((text, shape) => text.replace(shape, (all: string, deputy?: string, named?: string) =>
        readable((deputy ?? named)!) ? all : ""), value);
      const namesUnreadable = (value: unknown): boolean => {
        const { conversationId, path: transcript } = (value ?? {}) as Row;
        const identity = conversationId ?? transcript;
        return typeof identity === "string" && !readable(identity);
      };
      const walk = (value: unknown, key: string, vouched: boolean, authored: boolean, native: boolean): unknown => {
        if (Array.isArray(value)) {
          return value.filter(item => typeof item !== "string" || !withheld(key, item, vouched, native)).map(item => walk(item, key, vouched, authored, native));
        }
        if (typeof value === "string") return CONTROLLER_TEXT.has(key) && !authored ? sentence(value) : value;
        if (!value || typeof value !== "object") return value;
        const row = value as Row;
        const names = typeof row.conversationId === "string";
        const known = names ? readable(row.conversationId as string) : vouched;
        const out: Row = {};
        for (const [field, item] of Object.entries(row)) {
          if (typeof item === "string" && withheld(field, item, known, native)) out[field] = null;
          // The project a message came from says as much as its sender.
          else if (field === "project" && names && typeof item === "string" && !reads(item)) out[field] = null;
          else if (WHOLE.has(field) && namesUnreadable(item)) continue;
          else if (withheld("", field, false, native)) continue;
          else out[field] = walk(item, field, known, authored || AUTHORED.has(field), native || NATIVE.has(field));
        }
        return out;
      };
      return walk(record, "", mine.size > 0, false, false) as typeof record;
    },
  };
}
