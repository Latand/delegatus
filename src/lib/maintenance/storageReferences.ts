import path from "node:path";
import { evidenceTargets, resolveReferencedPath } from "@/lib/cleaner/evidenceReferences";
import { pipelineActivitySettled } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";

/* Which storage entries open work still names. Board text writes paths as
   `~/…`, `$HOME/…` or absolute; a lane names its own id, its worktree and the
   paths in its brief. Everything is read once per pass and matched on path
   and name boundaries, never as a bare substring. */

/** Every string in a record, in one text, one per line. */
function texts(value: unknown, out: string[] = [], depth = 0): string[] {
  if (typeof value === "string") out.push(value);
  else if (depth < 32 && Array.isArray(value)) for (const item of value) texts(item, out, depth + 1);
  else if (depth < 32 && value && typeof value === "object") for (const item of Object.values(value)) texts(item, out, depth + 1);
  return out;
}

/** `~/`, `$HOME/` and `${HOME}/` written as the home directory. */
export function expandHome(text: string, home: string): string {
  const root = home.replace(/\/+$/, "");
  return text.replace(/(?<![\w~$}])(?:~|\$\{HOME\}|\$HOME)(?=\/)/g, () => root);
}

const resolved = (file: string) => { try { return resolveReferencedPath(file); } catch { return file; } };
const within = (parent: string) => (file: string) => file === parent || file.startsWith(parent + path.sep);
/** Names a reference is made of, split at path and quoting boundaries. */
const NAME_BOUNDARY = /[\s"'`<>()[\]{},;:|/\\]+/;

type OpenText = { paths: string[]; names: Set<string> };
function readText(text: string, home: string): OpenText {
  const expanded = expandHome(text, home);
  const paths = new Set<string>();
  for (const target of evidenceTargets(expanded)) {
    const normal = path.normalize(target);
    paths.add(normal);
    paths.add(resolved(normal));
  }
  // A name that ends a sentence keeps its own name too.
  const names = expanded.split(NAME_BOUNDARY).flatMap(name => [name, name.replace(/[.!?]+$/, "")]);
  return { paths: [...paths], names: new Set(names.filter(name => name.length >= 8)) };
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
    tasks = readText(input.tasks().filter(task => task.status !== "done").flatMap(task => texts(task)).join("\n"), input.home);
    lanes = input.lanes().filter(openLane).map(lane => ({ id: lane.id, worktree: lane.worktreeDir ? path.normalize(lane.worktreeDir) : null,
      text: readText(texts([lane.task, lane.spec, lane.inputContext, lane.stages?.map(stage => stage.prompt)]).join("\n"), input.home) }));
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
