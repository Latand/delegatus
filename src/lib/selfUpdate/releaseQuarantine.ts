/* A deploy builds its target in `releases/<sha12>`. The documented checkout
   procedure (docs/deploy-checkout.md) builds there too, by hand, and records
   no provenance the self-update runner can verify. On 18.12 such a build sat
   at the target's path, the runner could not prove its ignored contents were
   its own, and the deploy failed in one second.

   A directory at the target's path that the runner cannot prove its own is
   moved, whole, to `quarantine/` beside `releases`, and the target is checked
   out fresh at its own path. Nothing is deleted, and neither release
   retention nor the worktree sweep removes a quarantined tree. A directory
   the published pointer names, or one a live process uses, stays where it is,
   and the deploy stops with that reason. */
import { realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, resolve, sep } from "node:path";

import { parseWorktreeList } from "@/lib/pipelines/worktreeSweep";
import { runGit } from "./git";
import { withSelfObservation, type RetentionScan } from "./retentionInspection";

/** Where the existing directory went, or why it stays at the target's path. */
export type ReleaseQuarantine = { moved: string } | { kept: string };

export interface ReleaseQuarantineContext {
  /** The install checkout the release worktrees are registered under. */
  checkout: string;
  /** The published release pointer; the release it names is never moved. */
  releasePointer?: string;
}

export interface ReleaseQuarantinePorts {
  /** Processes that use paths under `directory`: the release retention inventory. */
  scan(directory: string): Promise<RetentionScan>;
  git?: typeof runGit;
  now?(): number;
}

/** The quarantine beside a releases directory. Release retention scans only
    `releases/`, so nothing it does reaches a quarantined tree. */
export function releaseQuarantineDir(releasesDir: string): string {
  return join(dirname(resolve(releasesDir)), "quarantine");
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const under = (entry: string, directory: string) => entry === directory || entry.startsWith(directory + sep);
function physical(entry: string): string {
  try { return realpathSync(entry); } catch { return entry; }
}

/** The first process that holds `directory`, as the reason it stays. A process
    the inventory could not read holds every root it may reach. */
export function releaseHolder(scan: RetentionScan, directory: string): string | null {
  const uncertain = scan.uncertain?.find(row => row.roots.some(root => under(root, directory) || under(directory, root)));
  if (uncertain) return `process ${uncertain.pid} could not be inspected (${uncertain.reason})`;
  for (const proc of scan.processes) {
    const holds = proc.paths.some(entry => {
      const target = entry.replace(/ \(deleted\)$/, "");
      return under(target, directory) || under(physical(target), directory);
    }) || proc.references?.some(entry => entry.includes(directory));
    if (holds) return `process ${proc.pid} uses it`;
  }
  return null;
}

async function publishedDirectory(pointer: string): Promise<string | null> {
  let text: string;
  try { text = await fs.readFile(pointer, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const parsed = JSON.parse(text) as { dir?: unknown };
  return typeof parsed.dir === "string" ? parsed.dir : null;
}

export async function quarantineRelease(directory: string, context: ReleaseQuarantineContext,
  ports: ReleaseQuarantinePorts): Promise<ReleaseQuarantine> {
  const git = ports.git ?? runGit;
  const dir = resolve(directory);
  let before;
  try { before = await fs.lstat(dir); } catch (error) { return { kept: `it cannot be inspected (${message(error)})` }; }
  if (!before.isDirectory()) return { kept: "it is not a directory" };
  const real = physical(dir);
  if (context.releasePointer) {
    let published: string | null;
    try { published = await publishedDirectory(context.releasePointer); }
    catch (error) { return { kept: `the release pointer cannot be read, so it may be the published release (${message(error)})` }; }
    if (published && (resolve(published) === dir || physical(resolve(published)) === real)) return { kept: "it is the published release" };
  }
  let scan: RetentionScan;
  try { scan = withSelfObservation(await ports.scan(real), real); }
  catch (error) { return { kept: `the processes that may use it could not be inspected (${message(error)})` }; }
  if (!scan.complete) return { kept: "the process inventory is incomplete" };
  const holder = releaseHolder(scan, real) ?? (real === dir ? null : releaseHolder(scan, dir));
  if (holder) return { kept: holder };
  let after;
  try { after = await fs.lstat(dir); } catch (error) { return { kept: `it changed while it was inspected (${message(error)})` }; }
  if (after.dev !== before.dev || after.ino !== before.ino || !after.isDirectory()) return { kept: "it changed while it was inspected" };

  const stamp = new Date(ports.now?.() ?? Date.now()).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const destination = join(releaseQuarantineDir(dirname(dir)), `${basename(dir)}-${stamp}-${randomBytes(3).toString("hex")}`);
  try { await fs.mkdir(dirname(destination), { recursive: true }); }
  catch (error) { return { kept: `the quarantine cannot be created (${message(error)})` }; }
  // A linked worktree moves with Git so its registration follows it; a lock
  // on it is respected. Anything else is renamed within the same tree.
  const listed = await git(["worktree", "list", "--porcelain", "-z"], context.checkout);
  if (listed.code !== 0) return { kept: `the checkout's worktrees cannot be listed (${(listed.stderr || listed.stdout).trim()})` };
  const registered = parseWorktreeList(listed.stdout).some(entry => resolve(entry.path) === dir || physical(resolve(entry.path)) === real);
  if (registered) {
    const moved = await git(["worktree", "move", dir, destination], context.checkout);
    if (moved.code !== 0) return { kept: `git refused to move it (${(moved.stderr || moved.stdout).trim()})` };
  } else {
    try { await fs.rename(dir, destination); }
    catch (error) { return { kept: `it cannot be moved (${message(error)})` }; }
  }
  return { moved: destination };
}
