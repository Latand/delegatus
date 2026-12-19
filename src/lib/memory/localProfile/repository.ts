import type { HistoryPage, CommitCounts } from "./contract";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { controllerCommitIdentityEnv } from "@/lib/git/controllerCommitIdentity";
import { statePath } from "@/lib/configDir";
import { PROFILE_REF, ProfileError, parseProfileTree } from "./format";

const ZERO = "0".repeat(40);
export const profileId = /^[a-f0-9-]{36}$/u;
export const objectId = /^[a-f0-9]{40}$/u;
export function blobId(text: string) {
  return createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest("hex");
}

export interface CommitInfo extends CommitCounts { machine: string }

export class ProfileRepository {
  readonly directory: string;
  constructor(id: string, private readonly deadline = Date.now() + 60_000) {
    if (!profileId.test(id)) throw new ProfileError("invalid_binding", 500);
    this.directory = statePath("profiles", id + ".git");
  }

  /** Git sees no ambient repository, templates, identities, signing settings or hooks. */
  private git(args: string[], input: string | Buffer = "", directory = this.directory, trim = true): Promise<string> {
    const remaining = this.deadline - Date.now();
    if (remaining <= 0) throw new ProfileError("git_deadline", 503);
    return new Promise((resolve, reject) => {
      const child = execFile("git", ["--git-dir", directory, "-c", "core.hooksPath=/dev/null", ...args], {
        cwd: directory, encoding: "utf8", timeout: remaining, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_ATTR_NOSYSTEM: "1",
          ...controllerCommitIdentityEnv(), NODE_ENV: process.env.NODE_ENV },
      }, (error, stdout) => {
        if (!error) resolve(trim ? stdout.trimEnd() : stdout);
        else reject(new ProfileError(error.killed ? "git_deadline" : "git_" + args[0].replaceAll("-", "_"), 503));
      });
      // An early Git refusal also closes stdin. The completion callback owns its verdict.
      child.stdin?.on("error", () => {}).end(input);
    });
  }

  async initialize(directory = this.directory) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await this.git(["init", "--bare", "--initial-branch=main", "--object-format=sha1", "--template="], "", directory);
  }

  head() { return this.git(["for-each-ref", "--format=%(objectname)", PROFILE_REF]); }

  /** SQLite records the commit and its parent before moving the ref. A later
      reader can finish this exact move after a process exit. A stale reader
      cannot move a newer head backwards. */
  async settle(base: string, parent: string | null, acceptedPack: () => Buffer | null, legacyReplay?: { assertCurrent: () => void }) {
    if (!objectId.test(base) || (parent !== null && !objectId.test(parent))) throw new ProfileError("invalid_binding", 500);
    const head = await this.head();
    if (head === base) return;
    if (!legacyReplay && head !== (parent ?? "")) return head;
    try {
      const pack = acceptedPack();
      if (pack) await this.git(["unpack-objects"], pack);
      if (legacyReplay) {
        // Legacy S3 could store a shared ref as the parent. Read the original
        // commit headers so only its actual local parent can authorize replay.
        const raw = await this.git(["--no-replace-objects", "cat-file", "--batch"], base + "\n");
        const [object, ...headers] = raw.split("\n\n", 1)[0].split("\n");
        const parents = headers.filter(line => line.startsWith("parent ")).join("\n");
        if (!object.startsWith(base + " commit ") || parents !== (head ? "parent " + head : ""))
          throw new ProfileError("profile_changed", 409);
        legacyReplay.assertCurrent();
      }
      await this.git(["update-ref", PROFILE_REF, base, head || ZERO]);
    } catch (error) {
      const current = await this.head();
      if (current === base) return;
      if (legacyReplay && current !== head) throw new ProfileError("profile_changed", 409);
      throw error;
    }
  }

  /** Reapply the restored projection as a descendant. Its tree is already in
      Git and the restored SQLite index describes exactly that tree. */
  async restoreCommit(base: string, head: string, machine: string) {
    if (!objectId.test(head) || await this.git(["rev-list", "-1", base, "--not", head]) !== "")
      throw new ProfileError("profile_changed", 409);
    const changes = await this.git(["diff", "--no-renames", "--name-status", head, base, "--", "*.md"]);
    const counts = { added: 0, changed: 0, removed: 0 };
    for (const line of changes.split("\n").filter(Boolean)) {
      if (line.startsWith("A\t")) counts.added++;
      else if (line.startsWith("D\t")) counts.removed++;
      else counts.changed++;
    }
    const result = await this.packCommit(head, { machine, ...counts }, "Restore learned rules from database backup",
      git => git(["rev-parse", base + "^{tree}"]));
    return { ...result, commitCount: 1 + Number(await this.git(["rev-list", "--count", "--first-parent", head])) };
  }

  async commit(base: string | null, writes: Map<string, string>, deletes: Set<string>, info: CommitInfo) {
    if (!writes.size && !deletes.size && base) return { base, pack: null };
    return this.packCommit(base, info, `Record learned rules on ${info.machine}`, async git => {
      if (base) await git(["read-tree", base]);
      const blobs = new Map<string, string>();
      const entries: string[] = [];
      for (const file of deletes) entries.push(`0 ${ZERO}\t${file}\0`);
      for (const [file, text] of writes) {
        const hash = blobId(text);
        blobs.set(hash, text);
        entries.push(`100644 ${hash}\t${file}\0`);
      }
      // Feed all new blobs through one child. No worktree or rule files.
      if (blobs.size) await git(["fast-import", "--quiet", "--done"], [...blobs.values()]
        .map(text => `blob\ndata ${Buffer.byteLength(text)}\n${text}\n`).join("") + "done\n");
      await git(["update-index", "-z", "--index-info"], entries.join(""));
      const tree = await git(["write-tree"]);
      if (base && tree === await git(["rev-parse", base + "^{tree}"])) return null;
      return tree;
    });
  }

  private async packCommit(parent: string | null, info: CommitInfo, subject: string,
    prepareTree: (git: (args: string[], input?: string) => Promise<string>) => Promise<string | null>) {
    const temp = await mkdtemp(path.join(os.tmpdir(), "memory-profile-"));
    try {
      await this.initialize(temp);
      await writeFile(path.join(temp, "objects/info/alternates"), path.join(this.directory, "objects") + "\n");
      const git = (args: string[], input = "") => this.git(args, input, temp);
      const tree = await prepareTree(git);
      if (tree === null && parent) return { base: parent, pack: null };
      if (!tree) throw new ProfileError("invalid_tree", 500);
      const commit = await git(["commit-tree", tree, ...(parent ? ["-p", parent] : [])], `${subject}\n\n${JSON.stringify(info)}\n`);
      // The SQLite transaction retains only the accepted delta for replay.
      const prefix = path.join(temp, "accepted");
      const hash = await git(["pack-objects", "--revs", prefix], [commit, ...(parent ? ["^" + parent] : [])].join("\n") + "\n");
      return { base: commit, pack: (await readFile(prefix + "-" + hash + ".pack")).toString("base64") };
    } finally { await rm(temp, { recursive: true, force: true }); }
  }

  private async history(start: string, limit = 40): Promise<HistoryPage> {
    if (!objectId.test(start)) throw new ProfileError("invalid_cursor", 400);
    const log = await this.git(["log", "--first-parent", "-n", String(limit + 1), "--format=%H%x09%cI%x09%b%x00", start]);
    const entries = log.split("\0").map(item => item.trim()).filter(Boolean).map(item => {
      const [commit, at, metadata] = item.split("\t");
      const info: CommitInfo = JSON.parse(metadata);
      return { commit, at, machine: info.machine, added: info.added, changed: info.changed, removed: info.removed };
    });
    return { commits: entries.slice(0, limit), nextCursor: entries[limit]?.commit ?? null };
  }

  async historyPage(head: string, cursor: string | null) {
    if (cursor) {
      if (!objectId.test(cursor)) throw new ProfileError("invalid_cursor", 400);
      try { await this.git(["merge-base", "--is-ancestor", cursor, head]); }
      catch { throw new ProfileError("invalid_cursor", 400); }
    }
    return this.history(cursor ?? head);
  }

  async remoteUrls() {
    const remotes = (await this.git(["remote"])).split("\n").filter(Boolean);
    const urls = new Set<string>();
    for (const name of remotes) {
      for (const flags of [[], ["--push"]]) {
        const values = await this.git(["remote", "get-url", "--all", ...flags, "--", name]);
        for (const value of values.split("\n")) urls.add(value);
      }
    }
    return [...urls].sort();
  }

  /** Read one immutable commit. Batch blob reads preserve embedded and trailing whitespace. */
  async profileTree(head: string) {
    if (!objectId.test(head)) throw new ProfileError("invalid_binding", 500);
    const listing = await this.git(["ls-tree", "-rz", head]);
    const entries = listing.split("\0").filter(Boolean).map(line => {
      const match = /^100644 blob ([a-f0-9]{40})\t(.+)$/u.exec(line);
      if (!match) throw new ProfileError("invalid_tree", 422);
      return { hash: match[1], file: match[2] };
    });
    const files = new Map<string, string>();
    for (let offset = 0; offset < entries.length; offset += 128) {
      const batch = entries.slice(offset, offset + 128);
      const bytes = Buffer.from(await this.git(["cat-file", "--batch"], batch.map(e => e.hash).join("\n") + "\n", this.directory, false));
      let cursor = 0;
      for (const { hash, file } of batch) {
        const end = bytes.indexOf(10, cursor);
        const header = bytes.toString("ascii", cursor, end).split(" ");
        const size = Number(header[2]);
        if (header[0] !== hash || header[1] !== "blob" || !Number.isSafeInteger(size) || size < 0 || end + size >= bytes.length)
          throw new ProfileError("invalid_tree", 422);
        const text = bytes.toString("utf8", end + 1, end + 1 + size);
        if (blobId(text) !== hash) throw new ProfileError("invalid_tree", 422);
        files.set(file, text);
        cursor = end + size + 2;
      }
    }
    return parseProfileTree(files);
  }

  async bundle(): Promise<Response> {
    const temp = await mkdtemp(path.join(this.directory, "export-"));
    const file = path.join(temp, "profile.bundle");
    try {
      await this.git(["bundle", "create", file, PROFILE_REF]);
      await chmod(file, 0o600);
      return bundleResponse(file, temp);
    } catch (error) { await rm(temp, { recursive: true, force: true }); throw error; }
  }
}

export function bundleResponse(file: string, temp: string) {
  const stream = createReadStream(file);
  stream.once("close", () => { void rm(temp, { recursive: true, force: true }).catch(() => {}); });
  const reader = Readable.toWeb(stream).getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await reader.read();
      if (chunk.done) controller.close();
      else controller.enqueue(chunk.value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  return new Response(body, { headers: {
    "Cache-Control": "no-store", "Content-Type": "application/octet-stream",
    "Content-Disposition": 'attachment; filename="memory-profile.bundle"',
  } });
}
