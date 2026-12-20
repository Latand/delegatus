import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { checkEnvironment } from "../../scripts/gate-cache";
import { createGateSandbox, isolatedEnvironment } from "../../scripts/local-gate";
import { ensureCanonicalMirror, resolveCanonicalRevision } from "./canonicalMirror";

const sandboxes: string[] = [];

afterEach(() => {
  for (const sandbox of sandboxes.splice(0)) fs.rmSync(sandbox, { recursive: true, force: true });
});

test("restart replaces an interrupted initial clone with a validated mirror", async () => {
  const deploymentDir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-canonical-mirror-"));
  sandboxes.push(deploymentDir);
  const mirrorDir = path.join(deploymentDir, "canonical.git");
  const incomingDir = `${mirrorDir}.incoming`;
  const validMirrors = new Set<string>();
  const calls: string[][] = [];
  const networkTimeouts: number[] = [];
  let cloneAttempts = 0;
  const run = async (argv: string[], options?: { timeoutMs?: number }): Promise<string> => {
    calls.push(argv);
    if (argv.includes("clone") || argv.includes("fetch")) networkTimeouts.push(options?.timeoutMs ?? 0);
    if (argv[0] === "git" && argv[1] === "clone") {
      cloneAttempts += 1;
      const destination = argv.at(-1)!;
      fs.mkdirSync(destination, { recursive: true });
      fs.writeFileSync(path.join(destination, cloneAttempts === 1 ? "partial" : "HEAD"), "fixture");
      if (cloneAttempts === 1) throw new Error("clone interrupted");
      validMirrors.add(destination);
      return "";
    }
    if (argv.includes("rev-parse")) {
      const gitDir = argv[argv.indexOf("--git-dir") + 1]!;
      if (!validMirrors.has(gitDir)) throw new Error("invalid bare repository");
      return "true";
    }
    return "";
  };

  await expect(ensureCanonicalMirror({ deploymentDir, mirrorDir, remote: "ssh://canonical" }, { run })).rejects.toThrow("clone interrupted");
  expect(fs.existsSync(mirrorDir)).toBe(false);
  expect(fs.existsSync(path.join(incomingDir, "partial"))).toBe(true);

  await ensureCanonicalMirror({ deploymentDir, mirrorDir, remote: "ssh://canonical" }, { run });

  expect(cloneAttempts).toBe(2);
  expect(fs.existsSync(path.join(mirrorDir, "HEAD"))).toBe(true);
  expect(fs.existsSync(incomingDir)).toBe(false);
  expect(calls.some((argv) => argv.includes("set-url"))).toBe(true);
  expect(calls.some((argv) => argv.includes("fetch"))).toBe(true);
  expect(networkTimeouts).toEqual([25_000, 25_000, 25_000]);
});

function resolver(objects: Record<string, string | Error>) {
  const queries: string[] = [];
  let ensured = 0;
  const run = async (argv: string[]): Promise<string> => {
    const query = argv.at(-1)!;
    queries.push(query);
    const resolved = objects[query];
    if (resolved instanceof Error) throw resolved;
    if (resolved === undefined) throw new Error("fatal: Needed a single revision");
    return resolved;
  };
  return { queries, run, ensureMirror: async () => { ensured += 1; }, ensuredCount: () => ensured };
}

test("a canonical branch ref resolves to the tip commit the mirror holds", async () => {
  const tip = "a".repeat(40);
  const fixture = resolver({ "refs/heads/main": "refs/heads/main", "refs/heads/agent/lane": "refs/heads/agent/lane",
    "refs/heads/main^{commit}": tip, "refs/heads/agent/lane^{commit}": "b".repeat(40) });

  await expect(resolveCanonicalRevision("origin/main", { mirrorDir: "/mirror", remote: "ssh://canonical" }, fixture)).resolves.toBe(tip);
  await expect(resolveCanonicalRevision("refs/heads/main", { mirrorDir: "/mirror", remote: "ssh://canonical" }, fixture)).resolves.toBe(tip);
  await expect(resolveCanonicalRevision("refs/heads/agent/lane", { mirrorDir: "/mirror", remote: "ssh://canonical" }, fixture)).resolves.toBe("b".repeat(40));
  expect(fixture.ensuredCount()).toBe(3);
});

