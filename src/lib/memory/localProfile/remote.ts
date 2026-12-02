import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { engineForgeWriteEnv } from "@/lib/git/agentForgeCredentials";
import { controllerCommitIdentityEnv } from "@/lib/git/controllerCommitIdentity";
import { signalDetachedProcessGroup } from "@/lib/processGroup";
import { appPushDestination, FORGE_PUSH_BASE, parseRepository } from "../../../../bin/forge-app-token.mjs";
import { mergeManifests, parseManifest, PROFILE_REF, ProfileError } from "./format";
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
  return { url: scp ? scp[1].split("@")[0] + "@" + host + ":" + scp[2] : address.href, https: https.href, github, slug,
    ssh: address.protocol === "ssh:" ? { host, port: address.port, user: address.username } : null };
}

interface Output { code: number | null; text: string; accessDenied?: boolean }
/** A single clock covers transport helpers, both privacy checks and CAS retries.
    Child stderr may contain credentials or a private path. Never persist it. */
export class ProfileTransport {
  private sshConfig?: { url: string; text: string };
  private readonly httpsProxy = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.all_proxy || process.env.ALL_PROXY || "";
  private readonly noProxy = process.env.no_proxy || process.env.NO_PROXY || "";
  private readonly tlsTrust = {
    GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO, GIT_SSL_CAPATH: process.env.GIT_SSL_CAPATH,
    SSL_CERT_FILE: process.env.SSL_CERT_FILE, SSL_CERT_DIR: process.env.SSL_CERT_DIR,
    CURL_CA_BUNDLE: process.env.CURL_CA_BUNDLE,
  };
  constructor(readonly directory: string, readonly deadline: number) {}

  private httpsRoute(direct: boolean) {
    // SSH uses a checked direct connection, including when its approved App
    // destination uses HTTPS. HTTPS bindings keep the route from sync start.
    const proxy = direct ? "" : this.httpsProxy;
    const bypass = direct ? "*" : this.noProxy;
    // Only pass a plain proxy endpoint into the anonymous child's environment.
    if (proxy && !/^(?:https?:\/\/)?(?:[\w.-]+|\[[\da-f:]+\])(?::\d+)?\/?$/iu.test(proxy))
      throw failure("visibility_unknown");
    return { https_proxy: proxy, HTTPS_PROXY: proxy, all_proxy: "", ALL_PROXY: "", no_proxy: bypass, NO_PROXY: bypass };
  }

