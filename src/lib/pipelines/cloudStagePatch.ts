import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ExecPort } from "@/lib/workflows/provision";
import type { CloudStageAttempt, RecordedFileChange } from "./cloudStage";
import { CONTROLLER_ARTIFACT_DIRECTORY } from "./controllerArtifacts";

type Patch = NonNullable<CloudStageAttempt["patch"]>;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const patchFile = (directory: string, hash: string) => path.join(directory, `${hash}.patch`);

/** Build the expected tree in a private index before touching the lane. The
 * receipt and bytes survive a controller restart at the application seam. */
export async function prepareCloudPatch(directory: string, patch: string, head: string, cwd: string,
  exec: ExecPort, assertCurrent: () => void, label = "Codex Cloud"): Promise<Patch> {
  if (Buffer.byteLength(patch) > 16 * 1024 * 1024) throw new Error(`${label} diff exceeded its byte limit`);
  assertCurrent();
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const hash = digest(patch), file = patchFile(directory, hash);
  await fs.writeFile(file, patch, { mode: 0o600 });
  const scratch = await fs.mkdtemp(path.join(directory, "index-"));
  const env = { GIT_INDEX_FILE: path.join(scratch, "index") };
  const git = async (args: string[]) => {
    assertCurrent();
    const result = await exec("git", args, cwd, env, { timeoutMs: 30_000 });
    assertCurrent();
    if (result.code !== 0) throw new Error(`${label} diff could not be prepared against the accepted head`);
    return result.stdout;
  };
  try {
    await git(["read-tree", head]);
    if (patch) await git(["apply", "--cached", "--whitespace=nowarn", "--", file]);
    const names = (await git(["diff", "--cached", "--name-only", "-z", head, "--"])).split("\0");
    if (names.some(name => name.split("/").some((_, index, parts) => parts.slice(index).join("/").startsWith(CONTROLLER_ARTIFACT_DIRECTORY)))) throw new Error(`${label} diff changes a controller-owned artifact`);
    const tree = (await git(["write-tree"])).trim();
    if (!/^[a-f0-9]{40}$/.test(tree)) throw new Error(`${label} diff tree is invalid`);
    return { digest: hash, tree };
  } finally { await fs.rm(scratch, { recursive: true, force: true }); }
}

/** The exact resulting index and worktree prove an interrupted apply landed.
 * Any partial or unrelated edit refuses recovery without discarding work. */
export async function applyCloudPatch(directory: string, patch: Patch, head: string, cwd: string,
  exec: ExecPort, assertCurrent: () => void, persist: () => void | Promise<void>, label = "Codex Cloud"): Promise<void> {
  const file = patchFile(directory, patch.digest);
  const bytes = await fs.readFile(file, "utf8");
  if (digest(bytes) !== patch.digest) throw new Error(`${label} diff receipt mismatch`);
  const git = async (args: string[]) => {
    assertCurrent();
    const result = await exec("git", args, cwd, undefined, { timeoutMs: 30_000 });
    assertCurrent();
    return result;
  };
  const current = await git(["rev-parse", "HEAD"]);
  if (current.code !== 0 || current.stdout.trim() !== head) throw new Error(`${label} diff base moved`);
  const index = await git(["write-tree"]);
  const unstaged = await git(["diff", "--quiet", "--"]);
  const untracked = await git(["ls-files", "--others", "--exclude-standard", "-z"]);
  if (index.code !== 0 || unstaged.code !== 0 || untracked.code !== 0 || untracked.stdout) throw new Error(`${label} diff requires an unchanged lane worktree`);
  if (patch.applying && index.stdout.trim() === patch.tree) {
    patch.applied = true;
    await persist();
    return;
  }
  const staged = await git(["diff", "--cached", "--quiet", head, "--"]);
  if (staged.code !== 0) throw new Error(`${label} diff requires an unchanged lane index`);
  patch.applying = true;
  await persist();
  if (bytes) {
    const applied = await git(["apply", "--index", "--whitespace=nowarn", "--", file]);
    if (applied.code !== 0) throw new Error(`${label} diff application failed; preserve the lane worktree`);
  }
  const appliedTree = await git(["write-tree"]);
  if (appliedTree.code !== 0 || appliedTree.stdout.trim() !== patch.tree) throw new Error(`${label} applied diff tree differs from its receipt`);
  patch.applied = true;
  await persist();
}

