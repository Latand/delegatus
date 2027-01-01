import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import { writeJsonDurablyIfCurrent } from "@/lib/state/durableJson";
import type { ExecPort } from "@/lib/workflows/provision";
import type { CloudStageAttempt } from "./cloudStage";
import { CONTROLLER_ARTIFACT_DIRECTORY } from "./controllerArtifacts";
import { acquirePublicationFileLock, releasePublicationFileLock } from "./git";

type Patch = NonNullable<CloudStageAttempt["patch"]>;
const MAX_PATCH_BYTES = 16 * 1024 * 1024;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const patchFile = (directory: string, hash: string) => path.join(directory, `${hash}.patch`);

export type PreparedCloudDiff = { patch: Patch; observed: NonNullable<CloudStageAttempt["observed"]> };

/** Bridge the interval between private-index verification and the pipeline
 * checkpoint. A bare .patch may be incomplete or a legacy reconstruction.
 * Only this attempt's terminal export can supply a pending receipt. */
export function pendingCloudDiff(directory: string, binding: string) {
  const file = path.join(directory, "pending.json");
  const checksum = ({ patch, observed }: PreparedCloudDiff) =>
    digest(JSON.stringify([binding, patch.digest, patch.tree, observed.state, observed.at]));
  return {
    async save(receipt: PreparedCloudDiff, assertCurrent: () => void) {
      await writeJsonDurablyIfCurrent(file, { ...receipt, checksum: checksum(receipt) }, () => { assertCurrent(); return true; });
    },
    async read(): Promise<PreparedCloudDiff | null> {
      let text: string;
      try { text = await fs.readFile(file, "utf8"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
      let record;
      try { record = JSON.parse(text); }
      catch { throw new Error("Codex Cloud pending diff receipt is unreadable"); }
      const { digest: hash, tree } = record?.patch ?? {};
      const { state, at } = record?.observed ?? {};
      const receipt = { patch: { digest: hash, tree }, observed: { state, at } };
      if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash) || typeof tree !== "string" || !/^[a-f0-9]{40}$/.test(tree)
        || state !== "completed" && state !== "failed" || typeof at !== "string" || !Number.isFinite(Date.parse(at))
        || record.checksum !== checksum(receipt)) throw new Error("Codex Cloud pending diff receipt mismatch");
      const bytes = createHash("sha256");
      for await (const chunk of createReadStream(patchFile(directory, hash), { end: MAX_PATCH_BYTES })) bytes.update(chunk);
      if (bytes.digest("hex") !== hash) throw new Error("Codex Cloud pending diff bytes mismatch");
      return receipt;
    },
    clear: () => fs.rm(file, { force: true }),
  };
}

/** Build the expected tree in a private index before touching the lane. The
 * receipt and bytes survive a controller restart at the application seam. */
export async function prepareCloudPatch(directory: string, patch: string, head: string, cwd: string,
  exec: ExecPort, assertCurrent: () => void, label = "Codex Cloud"): Promise<Patch> {
  if (Buffer.byteLength(patch) > MAX_PATCH_BYTES) throw new Error(`${label} diff exceeded its byte limit`);
  assertCurrent();
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const hash = digest(patch), file = patchFile(directory, hash);
  await fs.writeFile(file, patch, { mode: 0o600, flush: true });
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

/** Another owner is still applying this attempt's diff. Nothing was changed; the
 * caller comes back once that owner has ended. */
export class CloudPatchApplyBusy extends Error {}

/** The kernel lock of one attempt's apply, or null while an apply may still
 * write. Git inherits it, so it outlives the Viewer that started Git and is free
 * only when both have let go (#5784). A clean worktree read proves nothing
 * before that: Git checks the whole patch before it writes the first file. */
export async function holdCloudPatchApply(directory: string): Promise<{ fd: number; release: () => void } | null> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const fd = await acquirePublicationFileLock(path.join(directory, "apply.lock"));
  return fd === null ? null : { fd, release: () => releasePublicationFileLock(fd) };
}

/** The exact resulting index and worktree prove an interrupted apply landed.
 * Any partial or unrelated edit refuses recovery without discarding work. */
export async function applyCloudPatch(directory: string, patch: Patch, head: string, cwd: string,
  exec: ExecPort, assertCurrent: () => void, persist: () => void | Promise<void>, label = "Codex Cloud"): Promise<void> {
  const hold = await holdCloudPatchApply(directory);
  if (!hold) throw new CloudPatchApplyBusy(`${label} diff is still being applied by an earlier Git process`);
  try { await applyHeldCloudPatch(directory, patch, head, cwd, exec, assertCurrent, persist, label, hold.fd); }
  finally { hold.release(); }
}

async function applyHeldCloudPatch(directory: string, patch: Patch, head: string, cwd: string,
  exec: ExecPort, assertCurrent: () => void, persist: () => void | Promise<void>, label: string, lock: number): Promise<void> {
  const file = patchFile(directory, patch.digest);
  const bytes = await fs.readFile(file, "utf8");
  if (digest(bytes) !== patch.digest) throw new Error(`${label} diff receipt mismatch`);
  const git = async (args: string[], inherited?: number[]) => {
    assertCurrent();
    const result = await exec("git", args, cwd, undefined, { timeoutMs: 30_000, ...(inherited ? { additionalInheritedFds: inherited } : {}) });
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
    const applied = await git(["apply", "--index", "--whitespace=nowarn", "--", file], [lock]);
    if (applied.code !== 0) throw new Error(`${label} diff application failed; preserve the lane worktree`);
  }
  const appliedTree = await git(["write-tree"]);
  if (appliedTree.code !== 0 || appliedTree.stdout.trim() !== patch.tree) throw new Error(`${label} applied diff tree differs from its receipt`);
  patch.applied = true;
  await persist();
}
