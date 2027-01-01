import { isMissingCodexRolloutError } from "./hostEndCause";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { AgentRegistry, AgentRegistryEntry } from "@/lib/agent/registry";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { operatorLocale } from "@/lib/operator/settings";
import { statePath } from "@/lib/configDir";
import { projectInfoFromCwd } from "@/lib/scanner/describe";
import { createTask, patchTask } from "@/lib/tasks/commands";
import { linkedContext, runsHere } from "@/lib/links/linked";
import { currentPrototypeSummary, prototypeReviewSummary } from "@/lib/prototypeReview/model";
import { taskMutationView } from "@/lib/tasks/mutationView";
import type { BoardTask } from "@/lib/tasks/types";
import { mutateTasksAsync } from "@/lib/tasks/store";

export type StartupRowReason = "missing-rollout" | "adoption-failed" | "incumbent-owned";
export interface StartupRowRetry {
  key: string;
  attempts: number;
  reason: StartupRowReason;
  nextAt: number;
  quarantined: boolean;
  /** Hosting settled; only closing the durable notice remains. */
  resolved?: boolean;
  noticePending?: boolean;
}

export function startupRowReason(error: unknown): StartupRowReason {
  return isMissingCodexRolloutError(error)
    ? "missing-rollout" : "adoption-failed";
}

const id = (key: string) => crypto.createHash("sha256").update(key).digest("hex");
const INITIAL_MS = 1_000;
const QUARANTINE_AFTER = 3;
const MAX_MS = 15 * 60_000;

/** One owner per registry, including separately compiled Next server entries.
 * Only active startup rows are loaded; a successful reconciliation evicts its
 * record and timer. Retry clocks survive Viewer replacement. No registry schema
 * or process ownership is changed by quarantine. */
