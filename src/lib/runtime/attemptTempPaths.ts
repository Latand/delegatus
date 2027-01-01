import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Two `device:inode` identities that name the same inode, whatever device
 * number each was read under. */
export function sameAttemptInode(left: string, right: string): boolean {
  const inode = (identity: string) => /^\d+:(\d+)$/.exec(identity)?.[1];
  return inode(left) !== undefined && inode(left) === inode(right);
}

/** Shared by allocation and disk admission, before a random root exists. */
export function attemptTempConfigParent(source: Readonly<Record<string, string | undefined>> = process.env): string {
  return path.join(source.HOME || process.env.HOME || os.homedir(), ".cache", "delegatus", "attempt-temp");
}

/** Written beside the owner marker when a launch registers its root. The marker
 * reads the same in every installation; this names the one state directory and
 * the one launch the root was created for. It is the text of a link that leads
 * nowhere, so it takes no block of the root's allocation. */
export const ATTEMPT_BINDING = ".delegatus-attempt-binding";
export type AttemptBinding = "bound" | "absent" | "mismatch" | "unreadable";
export function attemptBindingDigest(state: string, owner: { directory: string; launchId: string; pipelineId: string | null; identity: string }): string {
  // The inode alone: a device can be renumbered under an unchanged directory.
  return createHash("sha256").update(JSON.stringify([fs.realpathSync(state), path.resolve(owner.directory), owner.identity.split(":")[1],
    owner.launchId, owner.pipelineId])).digest("hex").slice(0, 40);
}
export function writeAttemptBinding(directory: string, digest: string) {
  // Windows asks for a privilege to create links, and has no container path.
  if (process.platform !== "win32") fs.symlinkSync(digest, path.join(directory, ATTEMPT_BINDING));
}
/** Roots of releases before the binding carry none, and the last step of a
 * removal takes it; both read as `absent`. Something else at its name is a
 * mismatch. A root that refuses the question has answered nothing. */
export function readAttemptBinding(directory: string, digest: string): AttemptBinding {
  try { return fs.readlinkSync(path.join(directory, ATTEMPT_BINDING)) === digest ? "bound" : "mismatch"; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? "absent" : code === "EINVAL" ? "mismatch" : "unreadable";
  }
}