test.each(["sha", "ref"])("a refreshed %s lookup preserves read errors and types a proved absence", async kind => {
  const sha = "a".repeat(40);
  const ref = "refs/heads/main";
  const exact = kind === "sha";
  const requested = exact ? sha : ref;
  const options = { mirrorDir: "/mirror", remote: "canonical" };
  const lookup = exact ? `--disambiguate=${sha}` : ref;
  const failure = new Error("object store read failed");
  const broken = resolver({ [lookup]: requested, [`${sha}^{}`]: "commit", [`${requested}^{commit}`]: failure });
  await expect(resolveCanonicalRevision(requested, options, broken)).rejects.toBe(failure);
  expect(broken.ensuredCount()).toBe(1);
  const absent = resolver({ [lookup]: "" });
  await expect(resolveCanonicalRevision(requested, options, absent)).rejects.toMatchObject({ code: "deploy_revision_refused",
    message: expect.stringContaining("not found in the canonical repository") });
  expect(absent.ensuredCount()).toBe(1);
});

test("a request that names neither a branch of the canonical repository nor a SHA never reaches git", async () => {
  const fixture = resolver({});

  for (const requested of ["refs/tags/v1", "main", "HEAD", "abcdef", "abcdxyz", "a".repeat(41), "refs/heads/main~1", "--upload-pack=touch"]) {
    await expect(resolveCanonicalRevision(requested, { mirrorDir: "/mirror", remote: "ssh://canonical" }, fixture))
      .rejects.toThrow("deployment revision must be origin/main, a canonical branch ref, a full commit SHA, or a unique tracked-branch prefix of at least 7 hex characters");
  }
  expect(fixture.queries).toEqual([]);
  expect(fixture.ensuredCount()).toBe(0);
});

/* #2220: a flaky resolver refused two deploy_exact_sha calls at once with
   "Could not resolve host: github.com". The mirror is real here, fetched from
   a local canonical repository, and only the resolver's answer is injected. */
function canonicalFixture() {
  const root = createGateSandbox();
  sandboxes.push(root);
  const env = isolatedEnvironment(root, checkEnvironment(process.env));
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = path.join(env.HOME!, ".gitconfig");
  env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = "2026-01-01T00:00:00Z";
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString() || `git ${args[0]} failed`);
    return result.stdout.toString().trim();
  };
  const source = path.join(root, "source");
  fs.mkdirSync(source);
  git(source, "init", "--initial-branch=main");
  git(source, "-c", "user.name=Fixture", "-c", "user.email=noreply@example.com", "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "release");
  const head = git(source, "rev-parse", "HEAD");
  const deploymentDir = path.join(root, "deployments");
  const mirrorDir = path.join(deploymentDir, "canonical.git");
  const run = async (argv: string[]): Promise<string> => {
    const [command, ...args] = argv;
    if (command !== "git") throw new Error(`unexpected command ${command}`);
    return git(root, ...args);
  };
  return { root, source, head, deploymentDir, mirrorDir, run, git };
}

test("a present exact canonical commit resolves with the fetch transport refused", async () => {
  const fixture = canonicalFixture();
  const options = { deploymentDir: fixture.deploymentDir, mirrorDir: fixture.mirrorDir, remote: fixture.source };
  await ensureCanonicalMirror(options, fixture);
  let fetches = 0;
  const run = async (argv: string[]) => {
    if (argv.includes("fetch") || argv.includes("clone")) { fetches++; throw new Error("transport refused"); }
    return fixture.run(argv);
  };
  await expect(resolveCanonicalRevision(fixture.head, options, {
    run, ensureMirror: () => ensureCanonicalMirror(options, { run }),
  })).resolves.toBe(fixture.head);
  expect(fetches).toBe(0);
});

test("absent exact commits and canonical refs still refresh and propagate fetch refusal", async () => {
  const fixture = canonicalFixture();
  const options = { deploymentDir: fixture.deploymentDir, mirrorDir: fixture.mirrorDir, remote: fixture.source };
  await ensureCanonicalMirror(options, fixture);
  let fetches = 0;
  const run = async (argv: string[]) => {
    if (argv.includes("fetch")) { fetches++; throw new Error("transport refused"); }
    return fixture.run(argv);
  };
  for (const requested of ["d".repeat(40), "origin/main", "refs/heads/main"]) {
    await expect(resolveCanonicalRevision(requested, options, {
      run, ensureMirror: () => ensureCanonicalMirror(options, { run }),
    })).rejects.toThrow("transport refused");
  }
  expect(fetches).toBe(3);
});

