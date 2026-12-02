import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { engineForgeWriteEnv } from "@/lib/git/agentForgeCredentials";
import { controllerCommitIdentityEnv } from "@/lib/git/controllerCommitIdentity";
import { signalDetachedProcessGroup } from "@/lib/processGroup";
import { FORGE_PUSH_BASE } from "../../../../bin/forge-app-token.mjs";
import { parseManifest, PROFILE_REF, ProfileError } from "./format";
import { objectId } from "./repository";
import type { ProfileStorage } from "./contract";

type RemoteStorage = Extract<ProfileStorage, { kind: "remote" }>;
const failure = (code: string) => new ProfileError(code, 503);
export function remoteAddress(raw: string) {
  const invalid = () => new ProfileError("invalid_remote", 400);
  if (!raw || raw.length > 2048 || /[\s\\%?#]/u.test(raw)) throw invalid();
  const scp = /^([\w.-]+@[\w.-]+):([\w./-]+)$/u.exec(raw);
  const value = scp ? "ssh://" + scp[1] + "/" + scp[2] : raw;
  if (!/^(https|ssh):\/\//u.test(value) || /\/(?:\.{1,2})(?:\/|$)/u.test(value)) throw invalid();
  let address: URL;
  try { address = new URL(value); } catch { throw invalid(); }
  if (address.password || (address.protocol === "https:" && address.username)
    || (address.username && !/^[\w][\w.-]*$/u.test(address.username))
    || !/^[a-z0-9][a-z0-9.-]*$/iu.test(address.hostname)
    || !/^\/(?:[\w.-]+\/)*[\w.-]+$/u.test(address.pathname)) throw invalid();
  const host = address.hostname.toLowerCase().replace(/\.$/u, "");
  address.hostname = host;
  const github = ["github.com", "www.github.com", "ssh.github.com"].includes(host);
  if (github) {
    const standardPort = !address.port || (address.protocol === "ssh:"
      && (address.port === "22" || (host === "ssh.github.com" && address.port === "443")));
    if (!standardPort || !/^\/[\w.-]+\/[\w.-]+$/u.test(address.pathname)) throw invalid();
  }
  const https = new URL("https://" + (github ? "github.com" : host) + address.pathname);
  if (address.protocol === "https:") https.port = address.port;
  const slug = address.pathname.slice(1).replace(/\.git$/iu, "");
  return { url: scp ? scp[1].split("@")[0] + "@" + host + ":" + scp[2] : address.href, https: https.href, github, slug };
}

interface Output { code: number | null; text: string }
/** A single clock covers transport helpers, both privacy checks and CAS retries.
    Child stderr may contain credentials or a private path. Never persist it. */
export class ProfileTransport {
  constructor(readonly directory: string, readonly deadline: number) {}

  async command(executable: string, args: string[], env: NodeJS.ProcessEnv, cwd = this.directory): Promise<Output> {
    const remaining = this.deadline - Date.now();
    if (remaining <= 0) throw failure("git_deadline");
    return new Promise((resolve, reject) => {
      const child = spawn(executable, args, { cwd, env, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "ignore"] });
      let error: ProfileError | undefined;
      const stop = (code: string) => {
        if (error) return;
        error = failure(code);
        signalDetachedProcessGroup(child, "SIGKILL");
      };
      const timer = setTimeout(() => stop("git_deadline"), remaining);
      const chunks: Buffer[] = [];
      let bytes = 0;
      child.stdout.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) stop("remote_output_limit");
        else chunks.push(chunk);
      });
      child.once("error", () => { error ??= failure("remote_command_unavailable"); });
      child.once("close", code => {
        clearTimeout(timer);
        if (error) reject(error);
        else resolve({ code, text: Buffer.concat(chunks).toString("utf8").trimEnd() });
      });
    });
  }

  async anonymousRead(https: string) {
    const home = await mkdtemp(path.join(os.tmpdir(), "profile-probe-"));
    try {
      const probe = await this.command("git", ["-c", "credential.helper=", "ls-remote", "--", https, PROFILE_REF], {
        NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: "C", HOME: home, USERPROFILE: home,
        XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull,
        GIT_CEILING_DIRECTORIES: path.dirname(home), GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https",
      }, home);
      if (probe.code !== 0 && probe.code !== 128) throw failure("visibility_unknown");
      return probe.code === 0;
    } finally { await rm(home, { recursive: true, force: true }); }
  }

  async forgePrivate(slug: string) {
    const read = await this.command("gh", ["api", "--hostname", "github.com", "repos/" + slug], {
      ...process.env, ...engineForgeWriteEnv(), GH_PROMPT_DISABLED: "1",
    });
    if (read.code !== 0) throw failure("visibility_unknown");
    let info;
    try { info = JSON.parse(read.text); } catch { throw failure("visibility_unknown"); }
    if (typeof info?.private !== "boolean" || info.full_name?.toLowerCase() !== slug.toLowerCase()) throw failure("visibility_unknown");
    return info.private as boolean;
  }

  async visibility(storage: RemoteStorage): Promise<RemoteStorage["visibility"]> {
    const address = remoteAddress(storage.url);
    if (await this.anonymousRead(address.https)) throw failure("remote_public");
    if (address.github) {
      if (!await this.forgePrivate(address.slug)) throw failure("remote_public");
      return "private-verified";
    }
    if (!storage.confirmedAt) throw failure("visibility_confirmation_required");
    return "owner-confirmed";
  }

  /** Restrict protocol and refuse destination rewrites, except the publisher's
      authenticated spelling of the very same repository. */
  async transport(url: string, args: string[], beforePush?: () => Promise<void>) {
    const address = remoteAddress(url);
    const env: NodeJS.ProcessEnv = { ...process.env, ...engineForgeWriteEnv(), GIT_ALLOW_PROTOCOL: "https:ssh",
      GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: os.devNull };
    for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_NAMESPACE",
      "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_SHALLOW_FILE"]) delete env[key];
    const prefix = ["--git-dir", this.directory, "-c", "core.hooksPath=" + os.devNull, "-c", "http.followRedirects=false",
      "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "remote.profile-endpoint.url=" + url,
      "-c", "remote.profile-endpoint.mirror=false", "-c", "push.followTags=false", "-c", "push.recurseSubmodules=no", "-c", "fetch.recurseSubmodules=false"];
    const resolved = await this.command("git", [...prefix, "remote", "get-url",
      ...(beforePush ? ["--push"] : []), "--all", "profile-endpoint"], env);
    const appUrl = FORGE_PUSH_BASE + "/" + address.slug;
    if (resolved.code !== 0 || (resolved.text !== url && !(beforePush && address.github && [appUrl, appUrl + ".git"].includes(resolved.text))))
      throw failure("remote_rewritten");
    await beforePush?.();
    return this.command("git", [...prefix, ...args], env);
  }

  private local(args: string[]) {
    return this.command("git", ["--git-dir", this.directory, "-c", "core.hooksPath=" + os.devNull, ...args], {
      NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: os.devNull, GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: os.devNull, ...controllerCommitIdentityEnv(),
    });
  }

  // Keep the validated snapshot reachable for the next sync and incoming review.
  // A stale transport can never replace a snapshot retained by a newer attempt.
  async retainedHead() {
    const ref = await this.local(["for-each-ref", "--format=%(objectname)", "refs/remotes/profile/main"]);
    if (ref.code !== 0 || (ref.text && !objectId.test(ref.text))) throw failure("remote_history_unavailable");
    return ref.text || null;
  }

  async retain(head: string, expected: string | null) {
    if (head === expected) return;
    const update = await this.local(["update-ref", "refs/remotes/profile/main", head, expected ?? "0".repeat(40)]);
    if (update.code !== 0) throw failure("profile_changed");
  }

  async fetchHead(url: string, retained: string | null) {
    let refs = await this.transport(url, ["ls-remote", "--", "profile-endpoint", PROFILE_REF]);
    // An absent main is empty only if there are no other refs either.
    if (refs.code === 0 && !refs.text) refs = await this.transport(url, ["ls-remote", "--", "profile-endpoint"]);
    if (refs.code !== 0) throw failure("remote_unreachable");
    if (!refs.text) return null;
    const head = refs.text.split("\n").map(line => line.split("\t")).find(([, ref]) => ref === PROFILE_REF)?.[0];
    if (!head || !objectId.test(head)) throw failure("not_profile_repository");
    if (retained === head) return head;
    const fetch = await this.transport(url, ["fetch", "--no-tags", "--no-write-fetch-head", "--", "profile-endpoint", head]);
    if (fetch.code !== 0) throw failure("remote_fetch_failed");
    const manifest = await this.local(["show", head + ":profile.json"]);
    if (manifest.code !== 0) throw failure("not_profile_repository");
    parseManifest(manifest.text);
    return head;
  }

  async ancestor(older: string, newer: string) {
    const result = await this.local(["merge-base", "--is-ancestor", older, newer]);
    if (result.code !== 0 && result.code !== 1) throw failure("remote_history_unavailable");
    return result.code === 0;
  }

  async containsPending(head: string, remote: string) {
    if (head === remote) return true;
    // The remote was fetched. A never-delivered, unreachable candidate may
    // already have been pruned during a long interruption.
    const exists = await this.local(["cat-file", "-e", head + "^{commit}"]);
    return exists.code === 0 && this.ancestor(head, remote);
  }

  async candidate(local: string, remote: string | null, machine: string) {
    if (!remote || await this.ancestor(remote, local)) return local;
    if (await this.ancestor(local, remote)) return remote;
    const common = await this.local(["merge-base", local, remote]);
    if (common.code !== 0 || !objectId.test(common.text)) throw failure("profile_join_required");
    // Only combine disjoint outgoing paths here. Overlapping edits await
    // the owner's rule reconciliation, even if Git could merge text lines.
    const paths = async (head: string) => {
      const diff = await this.local(["diff", "--no-renames", "--name-only", "-z", common.text, head]);
      if (diff.code !== 0) throw failure("remote_history_unavailable");
      return diff.text.split("\0").filter(Boolean);
    };
    // A move changes the path but keeps its rule id.
    const incoming = new Set((await paths(remote)).map(file => path.posix.basename(file)));
    if ((await paths(local)).some(file => incoming.has(path.posix.basename(file)))) throw failure("profile_merge_required");
    const tree = await this.local(["merge-tree", "--write-tree", "--no-messages", remote, local]);
    if (tree.code !== 0 || !objectId.test(tree.text)) throw failure("profile_merge_required");
    const diff = await this.local(["diff", "--no-renames", "--name-status", remote, tree.text, "--", "*.md"]);
    if (diff.code !== 0) throw failure("remote_merge_failed");
    const counts = { machine, added: 0, changed: 0, removed: 0 };
    for (const line of diff.text.split("\n").filter(Boolean)) {
      if (line.startsWith("A\t")) counts.added++;
      else if (line.startsWith("D\t")) counts.removed++;
      else counts.changed++;
    }
    const merged = await this.local(["commit-tree", tree.text, "-p", remote, "-p", local, "-m", "Sync learned rules on " + machine,
      "-m", JSON.stringify(counts)]);
    if (merged.code !== 0 || !objectId.test(merged.text)) throw failure("remote_merge_failed");
    return merged.text;
  }

  async push(url: string, head: string, expected: string | null, beforePush: () => Promise<void>) {
    const result = await this.transport(url, ["push", "--porcelain", "--force-with-lease=" + PROFILE_REF + ":" + (expected ?? ""),
      "--", "profile-endpoint", head + ":" + PROFILE_REF], beforePush);
    return result.code === 0;
  }
}
