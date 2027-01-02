import type { TaskFact } from "@/lib/state/taskFacts";

/* The stored tasks as facts, for a reader of the open list: what it may ask of
   a closed task, answered without loading or walking the closed ones. */

/** A seat check keeps two fingerprints of its board. The retry guard needs the
    instants that decide backlog; the digest compares state alone. */
export type MovementPurpose = "guard" | "digest";

/** One card in a stored fingerprint. Fingerprints outlive a release, so this
    text may only change with a transition for the ones already stored. */
export function taskMovementLine(task: { id: string; status: string; owned: boolean; updatedAt?: string | null;
  accepted?: boolean; hold?: unknown; waitingSince?: string | null }, purpose: MovementPurpose): string {
  return `t:${task.id}:${task.status}:${task.owned}:${purpose === "guard" ? task.updatedAt ?? "" : ""}:${JSON.stringify([task.accepted, task.hold, purpose === "guard" ? task.waitingSince : null])}`;
}

/** A closed card's line while no lane links it; a lane can only add an owner. */
export function closedTaskLine(fact: TaskFact, purpose: MovementPurpose, linked = false): string {
  return taskMovementLine({ ...fact, owned: linked || (!fact.chosen && fact.assigned), accepted: fact.chosen }, purpose);
}

/** Lines in sorted order held as one text, so a board with a few more lines is
    spelled out by copying the stretches between them. */
export class SortedLines {
  private readonly text: string;
  private readonly ends: number[] = [];
  constructor(sorted: readonly string[]) {
    this.text = sorted.join("\n");
    let end = -1;
    for (const line of sorted) this.ends.push(end += line.length + 1);
  }
  private start(index: number): number { return index === 0 ? 0 : this.ends[index - 1]! + 1; }
  private line(index: number): string { return this.text.slice(this.start(index), this.ends[index]); }
  /** The first position whose line does not sort before `line`. */
  private position(line: string): number {
    let low = 0, high = this.ends.length;
    while (low < high) { const middle = (low + high) >> 1; if (this.line(middle) < line) low = middle + 1; else high = middle; }
    return low;
  }
  /** These lines less `without`, plus `added`, as `sort()` orders them all.
      Joined by newlines the pieces are that list's text. */
  woven(added: readonly string[], without: readonly string[] = []): string[] {
    const cuts = [...added.map(line => ({ at: this.position(line), line: line as string | null })),
      ...without.map(line => ({ at: this.position(line), line: null }))]
      .sort((left, right) => left.at - right.at || (left.line === null ? 1 : right.line === null ? -1 : left.line < right.line ? -1 : left.line > right.line ? 1 : 0));
    const pieces: string[] = [];
    let next = 0;
    for (const cut of cuts) {
      if (cut.at > next) { pieces.push(this.text.slice(this.start(next), this.ends[cut.at - 1])); next = cut.at; }
      if (cut.line === null) next = cut.at + 1; else pieces.push(cut.line);
    }
    if (next < this.ends.length) pieces.push(this.text.slice(this.start(next)));
    return pieces;
  }
  changed(added: readonly string[], without: readonly string[]): SortedLines {
    const lines = this.ends.map((_end, index) => this.line(index));
    for (const line of without) lines.splice(this.position(line), 1, "");
    return new SortedLines([...lines.filter(line => line !== ""), ...added].sort());
  }
}

/** One project's tasks. Replaced, never edited: a check holds on to the one it
    began with while the board moves on. */
interface ProjectFacts {
  readonly open: ReadonlyMap<string, TaskFact>;
  readonly closed: ReadonlyMap<string, TaskFact>;
  /** Closed notices of the tick itself, by monitor ref. They are not its board. */
  readonly notices: ReadonlyMap<string, readonly TaskFact[]>;
  readonly rounds: readonly TaskFact[];
  readonly lines: Partial<Record<MovementPurpose, SortedLines>>;
}
const NONE: ProjectFacts = { open: new Map(), closed: new Map(), notices: new Map(), rounds: [], lines: {} };

