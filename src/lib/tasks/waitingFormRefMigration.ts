import { isLegatusProject } from "@/lib/projects/serviceProject";
import path from "node:path";
import { projectAliasResolver } from "@/lib/projects/aliases";
import { WORKTREE_RECOVERY_COLLECTION } from "@/lib/projects/worktreeRecoveryStore";
import { loadSeatRoundMigrationEvidence, SEAT_DECISIONS_COLLECTION, SEAT_DECISION_HISTORY_COLLECTION } from "@/lib/prototypeReview/seatRounds";
import { BACKUP_DIRECTORY, backupDatabase, stateDatabases } from "@/lib/state/durability";
import { waitForStateLock } from "@/lib/state/lockWait";
import { readStateCollectionRevisions } from "@/lib/state/sqliteStateStore";
import { assertStateStartupMutation } from "@/lib/stateOwnership";
import { readMutationTask } from "./mutationView";
import { hasTaskMigration, loadTasksFile, mutateTasksFile, prepareTaskRows, TASKS_FILE } from "./store";
import type { BoardTask, TaskHold } from "./types";

export const WAITING_FORM_REF_MIGRATION = "waiting-form-refs-v1";
const operation = "Waiting form reference migration";
const evidenceCollections = ["tasks", SEAT_DECISIONS_COLLECTION, SEAT_DECISION_HISTORY_COLLECTION, "project_aliases", WORKTREE_RECOVERY_COLLECTION];
// The old MCP formatter emitted exactly eight hexadecimal digits after the tag.
const abbreviatedFormId = /^pr_[a-f0-9]{8}$/;
const fullFormId = /^pr_[a-f0-9]{32}$/;

type Form = { id: string; createdAt: string };
type LegacyHold = TaskHold & { ref: string };

function resolveLegacyHold(task: BoardTask, hold: LegacyHold, seatForms: readonly Form[], evictedSeatForms: readonly Form[],
  deletedSeatPrefix: boolean, canonical: (project: string) => string): { id: string } | { reason: string } {
  const matches = [...seatForms];

  // Task forms need the actual carrier and its binding. A summary alone
  // cannot establish that the retained history has a single matching round.
  const replica = task.prototypeReviews ? undefined : task.prototypeReviewReplica;
  const history = task.prototypeReviews ?? replica?.rounds ?? [];
  const summary = replica?.summary ?? task.prototypeReview;
  if (!Array.isArray(history) || replica?.historyTruncated || task.prototypeReviewHistoryTruncated
    || (summary && summary.rounds > history.length)) return { reason: "incomplete-task-history" };
  for (const round of history) {
    if (typeof round?.id !== "string") return { reason: "incomplete-task-history" };
    if (!fullFormId.test(round.id) || !round.id.startsWith(hold.ref)) continue;
    if (round.taskId !== task.id || canonical(round.project) !== task.project) return { reason: "task-form-binding" };
    matches.push(round);
  }
  const evicted = [...evictedSeatForms, ...(task.prototypeReviewEvictions ?? []).filter(form =>
    form.id.startsWith(hold.ref) && canonical(form.project) === task.project)];
  if ([...matches, ...evicted].some(form => typeof form.createdAt !== "string" || !Number.isFinite(Date.parse(form.createdAt)))) {
    return { reason: "unknown-form-creation-time" };
  }
  if (evicted.length) return { reason: "evicted-form-history" };
  // A legacy deletion records the identity but has no project or timestamp.
  // It can disqualify a prefix even if that ID was subsequently republished.
  if (deletedSeatPrefix) return { reason: "unscoped-seat-eviction" };
  if (matches.length > 1) return { reason: "ambiguous" };
  const [form] = matches;
  if (!form) return { reason: "no-matching-form" };
  // Older task writers dropped rounds inside the task row. The task change
  // log contains the task key, so it cannot prove which round IDs survived.
  if (history.length) return { reason: "unproven-task-retention-history" };
  // The hold's start is not a timestamp for ref edits. Use it only as a
  // conservative bound on a candidate, never to eliminate a collision.
  if (!(Date.parse(form.createdAt) < Date.parse(hold.since))) return { reason: "form-not-older-than-hold" };
  return { id: form.id };
}

/** Run in the leased startup worker. Commit the replacements and receipt in
 * one task transaction, after backing up and rechecking the evidence. */
