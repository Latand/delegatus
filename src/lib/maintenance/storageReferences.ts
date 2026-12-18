import path from "node:path";
import { evidenceTargets, resolveReferencedPath } from "@/lib/cleaner/evidenceReferences";
import { pipelineActivitySettled } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";

/* Which storage entries open work still names. Board text writes paths as
   `~/…`, `$HOME/…` or absolute; a lane names its own id, its worktree and the
   paths in its brief. Everything is read once per pass and matched on path
   and name boundaries, never as a bare substring. */

/** Every string in a record, each passed to `read` as it is found. */
function eachText(value: unknown, read: (text: string) => void, depth = 0): void {
  if (typeof value === "string") read(value);
  else if (depth < 32 && Array.isArray(value)) for (const item of value) eachText(item, read, depth + 1);
  else if (depth < 32 && value && typeof value === "object") for (const item of Object.values(value)) eachText(item, read, depth + 1);
}

/** `~/`, `$HOME/` and `${HOME}/` written as the home directory. */
export function expandHome(text: string, home: string): string {
  const root = home.replace(/\/+$/, "");
  return text.replace(/(?<![\w~$}])(?:~|\$\{HOME\}|\$HOME)(?=\/)/g, () => root);
}

const resolved = (file: string) => { try { return resolveReferencedPath(file); } catch { return file; } };
const within = (parent: string) => (file: string) => file === parent || file.startsWith(parent + path.sep);
/** Names a reference is made of: runs between path and quoting boundaries. */
const NAME = /[^\s"'`<>()[\]{},;:|/\\]+/g;

type OpenText = { paths: string[]; names: Set<string> };
/** Reads every string of a record one at a time into shared sets. Every
 * boundary here also ends at a line break, so this finds what reading the
 * strings joined one per line would, without holding the joined text, its
 * expansion and every word of it at once: on a production-sized board that
 * garbage alone took the storage pass's peak most of the way to half the cap. */
function readTexts(values: readonly unknown[], home: string): OpenText {
  const targets = new Set<string>(), names = new Set<string>();
  const read = (text: string) => {
    const expanded = expandHome(text, home);
    for (const target of evidenceTargets(expanded)) targets.add(path.normalize(target));
    // A name that ends a sentence keeps its own name too.
    for (const [name] of expanded.matchAll(NAME)) {
      if (name.length < 8) continue;
      names.add(name);
      const bare = name.replace(/[.!?]+$/, "");
      if (bare.length >= 8) names.add(bare);
    }
  };
  for (const value of values) eachText(value, read);
  const paths = new Set<string>();
  for (const target of targets) { paths.add(target); paths.add(resolved(target)); }
  return { paths: [...paths], names };
}

/** What this test reads of a lane: a whole record, or the retention facts the
 * cleanup helper reads instead of loading every lane. */
export type ReferencingLane = Parameters<typeof pipelineActivitySettled>[0] & {
  id: string; state: string; worktreeDir?: string | null;
  task?: unknown; spec?: unknown; inputContext?: unknown; stages?: readonly { prompt?: unknown }[] | null;
};

/** A lane that is not both closed and settled is open. */
function openLane(lane: ReferencingLane): boolean {
  return lane.state !== "closed" && lane.state !== "completed" || !pipelineActivitySettled(lane);
}

/**
 * The test an entry must pass before it is removed: false only when no open
 * board task and no open lane names it. An open task holds an entry when a
 * path it writes lies at or under the entry, or when it names the entry's own
 * name of 8 or more characters. An open lane also holds an entry named after
 * its id, an entry at, under or around its worktree, and an entry its brief
 * names the same way. A read that fails holds everything.
 */
export function storageReferences(input: { tasks: () => readonly BoardTask[]; lanes: () => readonly ReferencingLane[]; home: string }): (target: string) => boolean {
  let tasks: OpenText, lanes: { id: string; worktree: string | null; text: OpenText }[];
  try {
    tasks = readTexts(input.tasks().filter(task => task.status !== "done"), input.home);
    lanes = input.lanes().filter(openLane).map(lane => ({ id: lane.id, worktree: lane.worktreeDir ? path.normalize(lane.worktreeDir) : null,
      text: readTexts([lane.task, lane.spec, lane.inputContext, lane.stages?.map(stage => stage.prompt)], input.home) }));
  } catch { return () => true; }
  return target => {
    const name = path.basename(target), entries = [...new Set([path.normalize(target), resolved(path.normalize(target))])];
    const names = (text: OpenText) => text.paths.some(file => entries.some(entry => within(entry)(file)))
      || name.length >= 8 && text.names.has(name);
    if (names(tasks)) return true;
    return lanes.some(lane => lane.id.length >= 8 && name.includes(lane.id)
      || !!lane.worktree && entries.some(entry => within(entry)(lane.worktree!) || within(lane.worktree!)(entry))
      || names(lane.text));
  };
}