export class StartupRowRetries {
  private readonly rows = new Map<string, StartupRowRetry>();
  private readonly scheduled = new Set<string>();
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private readonly directory: string) {}

  get(key: string): StartupRowRetry | undefined { return this.rows.get(key); }
  due(key: string, now = Date.now()): boolean { return (this.rows.get(key)?.nextAt ?? 0) <= now; }

  /** Retry filenames are hashes, so discover archived targets from the
      records themselves. Temporary writes never appear in this selection. */
  async discover(): Promise<string[]> {
    let filenames: string[];
    try { filenames = await fs.readdir(this.directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    const keys: string[] = [];
    for (const filename of filenames.sort()) {
      if (!/^[a-f0-9]{64}\.json$/.test(filename)) continue;
      try {
        const row = this.parse(await fs.readFile(path.join(this.directory, filename), "utf8"));
        if (this.file(row.key) !== path.join(this.directory, filename)) throw new Error("invalid structured startup retry key");
        if (!this.rows.has(row.key)) this.rows.set(row.key, row);
        keys.push(row.key);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return keys;
  }

  async load(keys: readonly string[]): Promise<void> {
    try { await fs.access(this.directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    for (const key of keys) {
      if (this.rows.has(key)) continue;
      try {
        const row = this.parse(await fs.readFile(this.file(key), "utf8"));
        if (row.key !== key) throw new Error("invalid structured startup retry key");
        this.rows.set(key, row);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  private parse(text: string): StartupRowRetry {
    const row = JSON.parse(text) as StartupRowRetry;
    if (typeof row?.key !== "string" || !Number.isSafeInteger(row.attempts) || row.attempts < 1
      || !Number.isSafeInteger(row.nextAt) || row.nextAt < 0
      || !["missing-rollout", "adoption-failed", "incumbent-owned"].includes(row.reason)
      || (row.resolved !== undefined && typeof row.resolved !== "boolean")
      || (row.noticePending !== undefined && typeof row.noticePending !== "boolean")
      || row.quarantined !== (row.attempts >= QUARANTINE_AFTER)) throw new Error("invalid structured startup retry record");
    return row;
  }

  async failed(key: string, reason: StartupRowReason, now = Date.now(), assertActive = () => {}, resolved = false): Promise<StartupRowRetry> {
    const previous = this.rows.get(key);
    const attempts = Math.min((previous?.attempts ?? 0) + 1, 1_000_000);
    const quarantined = attempts >= QUARANTINE_AFTER;
    const delay = quarantined
      ? Math.min(60_000 * 2 ** Math.min(attempts - QUARANTINE_AFTER, 4), MAX_MS)
      : INITIAL_MS * 2 ** (attempts - 1);
    const retainedReason = previous?.reason === "missing-rollout" && reason === "incumbent-owned" ? previous.reason : reason;
    const row: StartupRowRetry = { key, attempts, reason: retainedReason,
      nextAt: now + delay, quarantined,
      // A successful publication only acknowledged the previous attempt.
      // The operator or an agent may since have claimed or deleted the card.
      noticePending: quarantined && !resolved && !previous?.resolved,
      ...((resolved || previous?.resolved) ? { resolved: true } : {}) };
    await this.save(row, assertActive);
    console.error(`[structured hosts] row ${quarantined ? "quarantined" : "deferred"}; retrying alone`, row);
    return row;
  }

  async notified(row: StartupRowRetry, assertActive = () => {}): Promise<void> {
    if (this.rows.get(row.key) !== row) return;
    await this.save({ ...row, noticePending: false }, assertActive);
  }

  private async save(row: StartupRowRetry, assertActive: () => void): Promise<void> {
    const key = row.key;
    await fs.mkdir(this.directory, { recursive: true });
    const temporary = `${this.file(key)}.${crypto.randomUUID()}`;
    try {
      await fs.writeFile(temporary, JSON.stringify(row), { mode: 0o600, flag: "wx" });
      assertActive();
      await fs.rename(temporary, this.file(key));
    } finally { await fs.rm(temporary, { force: true }); }
    this.rows.set(key, row);
  }

  async clear(key: string, assertActive = () => {}): Promise<void> {
    assertActive();
    await fs.rm(this.file(key), { force: true });
    this.rows.delete(key);
  }

  schedule(key: string, schedule: (callback: () => void, delay: number) => { unref?(): void }, retry: () => Promise<void>): void {
    const row = this.rows.get(key);
    if (!row || this.scheduled.has(key)) return;
    this.scheduled.add(key);
    schedule(() => {
      this.scheduled.delete(key);
      if (!this.rows.has(key)) return;
      // Two timers becoming due together must each reconcile their own scope.
      this.tail = this.tail.catch(() => {}).then(async () => {
        try { await fs.access(this.file(key)); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") { this.rows.delete(key); return; }
          console.error("[structured hosts] row retry journal is unavailable", { key });
        }
        await withViewerOperation("runtime.startup-row", retry);
      });
      void this.tail.catch(() => {}); // The caller records and reschedules failures.
    }, Math.max(INITIAL_MS, row.nextAt - Date.now())).unref?.();
  }

  private file(key: string): string { return path.join(this.directory, `${id(key)}.json`); }
}

const shared = process as typeof process & { __llvStartupRowRetries?: WeakMap<AgentRegistry, StartupRowRetries> };
export function startupRowRetries(registry: AgentRegistry): StartupRowRetries {
  const stores = shared.__llvStartupRowRetries ??= new WeakMap();
  let store = stores.get(registry);
  if (!store) { store = new StartupRowRetries(`${registry.filename}.startup-retries`); stores.set(registry, store); }
  return store;
}

/** What the notice can say beyond the row key. */
export interface StartupRowNoticeContext {
  /** The row's engine still runs while its recorded owner process is gone. */
  orphaned?: boolean;
  /** The conversations that row hosts, as the seat knows them. */
  conversationIds?: readonly string[];
}

/** Uses the existing task write admission. A deterministic item survives
 * restarts and is available to the project's seat through list_tasks. An
 * orphan nobody could re-adopt after a release handover is an
 * alarm: its card names the conversation and is assigned, which is what wakes
 * the project's seat; an inbox card wakes none. */
export async function startupRowNotice(entry: Pick<AgentRegistryEntry, "key" | "cwd">, row: StartupRowRetry | null, assertActive = () => {},
  context: StartupRowNoticeContext = {}): Promise<void> {
  const key = `${entry.key.engine}:${entry.key.sessionId}`;
  if (!row) return structuredHostNotice(entry, null, assertActive);
  const conversations = context.conversationIds?.length ? `\n${context.conversationIds.join("\n")}` : "";
  const text = quarantineText(key, row.reason, conversations, !!context.orphaned, operatorLocale() === "en");
  return structuredHostNotice(entry, { text, status: context.orphaned ? "assigned" : "inbox" }, assertActive);
}

function quarantineText(key: string, reason: StartupRowReason, conversations: string, orphaned: boolean, english: boolean) {
  const orphan = !orphaned ? "" : english
    ? "\nOrphaned host: its recorded owner process is gone while the engine still runs, and re-adoption failed. A send to the conversation stops it after a bounded grace and resumes it; otherwise stop or rotate it."
    : "\nОсиротілий хост: процес-власник уже завершився, а двигун ще працює, і повторне прийняття не вдалося. Повідомлення в цю розмову зупинить його після обмеженої паузи й відновить; інакше зупиніть або замініть його.";
  return english
    ? `Structured host startup quarantine\n\n${key}${conversations}\nReason: ${reason}. Only this row retries with bounded backoff.${orphan}`
    : `Карантин запуску structured-хоста\n\n${key}${conversations}\nПричина: ${reason}. Повторюється лише цей рядок із обмеженою затримкою.${orphan}`;
}

/** The alarm for an orphan that no startup pass adopted or quarantined: its
 * engine still runs while its recorded owner process is gone, typically
 * after a release handover. It shares the row's one card with the quarantine
 * notice, so a row never carries two, and it is assigned so the project's
 * seat is woken. `refusal` is set when a send's recovery could not stop it,
 * and says why. */
export async function orphanedHostNotice(entry: Pick<AgentRegistryEntry, "key" | "cwd">, conversationIds: readonly string[], assertActive = () => {},
  refusal: string | null = null): Promise<void> {
  const key = `${entry.key.engine}:${entry.key.sessionId}`;
  const conversations = conversationIds.length ? `\n${conversationIds.join("\n")}` : "";
  const text = orphanText(key, conversations, refusal, operatorLocale() === "en");
  return structuredHostNotice(entry, { text, status: "assigned" }, assertActive);
}

function orphanText(key: string, conversations: string, refusal: string | null, english: boolean) {
  const next = refusal === null
    ? english
      ? "A send to the conversation stops it after a bounded grace and resumes it; otherwise stop or rotate it."
      : "Повідомлення в цю розмову зупинить його після обмеженої паузи й відновить; інакше зупиніть або замініть його."
    : english
      ? `A send could not stop it: ${refusal}. Stop or rotate it.`
      : `Повідомлення не змогло його зупинити: ${refusal}. Зупиніть або замініть його.`;
  return english
    ? `Orphaned structured host\n\n${key}${conversations}\nIts recorded owner process is gone while the engine still runs, and nothing here can re-adopt it. ${next}`
    : `Осиротілий structured-хост\n\n${key}${conversations}\nПроцес-власник уже завершився, а двигун ще працює, і повторно прийняти його тут неможливо. ${next}`;
}

// A deterministic id locates a candidate. It does not grant permission to
// overwrite it. Older cards have no origin marker. Match the complete output
// of either writer, including after a locale switch, before updating or closing.
function ownsNotice(task: BoardTask, key: string): boolean {
  if (task.chosen || task.hold || task.statusBy || task.assignments.length || task.cloudStarts?.length
    || task.details || task.note || task.summary || task.steps?.length || !runsHere(task)
    || task.source || task.origin || task.dueAt || task.attachments?.length || task.progress
    || task.handover || task.workLinks?.length || task.findingKey || task.proactive
    || task.accounting?.holds?.length || task.accounting?.accepted || task.status === "blocked") return false;
  // Done hides unanswered forms. Decided rounds still go through the normal
  // completion guard so a pending delivery keeps cleanup retryable.
  const review = task.prototypeReview ?? prototypeReviewSummary(task.prototypeReviews ?? []) ?? task.prototypeReviewReplica?.summary;
  if (currentPrototypeSummary(review)?.waitingReviewId) return false;
  // A peer status-only move carries neither statusBy nor a new text stamp.
  const stamp = task.sync?.s.status;
  if (stamp && stamp.slice(-8) !== linkedContext().self?.prefix) return false;
  const lines = task.text.split("\n");
  if (lines[2] !== key) return false;
  const english = lines[0] === "Structured host startup quarantine" || lines[0] === "Orphaned structured host";
  let end = 3;
  while (/^conversation_[\w-]+$/.test(lines[end] ?? "")) end++;
  const conversations = lines.slice(3, end).map(value => `\n${value}`).join("");
  // Named moves carry statusBy. For older, unattributed moves also require
  // the column emitted by the matching writer (or a completed notice).
  const assigned = task.status === "assigned" || task.status === "done";
  const inbox = task.status === "inbox" || task.status === "done";
  if (assigned && task.text === orphanText(key, conversations, null, english)) return true;
  // A refusal includes free-form diagnostics. Match both fixed parts using
  // the same translation as the writer.
  const [prefix, suffix] = orphanText(key, conversations, "\0", english).split("\0");
  if (assigned && task.text.startsWith(prefix) && task.text.endsWith(suffix)) return true;
  for (const reason of ["adoption-failed", "incumbent-owned", "missing-rollout"] as const) {
    if ((inbox && task.text === quarantineText(key, reason, conversations, false, english))
      || (assigned && task.text === quarantineText(key, reason, conversations, true, english))) return true;
  }
  return false;
}

function noticeId(hash: string) {
  return [hash.slice(0, 8), hash.slice(8, 12), `8${hash.slice(13, 16)}`, `8${hash.slice(17, 20)}`, hash.slice(20, 32)].join("-");
}

/** Writes, or with `null` closes, the row's one deterministic card. */
async function structuredHostNotice(entry: Pick<AgentRegistryEntry, "key" | "cwd">,
  notice: { text: string; status: "inbox" | "assigned" } | null, assertActive: () => void): Promise<void> {
  const key = `${entry.key.engine}:${entry.key.sessionId}`;
  const hash = id(key);
  const legacyId = `startup-quarantine-${hash.slice(0, 32)}`;
  const project = projectInfoFromCwd(entry.cwd)?.project;
  if (!project) throw new Error("structured startup quarantine project is unavailable");
  await mutateTasksAsync(tasks => {
    assertActive();
    // Independent writers can publish before either sees the other's stamps.
    // Namespace even the first linked notice, but keep reading older IDs.
    const install = linkedContext().self?.id;
    const oldPrefix = noticeId(id(`startup-quarantine:${key}`)).slice(0, -8);
    const prefix = install ? noticeId(id(`startup-quarantine:${install}:${key}`)).slice(0, -8) : oldPrefix;
    const view = taskMutationView(tasks)!;
    const generationOf = (value: string | undefined) => {
      if (!value) return 0;
      if (!/^[0-9a-f]{8}$/.test(value.slice(prefix.length))) {
        throw new Error("invalid structured startup notice generation");
      }
      return Number.parseInt(value.slice(-8), 16);
    };
    const suffix = (generation: number) => generation.toString(16).padStart(8, "0");
    const latestLocal = (base: string) => {
      const first = base + "00000001";
      let current = view.lastIdInRange(first, base + "ffffffff");
      // Stop at the first local generation even if someone has claimed it.
      while (current && !runsHere(view.get(current)!)) {
        current = view.lastIdInRange(first, base + suffix(generationOf(current) - 1));
      }
      return current;
    };
    const current = latestLocal(prefix) ?? (install ? latestLocal(oldPrefix) : undefined);
    const original = noticeId(hash);
    const owned = (taskId: string) => {
      const task = view.get(taskId);
      return task && ownsNotice(task, key) && !view.hasPipeline(taskId) ? task : undefined;
    };
    const existing = current ? owned(current) : owned(original) ?? owned(legacyId);
    if (!notice) {
      if (!existing || existing.status === "done") return { tasks: undefined, result: undefined };
      const closed = patchTask(tasks, existing.id, { status: "done" });
      if (!closed.ok) throw new Error(closed.error);
      return { tasks: closed.tasks, result: undefined };
    }
    const { text, status } = notice;
    if (existing) {
      // A card someone already moved is not owned, so it stays where it is.
      if (existing.text === text && existing.status === status) {
        return { tasks: undefined, result: undefined };
      }
      const updated = patchTask(tasks, existing.id, { text, status });
      if (!updated.ok) throw new Error(updated.error);
      return { tasks: updated.tasks, result: undefined };
    }
    // Deleting a task can leave either a linked tombstone or a pipeline
    // binding behind. Neither identity is available for a new alarm.
    const first = prefix + "00000001";
    const last = prefix + "ffffffff";
    const generation = 1 + Math.max(
      generationOf(view.lastIdInRange(first, last)),
      generationOf(view.lastIdInRange(first, last, "deleted")),
      generationOf(view.lastIdInRange(first, last, "pipelines")),
    );
    if (generation > 0xffffffff) throw new Error("structured startup notice generations exhausted");
    const nextId = install || generation > 1 || view.get(original) || view.hasPipeline(original)
      || view.lastIdInRange(original, original, "deleted") ? prefix + suffix(generation) : original;
    const input = { project, text, placement: "unplaced" as const };
    const deps = { id: () => nextId };
    let created = createTask(tasks, input, [], deps);
    if (!created.ok && created.code === "TASK_BOARD_FULL") {
      created = createTask(tasks, { ...input, board: "hidden" }, [], deps);
    }
    if (!created.ok) throw new Error(created.error);
    if (status === "inbox") return { tasks: created.tasks, result: undefined };
    const assigned = patchTask(created.tasks, nextId, { status });
    if (!assigned.ok) throw new Error(assigned.error);
    return { tasks: assigned.tasks, result: undefined };
  }, statePath("tasks.json"));
}
