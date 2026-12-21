import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { statePath } from "@/lib/configDir";
import { fsyncPath } from "@/lib/state/durableJson";
import { protectedPathHold, readProtectedPaths, type ProtectedPathHold } from "./protectedPaths";

/** The automatic passes that delete, each with its own plan ledger. */
export type DeletionPass = "temp-sweep" | "attempt-temp" | "worktree-sweep" | "evidence-retention" | "release-retention" | "storage-retention";

/** Where a pass records the paths it may delete, before it deletes any. */
export const deletionPlanFile = (pass: DeletionPass) => statePath("maintenance", "deletion-plans", `${pass}.ndjson`);
/** A ledger above this size moves to `<pass>.ndjson.1`, replacing the older copy. */
export const DELETION_PLAN_ROTATE_BYTES = 4 * 1024 ** 2;

export type DeletionPlanLine = {
  at: string; pass: DeletionPass; run: string; mode: "on" | "dry-run"; via?: string;
  /** Paths this run may delete, at or under. Nothing outside them is deleted. */
  planned: string[];
  /** Candidates the protected list holds, with the entry and reason that hold them. */
  protected: { path: string; protectedBy: string; reason: string }[];
};

/** The dry-run step of a deletion pass: the selection it computed, without
 * deleting, written durably before the first deletion. Removal then checks
 * each path against that recorded list and the protected list as it reads
 * at that moment. */
export class DeletionPlan {
  readonly run = randomUUID();
  private readonly planned = new Set<string>();
  private readonly holds = new Map<string, ProtectedPathHold>();

  constructor(readonly pass: DeletionPass, private readonly options: { mode: "on" | "dry-run"; via?: string; now?: () => number }) {}

  /** Records the candidates of this step: those the protected list holds are
   * recorded as such and left out. Returns once the line is on disk, or
   * throws, and then nothing of this step may be deleted. */
  admit(paths: readonly string[]): { admitted: string[]; held: Map<string, ProtectedPathHold> } {
    const list = readProtectedPaths();
    const admitted: string[] = [], held = new Map<string, ProtectedPathHold>();
    const fresh: string[] = [], skipped: DeletionPlanLine["protected"] = [];
    for (const raw of new Set(paths.map(entry => path.resolve(entry)))) {
      const hold = protectedPathHold(raw, list);
      if (hold) {
        held.set(raw, hold);
        if (!this.holds.has(raw)) skipped.push({ path: raw, protectedBy: hold.path, reason: hold.reason });
        this.holds.set(raw, hold);
        continue;
      }
      admitted.push(raw);
      if (!this.planned.has(raw)) fresh.push(raw);
    }
    if (fresh.length || skipped.length) {
      this.write({ at: new Date((this.options.now ?? Date.now)()).toISOString(), pass: this.pass, run: this.run, mode: this.options.mode,
        ...(this.options.via ? { via: this.options.via } : {}), planned: fresh, protected: skipped });
    }
    for (const entry of fresh) this.planned.add(entry);
    return { admitted, held };
  }

  /** The protected entry that holds this path now, if any. */
  hold(candidate: string): ProtectedPathHold | null {
    return protectedPathHold(candidate);
  }

  /** Whether the recorded plan names this path or one of its ancestors and
   * the protected list, read again now, still lets it go. */
  allows(candidate: string): boolean {
    const resolved = path.resolve(candidate);
    let planned = false;
    for (let current = resolved; ; current = path.dirname(current)) {
      if (this.planned.has(current)) { planned = true; break; }
      if (path.dirname(current) === current) break;
    }
    return planned && !protectedPathHold(resolved);
  }

  private write(line: DeletionPlanLine) {
    const file = deletionPlanFile(this.pass);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      if (fs.statSync(file).size >= DELETION_PLAN_ROTATE_BYTES) fs.renameSync(file, file + ".1");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
    try {
      const row = Buffer.from(`${JSON.stringify(line)}\n`);
      if (fs.writeSync(fd, row) !== row.length) throw new Error("short deletion plan write");
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fsyncPath(path.dirname(file));
  }
}

/** Reads a plan ledger, newest last, skipping a torn final line. */
export function readDeletionPlan(pass: DeletionPass): DeletionPlanLine[] {
  let text: string;
  try { text = fs.readFileSync(deletionPlanFile(pass), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  return text.split("\n").filter(Boolean).flatMap(line => {
    try { return [JSON.parse(line) as DeletionPlanLine]; } catch { return []; }
  });
}