export async function migrateWaitingFormRefsAtStartup(now = new Date().toISOString()): Promise<number> {
  const directory = path.dirname(TASKS_FILE);
  assertStateStartupMutation(directory, operation);
  if (hasTaskMigration(WAITING_FORM_REF_MIGRATION)) return 0;
  await waitForStateLock("tasks.waiting-form-refs", () => prepareTaskRows());
  const database = stateDatabases(directory).find(db => db.name === "state.sqlite");
  if (!database?.backup) throw new Error(`${operation} requires a backed-up state database`);

  const before = readStateCollectionRevisions(database.filename, evidenceCollections);
  const initial = loadTasksFile();
  const canonical = projectAliasResolver();
  const seatByPrefix = new Map<string, Form[]>();
  const evictedSeatByPrefix = new Map<string, Form[]>();
  const deletedSeatPrefixes = new Set<string>();
  let seatEvidenceComplete = true;
  const key = (project: string, ref: string) => JSON.stringify([project, ref]);
  const candidates = initial.tasks.flatMap(task => {
    if (isLegatusProject(task.project)) return [];
    const hold = task.hold;
    return hold?.kind === "operator" && hold.ref && abbreviatedFormId.test(hold.ref)
      ? [{ task, hold: { ...hold, ref: hold.ref } }] : [];
  });
  if (candidates.length) {
    const evidence = loadSeatRoundMigrationEvidence();
    seatEvidenceComplete = evidence.complete;
    for (const id of evidence.deletedIds) deletedSeatPrefixes.add(id.slice(0, 11));
    for (const round of evidence.rounds) {
      const group = key(canonical(round.project), round.id.slice(0, 11));
      const forms = seatByPrefix.get(group) ?? [];
      forms.push(round);
      seatByPrefix.set(group, forms);
    }
    for (const round of evidence.evicted) {
      const group = key(canonical(round.project), round.id.slice(0, 11));
      const forms = evictedSeatByPrefix.get(group) ?? [];
      forms.push(round);
      evictedSeatByPrefix.set(group, forms);
    }
  }

  const replacements = new Map<string, string>();
  const skipped = new Map<string, string>();
  for (const { task, hold } of candidates) {
    const group = key(task.project, hold.ref);
    const result = task.steps?.some(step => step.id === hold.ref) ? { reason: "exact-checklist-step" }
      : !seatEvidenceComplete ? { reason: "incomplete-seat-history" }
      : resolveLegacyHold(task, hold, seatByPrefix.get(group) ?? [], evictedSeatByPrefix.get(group) ?? [], deletedSeatPrefixes.has(hold.ref), canonical);
    if ("id" in result) replacements.set(task.id, result.id);
    else skipped.set(task.id, result.reason);
  }

  if (replacements.size) {
    const backup = backupDatabase({ ...database, backup: { ...database.backup, intervalMs: 0 } }, {
      backupDirectory: path.join(directory, BACKUP_DIRECTORY),
    });
    if (backup.state !== "taken") {
      const reason = backup.state === "failed" ? `failed: ${backup.detail}` : backup.state;
      throw new Error(`${operation} backup refused: ${reason}`);
    }
  }

  const applied = await waitForStateLock("tasks.waiting-form-refs", () => {
    assertStateStartupMutation(directory, operation);
    return mutateTasksFile(state => {
      if (state.migrations?.[WAITING_FORM_REF_MIGRATION]) return { state: undefined, result: false };
      const current = readStateCollectionRevisions(database.filename, evidenceCollections);
      if (evidenceCollections.some(name => current.get(name) !== before.get(name))) {
        throw new Error(`${operation} evidence changed; retry startup`);
      }
      for (const [taskId, ref] of replacements) {
        const task = readMutationTask(state.tasks, taskId);
        if (!task?.hold) throw new Error(`${operation} lost a task hold`);
        task.hold.ref = ref;
      }
      return { state: { ...state, migrations: { ...state.migrations, [WAITING_FORM_REF_MIGRATION]: now } }, result: true };
    });
  });
  if (!applied) return 0;
  for (const [taskId, reason] of skipped) console.warn("[tasks waiting-form-refs] kept reference", { taskId, reason });
  console.info(`[tasks waiting-form-refs] migrated ${replacements.size}; kept ${skipped.size}`);
  return replacements.size;
}