  async command(executable: string, args: string[], env: NodeJS.ProcessEnv, cwd = this.directory): Promise<Output> {
    const remaining = this.deadline - Date.now();
    if (remaining <= 0) throw failure("git_deadline");
    return new Promise((resolve, reject) => {
      const probe = env.GIT_ALLOW_PROTOCOL === "https";
      const child = spawn(executable, args, { cwd, env, detached: process.platform !== "win32", stdio: ["ignore", "pipe", probe ? "pipe" : "ignore"] });
      let diagnostic = "";
      child.stderr?.on("data", (chunk: Buffer) => { diagnostic = (diagnostic + chunk.toString()).slice(-4096); });
      let error: ProfileError | undefined;
      const stop = (code: string) => {
        if (error) return;
        error = failure(code);
        signalDetachedProcessGroup(child, "SIGKILL");
      };
      const timer = setTimeout(() => stop("git_deadline"), remaining);
      const chunks: Buffer[] = [];
      let bytes = 0;
      child.stdout!.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) stop("remote_output_limit");
        else chunks.push(chunk);
      });
      child.once("error", () => { error ??= failure("remote_command_unavailable"); });
      child.once("close", code => {
        clearTimeout(timer);
        if (error) reject(error);
        else {
          const last = diagnostic.trimEnd().split("\n").at(-1) ?? "";
          const accessDenied = probe && code === 128 && (
            /^fatal: could not read Username for 'https:\/\/[^']+': terminal prompts disabled$/u.test(last)
            || /^fatal: unable to access 'https:\/\/[^']+': The requested URL returned error: (?:401|403|404)$/u.test(last)
            || /^fatal: repository 'https:\/\/[^']+' not found$/u.test(last));
          resolve({ code, text: Buffer.concat(chunks).toString("utf8").trimEnd(), accessDenied });
        }
      });
    });
  }

  async anonymousRead(https: string, direct: boolean) {
    const home = await mkdtemp(path.join(os.tmpdir(), "profile-probe-"));
    try {
      const probe = await this.command("git", ["-c", "credential.helper=", "-c", "http.followRedirects=false", "ls-remote", "--", https, PROFILE_REF], {
        ...this.tlsTrust, ...this.httpsRoute(direct),
        NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: "C", HOME: home, USERPROFILE: home,
        XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull,
        GIT_CEILING_DIRECTORIES: path.dirname(home), GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https",
      }, home);
      if (probe.code !== 0 && !probe.accessDenied) throw failure("visibility_unknown");
      return probe.code === 0;
    } finally { await rm(home, { recursive: true, force: true }); }
  }

  async forgePrivate(slug: string, direct: boolean) {
    const read = await this.command("gh", ["api", "--hostname", "github.com", "repos/" + slug], {
      ...process.env, ...engineForgeWriteEnv(), ...this.httpsRoute(direct), GH_PROMPT_DISABLED: "1",
    });
    if (read.code !== 0) throw failure("visibility_unknown");
    let info;
    try { info = JSON.parse(read.text); } catch { throw failure("visibility_unknown"); }
    if (typeof info?.private !== "boolean" || info.full_name?.toLowerCase() !== slug.toLowerCase()) throw failure("visibility_unknown");
    return info.private as boolean;
  }

  async visibility(storage: RemoteStorage): Promise<RemoteStorage["visibility"]> {
    const address = remoteAddress(storage.url);
    if (address.ssh) {
      const { host, port, user } = address.ssh;
      const config = await this.command("ssh", ["-G", ...(port ? ["-p", port] : []), ...(user ? ["-l", user] : []), host], process.env);
      const options = config.text.split(/\r?\n/u);
      if (config.code !== 0 || !options.includes("hostname " + host) || !options.includes("port " + (port || "22"))
        || !options.includes("user " + (user || os.userInfo().username))
        || options.some(line => /^proxy(?:command|jump) (?!none$)/u.test(line))) throw failure("remote_rewritten");
      // Keep the identities and host-key policy from this lookup. SSH will
      // read only these options when Git connects to the literal destination.
      const settings = options.filter(line => /^(?:identitiesonly|stricthostkeychecking|hostkeyalias|userknownhostsfile|globalknownhostsfile) /u.test(line));
      for (const line of options) {
        const identity = /^(identityfile|certificatefile|identityagent) (.+)$/u.exec(line);
        if (identity) settings.push(identity[1] + " " + JSON.stringify(identity[2]));
      }
      this.sshConfig = { url: storage.url, text: settings.join("\n") + "\n" };
    }
    if (await this.anonymousRead(address.https, !!address.ssh)) throw failure("remote_public");
    if (address.github) {
      if (!await this.forgePrivate(address.slug, !!address.ssh)) throw failure("remote_public");
      return "private-verified";
    }
    if (!storage.confirmedAt) throw failure("visibility_confirmation_required");
    return "owner-confirmed";
  }

  /** Restrict protocol and refuse destination rewrites, except the publisher's
      authenticated spelling of the very same repository. */
  private async transport(url: string, args: string[], refspec: string[], beforePush?: () => Promise<void>) {
    const address = remoteAddress(url);
    const env: NodeJS.ProcessEnv = { ...process.env, ...engineForgeWriteEnv(), GIT_ALLOW_PROTOCOL: "https:ssh",
      GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: os.devNull };
    for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_NAMESPACE",
      "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_SHALLOW_FILE"]) delete env[key];
    const resolved = await this.command("git", ["--git-dir", this.directory, "-c", "remote.profile-endpoint.url=" + url, "remote", "get-url",
      ...(beforePush ? ["--push"] : []), "--all", "profile-endpoint"], env);
    const appUrl = FORGE_PUSH_BASE + "/" + address.slug;
    const approved = (target: string) => target === url || (beforePush && address.github && [appUrl, appUrl + ".git"].includes(target));
    if (resolved.code !== 0 || !approved(resolved.text))
      throw failure("remote_rewritten");
    // The wrapper can add an exact rewrite at push time, after get-url.
    // Hand it the already resolved App spelling so it cannot rewrite it again.
    const destination = beforePush && !resolved.text.startsWith(FORGE_PUSH_BASE + "/")
      ? appPushDestination(parseRepository(resolved.text), env) ?? resolved.text : resolved.text;
    if (!approved(destination))
      throw failure("remote_rewritten");
    // Only authentication settings cross into the transfer repository. The
    // checked URL is literal there even if an include, pushurl or rewrite
    // changes while the pending push is being recorded.
    const credentials = await this.command("git", ["--git-dir", this.directory, "config", "--null", "--get-regexp", "^credential\\."], env);
    if (credentials.code !== 0 && credentials.code !== 1) throw failure("remote_command_unavailable");
    const pinned: NodeJS.ProcessEnv = { ...env };
    for (const key of Object.keys(pinned)) {
      if (key.startsWith("GIT_") && key !== "GIT_ASKPASS") delete pinned[key];
    }
    Object.assign(pinned, this.tlsTrust, this.httpsRoute(!!address.ssh), { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull, GIT_ALLOW_PROTOCOL: "https:ssh",
      GIT_TERMINAL_PROMPT: "0", GIT_SSH_VARIANT: "ssh",
      GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: os.devNull });
    const entries = credentials.text.split("\0").filter(Boolean);
    pinned.GIT_CONFIG_COUNT = String(entries.length);
    entries.forEach((entry, index) => {
      const split = entry.indexOf("\n");
      pinned["GIT_CONFIG_KEY_" + index] = split < 0 ? entry : entry.slice(0, split);
      pinned["GIT_CONFIG_VALUE_" + index] = split < 0 ? "true" : entry.slice(split + 1);
    });
    const directory = await mkdtemp(path.join(os.tmpdir(), "profile-transfer-"));
    try {
      const init = await this.command("git", ["init", "--bare", "--template=", "--object-format=sha1", "."], pinned, directory);
      if (init.code !== 0) throw failure("remote_command_unavailable");
      pinned.GIT_OBJECT_DIRECTORY = path.join(this.directory, "objects");
      if (address.ssh) {
        if (this.sshConfig?.url !== url) throw failure("visibility_unknown");
        pinned.LLV_PROFILE_SSH_CONFIG = path.join(directory, "ssh-config");
        await writeFile(pinned.LLV_PROFILE_SSH_CONFIG, this.sshConfig.text, { mode: 0o600, flag: "wx" });
        pinned.GIT_SSH_COMMAND = 'ssh -F "$LLV_PROFILE_SSH_CONFIG" -o BatchMode=yes';
      }
      await beforePush?.();
      return await this.command("git", ["--git-dir", directory, "-c", "core.hooksPath=" + os.devNull,
        "-c", "http.followRedirects=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false",
        ...args, "--", destination, ...refspec], pinned, directory);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }

  private local(args: string[], index?: string) {
    return this.command("git", ["--git-dir", this.directory, "-c", "core.hooksPath=" + os.devNull, ...args], {
      NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: os.devNull, GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: os.devNull, ...controllerCommitIdentityEnv(),
      ...(index && { GIT_INDEX_FILE: index }),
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
    let refs = await this.transport(url, ["ls-remote"], [PROFILE_REF]);
    // An absent main is empty only if there are no other refs either.
    if (refs.code === 0 && !refs.text) refs = await this.transport(url, ["ls-remote"], []);
    if (refs.code !== 0) throw failure("remote_unreachable");
    if (!refs.text) return null;
    const head = refs.text.split("\n").map(line => line.split("\t")).find(([, ref]) => ref === PROFILE_REF)?.[0];
    if (!head || !objectId.test(head)) throw failure("not_profile_repository");
    if (retained === head) return head;
    const fetch = await this.transport(url, ["fetch", "--no-tags", "--no-write-fetch-head"], [head]);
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

  private async mergeTree(base: string, local: string, remote: string, manifestChanged: boolean) {
    if (!manifestChanged) {
      const tree = await this.local(["merge-tree", "--write-tree", "--no-messages", remote, local]);
      if (tree.code !== 0 || !objectId.test(tree.text)) throw failure("profile_merge_required");
      return tree.text;
    }
    const read = async (head: string) => {
      const blob = await this.local(["show", head + ":profile.json"]);
      if (blob.code !== 0) throw failure("remote_history_unavailable");
      return parseManifest(blob.text);
    };
    const prior = await read(base);
    const manifest = mergeManifests(prior, await read(local), await read(remote));
    const directory = await mkdtemp(path.join(os.tmpdir(), "profile-merge-"));
    try {
      const index = path.join(directory, "index"), file = path.join(directory, "profile.json");
      await writeFile(file, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
      const blob = await this.local(["hash-object", "-w", "--no-filters", file]);
      if (blob.code !== 0 || !objectId.test(blob.text)) throw failure("remote_merge_failed");
      // Resolve the manifest in a private index. write-tree requires every
      // other path to have merged cleanly and leaves both parent refs alone.
      for (const args of [["read-tree", remote], ["read-tree", "-i", "-m", "--aggressive", base, remote, local],
        ["update-index", "--add", "--cacheinfo", "100644", blob.text, "profile.json"]]) {
        if ((await this.local(args, index)).code !== 0) throw failure("profile_merge_required");
      }
      // Dropping the last rule can remove its project on one install while
      // the other adds a different rule under the same project.
      const removed = Object.keys(prior.projects).filter(key => !Object.hasOwn(manifest.projects, key));
      if (removed.length) {
        const paths = removed.flatMap(key => ["projects/" + key + "/", ":(glob)roles/*/projects/" + key + "/**"]);
        const remaining = await this.local(["ls-files", "--", ...paths], index);
        if (remaining.code !== 0 || remaining.text) throw failure("profile_merge_required");
      }
      const tree = await this.local(["write-tree"], index);
      if (tree.code !== 0 || !objectId.test(tree.text)) throw failure("profile_merge_required");
      return tree.text;
    } finally { await rm(directory, { recursive: true, force: true }); }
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
    const outgoing = await paths(local);
    for (const file of outgoing) {
      if (file !== "profile.json" && incoming.has(path.posix.basename(file))) throw failure("profile_merge_required");
    }
    const tree = await this.mergeTree(common.text, local, remote, incoming.has("profile.json") || outgoing.includes("profile.json"));
    const diff = await this.local(["diff", "--no-renames", "--name-status", remote, tree, "--", "*.md"]);
    if (diff.code !== 0) throw failure("remote_merge_failed");
    const counts = { machine, added: 0, changed: 0, removed: 0 };
    for (const line of diff.text.split("\n").filter(Boolean)) {
      if (line.startsWith("A\t")) counts.added++;
      else if (line.startsWith("D\t")) counts.removed++;
      else counts.changed++;
    }
    const merged = await this.local(["commit-tree", tree, "-p", remote, "-p", local, "-m", "Sync learned rules on " + machine,
      "-m", JSON.stringify(counts)]);
    if (merged.code !== 0 || !objectId.test(merged.text)) throw failure("remote_merge_failed");
    return merged.text;
  }

  async push(url: string, head: string, expected: string | null, beforePush: () => Promise<void>) {
    const result = await this.transport(url, ["push", "--porcelain", "--force-with-lease=" + PROFILE_REF + ":" + (expected ?? "")],
      [head + ":" + PROFILE_REF], beforePush);
    return result.code === 0;
  }
}