const REPLAY_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_LITERAL_PATHSPECS: "1", GIT_TERMINAL_PROMPT: "0" };
const REPLAY_CONFIG = ["-c", "core.autocrlf=false", "-c", "core.safecrlf=false", "-c", "core.fileMode=true", "-c", "core.attributesFile=/dev/null"];

/** Rebuild one Git patch from the file changes a provider recorded for a turn.
 * Each change is replayed in order over a private copy of only the touched files
 * at `head`, so an edit that builds on an earlier one applies to the right text.
 * The result is still verified against the real head by `prepareCloudPatch`.
 * Fails closed: an empty record, an unknown shape or a hunk that does not apply
 * to the file at `head` refuses, and nothing in the lane is touched. */
export async function patchFromRecordedChanges(directory: string, changes: readonly RecordedFileChange[], head: string,
  cwd: string, exec: ExecPort, assertCurrent: () => void, label = "Codex Cloud"): Promise<string> {
  if (changes.length === 0) throw new Error(`${label} recorded no file changes for the finished turn`);
  assertCurrent();
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const scratch = await fs.mkdtemp(path.join(directory, "record-"));
  const tree = path.join(scratch, "tree");
  const run = async (args: string[], where: string, env: Partial<NodeJS.ProcessEnv> = {}, what = "could not be rebuilt") => {
    assertCurrent();
    const result = await exec("git", [...REPLAY_CONFIG, ...args], where, { ...REPLAY_ENV, ...env }, { timeoutMs: 30_000 });
    assertCurrent();
    if (result.code !== 0) throw new Error(`${label} recorded file changes ${what}`);
    return result.stdout;
  };
  const inside = (relative: string) => {
    const target = path.resolve(tree, relative);
    if (target !== tree && !target.startsWith(tree + path.sep)) throw new Error(`${label} recorded file change leaves the checkout`);
    return target;
  };
  try {
    await fs.mkdir(tree, { recursive: true });
    for (const change of changes) { inside(change.path); if (change.movePath) inside(change.movePath); }
    const touched = [...new Set(changes.flatMap(change => change.movePath ? [change.path, change.movePath] : [change.path]))];
    const index = { GIT_INDEX_FILE: path.join(scratch, "index") };
    await run(["read-tree", head], cwd, index);
    const listed = await run(["ls-files", "-z", "--", ...touched], cwd, index);
    const present = listed.split("\0").filter(Boolean);
    for (let at = 0; at < present.length; at += 200) {
      await run(["checkout-index", `--prefix=${tree}/`, "--", ...present.slice(at, at + 200)], cwd, index);
    }
    await run(["init", "-q"], tree);
    await run(["add", "-f", "-A"], tree);
    const added: string[] = [];
    let patches = 0;
    for (const change of changes) {
      const target = inside(change.path);
      const exists = await fs.lstat(target).then(() => true, () => false);
      if (change.kind === "add") {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, change.diff);
        added.push(change.path);
        continue;
      }
      if (!exists) throw new Error(`${label} recorded file change names a file the checkout does not have`);
      if (change.kind === "delete") { await fs.rm(target); continue; }
      const hunks = change.diff.replace(/\n*Moved to: [^\n]*\s*$/, "\n").replace(/^--- [^\n]*\n\+\+\+ [^\n]*\n/, "");
      if (hunks.trim()) {
        if (!hunks.startsWith("@@")) throw new Error(`${label} recorded file change is not a unified diff`);
        const file = path.join(scratch, `change-${patches++}.patch`);
        await fs.writeFile(file, `--- a/${change.path}\n+++ b/${change.path}\n${hunks.endsWith("\n") ? hunks : hunks + "\n"}`);
        await run(["apply", "--whitespace=nowarn", "--", file], tree, {}, "do not apply to the accepted head");
      }
      if (change.movePath) {
        const moved = inside(change.movePath);
        await fs.mkdir(path.dirname(moved), { recursive: true });
        await fs.rename(target, moved);
        added.push(change.movePath);
      }
    }
    if (added.length) {
      const names: string[] = [];
      for (const name of new Set(added)) if (!present.includes(name) && await fs.lstat(inside(name)).then(() => true, () => false)) names.push(name);
      for (let at = 0; at < names.length; at += 200) await run(["add", "-f", "-N", "--", ...names.slice(at, at + 200)], tree);
    }
    const patch = await run(["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames"], tree);
    if (!patch.trim()) throw new Error(`${label} recorded file changes produce no diff against the accepted head`);
    return patch;
  } finally { await fs.rm(scratch, { recursive: true, force: true }); }
}