test("a commit in a non-bare repository cannot bypass canonical mirror preparation", async () => {
  const fixture = canonicalFixture();
  let preparations = 0;
  await expect(resolveCanonicalRevision(fixture.head, { mirrorDir: path.join(fixture.source, ".git"), remote: fixture.source }, {
    run: fixture.run,
    ensureMirror: async () => { preparations++; throw new Error("mirror preparation refused"); },
  })).rejects.toThrow("mirror preparation refused");
  expect(preparations).toBe(1);
});

test("canonical resolution fetches new commits and branch tips, preserves tag peeling and refuses other objects", async () => {
  const fixture = canonicalFixture();
  const options = { deploymentDir: fixture.deploymentDir, mirrorDir: fixture.mirrorDir, remote: fixture.source };
  const dependencies = { run: fixture.run, ensureMirror: (complete?: boolean) => ensureCanonicalMirror(options, fixture, complete) };
  await ensureCanonicalMirror(options, fixture);
  fixture.git(fixture.source, "-c", "user.name=Fixture", "-c", "user.email=noreply@example.com", "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "next release");
  const next = fixture.git(fixture.source, "rev-parse", "HEAD");
  await expect(resolveCanonicalRevision(next, options, dependencies)).resolves.toBe(next);
  expect(fixture.git(fixture.root, "--git-dir", fixture.mirrorDir, "rev-parse", "refs/heads/main")).toBe(next);
  fixture.git(fixture.root, "--git-dir", fixture.mirrorDir, "update-ref", "refs/heads/main", fixture.head);
  await expect(resolveCanonicalRevision("origin/main", options, dependencies)).resolves.toBe(next);
  fixture.git(fixture.root, "--git-dir", fixture.mirrorDir, "update-ref", "refs/heads/main", fixture.head);
  await expect(resolveCanonicalRevision("refs/heads/main", options, dependencies)).resolves.toBe(next);
  fixture.git(fixture.root, "--git-dir", fixture.mirrorDir, "-c", "user.name=Fixture", "-c", "user.email=noreply@example.com", "tag", "-a", "release", "-m", "release", next);
  const tag = fixture.git(fixture.root, "--git-dir", fixture.mirrorDir, "rev-parse", "refs/tags/release");
  await expect(resolveCanonicalRevision(tag, options, dependencies)).resolves.toBe(next);
  fixture.git(fixture.source, "branch", "release", fixture.head);
  for (const length of [7, 9, 39]) {
    await expect(resolveCanonicalRevision(fixture.head.slice(0, length).toUpperCase(), options, dependencies)).resolves.toBe(fixture.head);
  }
  const tracked = { ...options, trackedRef: "refs/heads/release" };
  for (const length of [9, 39, 40]) {
    await expect(resolveCanonicalRevision(next.slice(0, length), tracked, dependencies))
      .rejects.toMatchObject({ code: "deploy_revision_refused", message: expect.stringContaining("not found on the tracked branch") });
  }
  await expect(resolveCanonicalRevision(fixture.head, tracked, dependencies)).resolves.toBe(fixture.head);
  const tree = fixture.git(fixture.source, "rev-parse", "HEAD^{tree}");
  const blobFile = path.join(fixture.root, "blob");
  fs.writeFileSync(blobFile, "fixture");
  const blob = fixture.git(fixture.root, "--git-dir", fixture.mirrorDir, "hash-object", "-w", blobFile);
  const absent = "d".repeat(40);
  fixture.git(fixture.source, "update-ref", `refs/heads/${absent}`, next);
  for (const requested of [tree, blob, absent]) {
    await expect(resolveCanonicalRevision(requested, options, dependencies)).rejects.toThrow(`revision ${requested} not found in the canonical repository`);
  }
});

const DNS_REFUSAL = "fatal: unable to access 'https://github.com/example/delegatus.git/': Could not resolve host: github.com";

test("a fetch the resolver failed once is retried and the deploy resolves its revision (#2220)", async () => {
  const fixture = canonicalFixture();
  const options = { deploymentDir: fixture.deploymentDir, mirrorDir: fixture.mirrorDir, remote: fixture.source };
  let fetches = 0;
  const retries: string[] = [];
  const sleeps: number[] = [];
  const run = async (argv: string[]) => {
    if (argv.includes("fetch") && ++fetches === 1) throw new Error(DNS_REFUSAL);
    return fixture.run(argv);
  };
  const dependencies = {
    run,
    sleep: async (ms: number) => { sleeps.push(ms); },
    onRetry: (detail: string) => { retries.push(detail); },
  };
  const revision = await resolveCanonicalRevision("origin/main", options, {
    ...dependencies,
    ensureMirror: () => ensureCanonicalMirror(options, dependencies),
  });
  expect(revision).toBe(fixture.head);
  expect(fetches).toBe(2);
  expect(sleeps).toEqual([2_000]);
  expect(retries).toHaveLength(1);
  expect(retries[0]).toContain("DNS lookup of github.com failed");
});

test("a resolver that never answers fails the deploy naming the host, the attempts and the fix (#2220)", async () => {
  const fixture = canonicalFixture();
  const options = { deploymentDir: fixture.deploymentDir, mirrorDir: fixture.mirrorDir, remote: fixture.source };
  let fetches = 0;
  const sleeps: number[] = [];
  const run = async (argv: string[]) => {
    if (argv.includes("fetch")) { fetches += 1; throw new Error(DNS_REFUSAL); }
    return fixture.run(argv);
  };
  const failure = ensureCanonicalMirror(options, { run, sleep: async (ms: number) => { sleeps.push(ms); } });
  await expect(failure).rejects.toThrow(/DNS lookup of github\.com failed on 3 attempts/);
  await expect(failure).rejects.toThrow(/Could not resolve host: github\.com/);
  await expect(failure).rejects.toThrow(/retry the deploy once the network resolves the host/);
  expect(fetches).toBe(3);
  expect(sleeps).toEqual([2_000, 4_000]);
});

test("clone and fetch retries share one budget inside the resolve-revision action deadline", async () => {
  const deploymentDir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-canonical-shared-budget-"));
  sandboxes.push(deploymentDir);
  const mirrorDir = path.join(deploymentDir, "canonical.git");
  const validMirrors = new Set<string>();
  const networkTimeouts: number[] = [];
  const sleeps: number[] = [];
  let elapsedMs = 0;
  let clones = 0;
  const run = async (argv: string[], options?: { timeoutMs?: number }): Promise<string> => {
    if (argv.includes("clone")) {
      const timeoutMs = options?.timeoutMs ?? 0;
      networkTimeouts.push(timeoutMs);
      elapsedMs += timeoutMs;
      clones += 1;
      if (clones < 3) throw new Error(`git clone timed out after ${timeoutMs / 1_000}s`);
      const destination = argv.at(-1)!;
      fs.mkdirSync(destination, { recursive: true });
      validMirrors.add(destination);
      return "";
    }
    if (argv.includes("rev-parse")) {
      const directory = argv[argv.indexOf("--git-dir") + 1]!;
      return validMirrors.has(directory) ? "true" : "false";
    }
    if (argv.includes("fetch")) {
      const timeoutMs = options?.timeoutMs ?? 0;
      networkTimeouts.push(timeoutMs);
      elapsedMs += timeoutMs;
      throw new Error(`git fetch timed out after ${timeoutMs / 1_000}s`);
    }
    return "";
  };

  await expect(ensureCanonicalMirror({ deploymentDir, mirrorDir, remote: "ssh://canonical" }, {
    run,
    now: () => elapsedMs,
    sleep: async (ms) => { sleeps.push(ms); elapsedMs += ms; },
  })).rejects.toThrow("canonical mirror network budget timed out");
  expect(networkTimeouts).toEqual([25_000, 25_000, 25_000, 19_000]);
  expect(clones).toBe(3);
  expect(sleeps).toEqual([2_000, 4_000, 2_000, 4_000]);
  expect(elapsedMs).toBeLessThanOrEqual(106_000);
});

test("a refused login or a missing repository fails the fetch at once, never retried (#2220)", async () => {
  for (const refusal of [
    "remote: Invalid username or token.\nfatal: Authentication failed for 'https://github.com/example/delegatus.git/'",
    "remote: Repository not found.\nfatal: repository 'https://github.com/example/missing.git/' not found",
  ]) {
    const fixture = canonicalFixture();
    const options = { deploymentDir: fixture.deploymentDir, mirrorDir: fixture.mirrorDir, remote: fixture.source };
    let fetches = 0;
    const run = async (argv: string[]) => {
      if (argv.includes("fetch")) { fetches += 1; throw new Error(refusal); }
      return fixture.run(argv);
    };
    await expect(ensureCanonicalMirror(options, { run, sleep: async () => {} })).rejects.toThrow(refusal);
    expect(fetches).toBe(1);
  }
});