function withChanges(group: ProjectFacts, changes: readonly { id: string; fact: TaskFact | null }[]): ProjectFacts {
  const open = new Map(group.open);
  let closed: Map<string, TaskFact> | undefined;
  for (const { id, fact } of changes) {
    if (fact && fact.status !== "done") open.set(id, fact); else open.delete(id);
    if (fact?.status === "done") (closed ??= new Map(group.closed)).set(id, fact);
    else if (group.closed.has(id)) (closed ??= new Map(group.closed)).delete(id);
  }
  if (!closed) return { ...group, open };
  const before = changes.flatMap(({ id }) => group.closed.get(id) ?? []), after = changes.flatMap(({ id }) => closed.get(id) ?? []);
  const gone = new Set(before);
  const notices = new Map(group.notices);
  for (const fact of before) if (fact.monitorRef) notices.set(fact.monitorRef, notices.get(fact.monitorRef)!.filter(held => held !== fact));
  for (const fact of after) if (fact.monitorRef) notices.set(fact.monitorRef, [...(notices.get(fact.monitorRef) ?? []), fact]);
  const lines: ProjectFacts["lines"] = {};
  for (const purpose of Object.keys(group.lines) as MovementPurpose[]) {
    const of = (facts: readonly TaskFact[]) => facts.filter(fact => !fact.monitorRef).map(fact => closedTaskLine(fact, purpose));
    lines[purpose] = group.lines[purpose]!.changed(of(after), of(before));
  }
  return { open, closed, notices, lines, rounds: [...group.rounds.filter(fact => !gone.has(fact)), ...after.filter(fact => fact.unsettledRound)] };
}

/** Every task of one revision, grouped by the project its alias names. */
export class TaskFactsIndex {
  private constructor(private readonly groups: ReadonlyMap<string, ProjectFacts>, private readonly canonical: (project: string) => string) {}

  static of(facts: Iterable<TaskFact>, canonical: (project: string) => string): TaskFactsIndex {
    const keys = new Map<string, string>(), byProject = new Map<string, TaskFact[]>();
    for (const fact of facts) {
      let project = keys.get(fact.project);
      if (project === undefined) keys.set(fact.project, project = canonical(fact.project));
      const held = byProject.get(project);
      if (held) held.push(fact); else byProject.set(project, [fact]);
    }
    const groups = new Map<string, ProjectFacts>();
    for (const [project, rows] of byProject) {
      const closed = rows.filter(fact => fact.status === "done"), notices = new Map<string, TaskFact[]>();
      for (const fact of closed) if (fact.monitorRef) {
        const held = notices.get(fact.monitorRef);
        if (held) held.push(fact); else notices.set(fact.monitorRef, [fact]);
      }
      groups.set(project, { open: new Map(rows.flatMap(fact => fact.status === "done" ? [] : [[fact.id, fact] as const])),
        closed: new Map(closed.map(fact => [fact.id, fact] as const)), notices, rounds: closed.filter(fact => fact.unsettledRound), lines: {} });
    }
    return new TaskFactsIndex(groups, canonical);
  }

  /** The index after a write, with every project the write left alone as it was. */
  with(changed: ReadonlyMap<string, TaskFact | null>): TaskFactsIndex {
    const byProject = new Map<string, { id: string; fact: TaskFact | null }[]>();
    const change = (project: string, id: string, fact: TaskFact | null) => {
      const held = byProject.get(project);
      if (held) held.push({ id, fact }); else byProject.set(project, [{ id, fact }]);
    };
    for (const [id, fact] of changed) {
      const project = fact && this.canonical(fact.project);
      for (const [held, group] of this.groups) if (held !== project && (group.open.has(id) || group.closed.has(id))) change(held, id, null);
      if (fact) change(project!, id, fact);
    }
    const groups = new Map(this.groups);
    for (const [project, changes] of byProject) groups.set(project, withChanges(groups.get(project) ?? NONE, changes));
    return new TaskFactsIndex(groups, this.canonical);
  }

  /** Every task of the project, open and closed, in stored order. */
  inProject(project: string): readonly TaskFact[] {
    const group = this.groups.get(project) ?? NONE;
    return [...group.open.values(), ...group.closed.values()].sort((left, right) => left.order - right.order || (left.id < right.id ? -1 : 1));
  }
  closed(project: string, id: string): TaskFact | undefined { return this.groups.get(project)?.closed.get(id); }
  /** The project's closed notices that carry this monitor ref. */
  closedNotices(project: string, ref: string): readonly TaskFact[] { return this.groups.get(project)?.notices.get(ref) ?? []; }
  /** Closed tasks of any project with a prototype round that may owe a delivery. */
  get unsettledRounds(): readonly TaskFact[] { return [...this.groups.values()].flatMap(group => group.rounds); }
  /** Stored order of a task, open or closed. */
  order(id: string): number {
    for (const group of this.groups.values()) { const fact = group.open.get(id) ?? group.closed.get(id); if (fact) return fact.order; }
    return Number.MAX_SAFE_INTEGER;
  }
  /** The project's closed work cards as `closedTaskLine` spells them. Kept with
      the project, and followed by later writes instead of spelled again. */
  closedLines(project: string, purpose: MovementPurpose): SortedLines {
    const group = this.groups.get(project) ?? NONE;
    return group.lines[purpose] ??= new SortedLines([...group.closed.values()].filter(fact => !fact.monitorRef).map(fact => closedTaskLine(fact, purpose)).sort());
  }
}
