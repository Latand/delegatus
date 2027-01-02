import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { checkEnvironment } from "./gate-cache";
import { runPrivacyTestProcess } from "./privacy-test-process";
import { commitInputs } from "./privacy-publication-gate";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const gate = join(import.meta.dir, "privacy-publication-gate.ts");
const home = ["", "home", "fixture-person", "private"].join("/");
const mailbox = ["fixture-person", "private.dev"].join("@");
const storedRule = "A synthetic learned rule whose text must stay private.";
const catalogValue = "synthetic catalog phrase";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "privacy-commits-")); roots.push(root);
  const repo = join(root, "repo"); mkdirSync(repo);
  const env = checkEnvironment(process.env);
  for (const key of Object.keys(env)) if (key.startsWith("GIT_") || key.startsWith("LLV_PRIVACY_")) delete env[key];
  for (const [key, name] of [["HOME", "home"], ["XDG_CONFIG_HOME", "config"], ["TMPDIR", "tmp"], ["LLV_STATE_DIR", "state"]]) {
    env[key] = join(root, name); mkdirSync(env[key]!);
  }
  Object.assign(env, { LLV_GATE_LOCK_DIR: join(root, "slots"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", GIT_AUTHOR_NAME: "Synthetic", GIT_COMMITTER_NAME: "Synthetic",
    GIT_AUTHOR_EMAIL: "noreply@fixture.invalid", GIT_COMMITTER_EMAIL: "noreply@fixture.invalid",
    GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z" });
  const git = (...args: string[]) => {
    const result = Bun.spawnSync({ cmd: ["git", "-c", "core.hooksPath=/dev/null", ...args], cwd: repo, env, stdout: "pipe", stderr: "pipe" });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  const write = (name: string, text: string | Buffer) => writeFileSync(join(repo, name), text);
  const commit = (message = "Synthetic change") => { git("add", "-A"); git("commit", "--quiet", "--allow-empty", "-m", message); };
  git("init", "--quiet", "-b", "main");
  write("content.txt", "baseline\n"); commit("Synthetic base");
  let base = git("rev-parse", "HEAD");
  const catalog = join(root, "catalog.json");
  writeFileSync(catalog, JSON.stringify({ schemaVersion: 1, normalization: "nfkc-lower-alnum-v1", fingerprints: [{
    length: catalogValue.replace(/[^a-z]/g, "").length, exactOnly: false,
    sha256: createHash("sha256").update(catalogValue.replace(/[^a-z]/g, "")).digest("hex"),
  }] }));
  const rules = join(root, "rules.txt"); writeFileSync(rules, storedRule);
  Object.assign(env, { LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE: catalog, LLV_PRIVACY_KNOWN_VALUES_FILE: rules });
  const scan = (extra: string[] = [], added = true) => runPrivacyTestProcess({
    cmd: [process.execPath, gate, "--repository", repo, "--base", base, "--require-known-values", "--check-commits", ...(added ? ["--added-lines"] : []), ...extra],
    env, cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe",
  });
  return { root, repo, env, git, write, commit, scan, inputs: () => [...commitInputs(repo, base)],
    rebase: () => { base = git("rev-parse", "HEAD"); } };
}

function refuses(result: Awaited<ReturnType<typeof runPrivacyTestProcess>>, finding: string) {
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(1);
  expect(result.stdout.toString()).toContain(`${finding}:`);
  expect(result.stdout.toString()).not.toContain(home);
  expect(result.stdout.toString()).not.toContain(mailbox);
}
function passes(result: Awaited<ReturnType<typeof runPrivacyTestProcess>>) {
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
  expect(result.stdout.toString()).toContain("PRIVACY GATE: PASS");
}

const violations = [
  ["home_path", home],
  ["email_address", mailbox],
  ["credential", ["api_token", "=", "synthetic".repeat(3)].join("")],
  ["private_network", ["192", "168", "87", "9"].join(".")],
  ["resource_identifier", ["12345678", "1234", "1234", "8234", "123456789abc"].join("-")],
  ["transcript_content", "assistant: synthetic private conversation"],
  ["known_value", storedRule],
  ["known_value", catalogValue],
];
for (const [finding, value] of violations) test(`added ${finding} survives a later deletion (${value === storedRule ? "rule" : value === catalogValue ? "catalog" : "detector"})`, async () => {
  const f = fixture();
  f.write("content.txt", `baseline\n${value}\n`); f.commit();
  f.write("content.txt", "baseline\n"); f.commit();
  refuses(await f.scan(), finding);
});

test("three context lines are inspected; distant pre-existing content and removed lines are excluded locally", async () => {
  const f = fixture();
  f.write("content.txt", [home, ...Array.from({ length: 20 }, (_, n) => `safe row ${n}`)].join("\n") + "\n"); f.commit(); f.rebase();
  f.write("content.txt", [home, ...Array.from({ length: 20 }, (_, n) => `safe row ${n}`), "new safe row"].join("\n") + "\n"); f.commit();
  passes(await f.scan());
  refuses(await f.scan([], false), "home_path"); // Hosted/default retains whole-file coverage.
  f.write("content.txt", `${home}\nnearby addition\n`); f.commit();
  refuses(await f.scan(), "home_path");
});

test("copied text blobs share classification while retaining each path and hunk", async () => {
  const f = fixture();
  for (const name of ["first.txt", "second.txt", "third.txt"]) {
    f.write(name, storedRule);
    f.commit();
  }
  const result = await f.scan();
  refuses(result, "known_value");
  expect(result.stdout.toString()).toContain("known_value: 3");
});

test("one patch batch and two object batches suffice for many distinct paths", async () => {
  const f = fixture();
  for (let i = 0; i < 32; i++) f.write(`item-${i}`, `line ${i}\n${storedRule}\n`);
  f.commit();
  const trace = join(f.root, "git-events");
  f.env.GIT_TRACE2_EVENT = trace;
  const result = await f.scan();
  refuses(result, "known_value");
  expect(result.stdout.toString()).toContain("known_value: 32");
  const calls = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .filter(event => event.event === "start").map(event => event.argv as string[]);
  expect(calls.filter(args => args.includes("--batch-check"))).toHaveLength(1);
  expect(calls.filter(args => args.includes("--batch"))).toHaveLength(2); // blobs and commit messages
  expect(calls.filter(args => args.includes("diff-tree") && args.includes("-p"))).toHaveLength(1);
});

test("copies promoted by attributes keep traversal order within a batch", () => {
  const f = fixture();
  f.write(".gitattributes", "middle -diff\n");
  for (const name of ["first", "middle", "third"]) f.write(name, "same\n");
  f.commit();
  expect(f.inputs().map(input => [input.path, input.kind])).toEqual([
    [".gitattributes", "text"], ["first", "text"], ["middle", "blob"], ["third", "blob"],
  ]);
});

test("a missing later blob does not erase the findings that precede it", async () => {
  const f = fixture();
  f.write("first", home); f.write("missing", "missing bytes"); f.write("third", mailbox); f.commit();
  const blob = f.git("rev-parse", "HEAD:missing");
  rmSync(join(f.repo, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  const result = await f.scan();
  refuses(result, "inspection_error");
  expect(result.stdout.toString()).toContain("home_path: 1");
  expect(result.stdout.toString()).not.toContain("email_address:");
});

for (const fault of ["size", "header", "truncated", "trailing"]) test(`bad batch ${fault} refuses inspection`, async () => {
  const f = fixture();
  f.write("first", "safe\n"); f.write("second", "also safe\n"); f.commit();
  const nativeGit = Bun.which("git", { PATH: f.env.PATH });
  if (!nativeGit) throw new Error("fixture requires Git");
  const bin = join(f.root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!/bin/sh
case " $* " in
  *" --literal-pathspecs "*" cat-file --batch-check "*) if [ "$FAULT" = size ]; then printf 'bad size\\n'; exit 0; fi ;;
  *" --literal-pathspecs "*" cat-file --batch "*)
    case "$FAULT" in
      header) printf 'bad header\\n'; exit 0 ;;
      truncated) "$FIXTURE_GIT" "$@" | head -c 60; exit 0 ;;
      trailing) "$FIXTURE_GIT" "$@" && printf 'extra'; exit $? ;;
    esac ;;
esac
exec "$FIXTURE_GIT" "$@"
`, { mode: 0o700 });
  Object.assign(f.env, { FIXTURE_GIT: nativeGit, FAULT: fault, PATH: `${bin}:${f.env.PATH}` });
  refuses(await f.scan(), "inspection_error");
});

test("a wide commit batches literal paths and separates patches from file contents", () => {
  const f = fixture();
  const names = ["-first", ":(exclude)*", "empty", "odd\n\t\"name", "unicode-☃"];
  const bodies = ["diff --git a/name b/name\n@@ -1 +1 @@\n", "punctuation", "", "embedded\rline", "last"];
  for (const [i, name] of names.entries()) f.write(name, bodies[i]);
  f.write("z-binary", Buffer.from("body\0with\nframing\n"));
  f.commit();
  const inputs = f.inputs();
  expect(inputs.map(input => input.path)).toEqual([...names, "z-binary"]);
  expect(inputs.slice(0, names.length).map(input => input.kind === "text" && input.hunks))
    .toEqual(bodies.map(body => body ? [{ line: 1, text: body.trimEnd() }] : []));
  expect(inputs.at(-1)?.kind).toBe("blob");
});

test("an invalid old-side patch preserves earlier notices and stops at the failed path", async () => {
  const f = fixture();
  f.write("middle", Buffer.from([255, 10])); f.commit(); f.rebase();
  f.write("first", home); f.write("middle", "safe\n"); f.write("third", mailbox); f.commit();
  const result = await f.scan();
  refuses(result, "inspection_error");
  expect(result.stdout.toString()).toContain("home_path: 1");
  expect(result.stdout.toString()).not.toContain("email_address:");
});

test("a directory replaced by a file retains the original pathspec context", async () => {
  const f = fixture();
  mkdirSync(join(f.repo, "folder"));
  f.write("folder/child", "removed\n"); f.commit(); f.rebase();
  f.git("rm", "-r", "folder");
  f.write("folder", home); f.write("next", mailbox); f.commit();
  const result = await f.scan();
  refuses(result, "home_path");
  refuses(result, "email_address");
  expect(result.stdout.toString()).not.toContain("inspection_error:");
});

test("a waiting local gate resumes after the holding process dies", async () => {
  const f = fixture();
  delete f.env.CI;
  const ledger = join(f.root, "waits");
  mkdirSync(ledger);
  f.env.LLV_CPU_WAIT_ROOTS = JSON.stringify([ledger]);
  const slot = join(import.meta.dir, "privacy-publication-slot.ts");
  const hold = `
    const { acquirePrivacyPublicationSlot } = await import(process.argv[1]);
    await acquirePrivacyPublicationSlot();
    console.log("held");
    setInterval(() => {}, 60_000);
  `;
  const owner = Bun.spawn([process.execPath, "-e", hold, slot], {
    env: f.env, stdout: "pipe", stderr: "pipe",
  });
  const reader = owner.stdout.getReader();
  const watchdog = setTimeout(() => owner.kill("SIGKILL"), 8000);
  try {
    expect(new TextDecoder().decode((await reader.read()).value).trim()).toBe("held");
    const preload = join(f.root, "observe-wait.ts");
    writeFileSync(preload, `
      const sleep = Bun.sleep;
      Bun.sleep = ms => { process.send("waiting"); return sleep(ms); };
    `);
    let waited = false;
    const waiter = Bun.spawn([process.execPath, "--preload", preload, gate, "--repository", f.repo,
      "--check-commits", "--base", "HEAD", "--require-known-values"], {
      env: f.env, stdout: "pipe", stderr: "pipe",
      ipc(message) {
        if (message === "waiting" && !waited) { waited = true; owner.kill("SIGKILL"); }
      },
    });
    const timer = setTimeout(() => waiter.kill("SIGKILL"), 8000);
    try {
      expect(await waiter.exited).toBe(0);
      expect(waited).toBe(true);
      const intervals = readdirSync(ledger).map(file => JSON.parse(readFileSync(join(ledger, file), "utf8")));
      expect(intervals).toHaveLength(1);
      expect(intervals[0].closed).toBe(true);
      expect(intervals[0].end).toBeGreaterThan(intervals[0].start);
      expect(await new Response(waiter.stdout).text()).toBe("PRIVACY GATE: PASS\n");
    } finally {
      clearTimeout(timer);
      if (waiter.exitCode === null) waiter.kill("SIGKILL");
      await waiter.exited;
    }
  } finally {
    clearTimeout(watchdog);
    reader.releaseLock();
    if (owner.exitCode === null) owner.kill("SIGKILL");
    await owner.exited;
  }
}, 20_000);

test("an unavailable local slot returns a temporary failure and hosted scans run independently", async () => {
  const f = fixture();
  f.env.LLV_GATE_LOCK_DIR = join(f.root, "occupied");
  writeFileSync(f.env.LLV_GATE_LOCK_DIR, "");
  delete f.env.CI;
  const local = await f.scan();
  expect(local.exitCode).toBe(75);
  expect(local.stdout.toString()).toBe("");
  expect(local.stderr.toString().trim()).toBe("privacy publication slot unavailable");
  f.env.CI = "true";
  passes(await f.scan());
});

test("context joins an addition to the existing beginning of a split value", async () => {
  const f = fixture();
  f.write("content.txt", "synthetic catalog\nsafe suffix\n"); f.commit(); f.rebase();
  f.write("content.txt", "synthetic catalog\nphrase\n"); f.commit();
  refuses(await f.scan(), "known_value");
});

test("deletion-only hunks scan surviving new-side context but omit removed text", async () => {
  const joined = fixture();
  joined.write("content.txt", "synthetic catalog\nunrelated separator\nphrase\n"); joined.commit(); joined.rebase();
  joined.write("content.txt", "synthetic catalog\nphrase\n"); joined.commit();
  refuses(await joined.scan(), "known_value");

  const removed = fixture();
  removed.write("content.txt", `${catalogValue}\nsafe line\n`); removed.commit(); removed.rebase();
  removed.write("content.txt", "safe line\n"); removed.commit();
  passes(await removed.scan());
});

test("symlink-to-regular transition scans identical blob bytes; executable-bit change stays skipped", async () => {
  const f = fixture();
  rmSync(join(f.repo, "content.txt"));
  symlinkSync(home, join(f.repo, "content.txt")); f.commit(); f.rebase();
  rmSync(join(f.repo, "content.txt")); writeFileSync(join(f.repo, "content.txt"), home); f.commit();
  refuses(await f.scan(), "home_path");

  const executable = fixture();
  executable.write("content.txt", "safe executable content\n"); executable.commit(); executable.rebase();
  chmodSync(join(executable.repo, "content.txt"), 0o755); executable.commit();
  passes(await executable.scan());
});

test("working tree, index and untracked content do not enter the pushed commit selection", async () => {
  const f = fixture();
  f.write("content.txt", "safe committed addition\n"); f.commit();
  f.write("content.txt", home); f.git("add", "content.txt");
  f.write("content.txt", mailbox); f.write("untracked.txt", storedRule);
  passes(await f.scan());
  refuses(await f.scan([], false), "email_address");
});

test("renames, unusual filenames and separated hunks keep every new line", async () => {
  const f = fixture();
  f.git("mv", "content.txt", "odd\nname.txt");
  f.write("odd\nname.txt", "baseline\n" + "safe\n".repeat(20) + home); f.commit();
  refuses(await f.scan(), "home_path");
});

test("a merge resolution is inspected relative to its first parent", async () => {
  const f = fixture();
  f.git("checkout", "-qb", "side"); f.write("side.txt", "safe\n"); f.commit();
  f.git("checkout", "main"); f.write("other.txt", "safe\n"); f.commit();
  f.git("merge", "--no-commit", "--no-ff", "side");
  f.write("resolution.txt", home); f.commit();
  f.git("rm", "resolution.txt"); f.commit();
  refuses(await f.scan(), "home_path");
});

test("a base merge scans zero imported paths regardless of import size", async () => {
  const f = fixture(); f.git("branch", "lane");
  for (let n = 0; n < 40; n++) f.write(`import-${n}.txt`, `${catalogValue}\n`);
  f.commit(); f.rebase();
  f.git("checkout", "lane"); f.git("merge", "--no-ff", "-m", "Synthetic base merge", "main");
  expect(f.inputs()).toHaveLength(0);
  passes(await f.scan());
  passes(await f.scan([], false));
});

test("a base merge keeps a known value introduced only by conflict resolution", async () => {
  const f = fixture(); f.git("branch", "lane");
  f.write("content.txt", "published version\n"); f.commit(); f.rebase();
  f.git("checkout", "lane"); f.write("content.txt", "lane version\n"); f.commit();
  // Create the conflicted index through Git, then record the actual resolution.
  const merge = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "merge", "--no-commit", "--no-ff", "main"],
    { cwd: f.repo, env: f.env, stdout: "pipe", stderr: "pipe" });
  expect(merge.exitCode).toBe(1);
  expect(f.git("ls-files", "-u")).not.toBe("");
  f.write("content.txt", `${catalogValue}\n`); f.commit("Synthetic resolution");
  const resolution = f.git("rev-parse", "HEAD");
  f.write("content.txt", "safe final version\n"); f.commit();
  const result = await f.scan(); refuses(result, "known_value");
  expect(result.stdout.toString()).toContain(`commit_content: ${resolution.slice(0, 12)}`);
});

test("a base merge keeps an ordinary lane commit even when the merge removes its value", async () => {
  const f = fixture(); f.git("branch", "lane");
  f.write("published.txt", "safe\n"); f.commit(); f.rebase();
  f.git("checkout", "lane"); f.write("lane.txt", `${catalogValue}\n`); f.commit();
  const lane = f.git("rev-parse", "HEAD");
  f.git("merge", "--no-commit", "--no-ff", "main");
  f.git("rm", "lane.txt"); f.commit("Synthetic base merge");
  const result = await f.scan(); refuses(result, "known_value");
  expect(result.stdout.toString()).toContain(`commit_content: ${lane.slice(0, 12)}`);
});

test("an unpublished merged parent keeps its known value after merge removal", async () => {
  const f = fixture(); f.git("branch", "lane"); f.git("checkout", "-qb", "side");
  f.write("side.txt", `${catalogValue}\n`); f.commit();
  const side = f.git("rev-parse", "HEAD");
  f.git("checkout", "lane"); f.write("lane.txt", "safe\n"); f.commit();
  f.git("merge", "--no-commit", "--no-ff", "side");
  f.git("rm", "-f", "side.txt"); f.commit("Synthetic side merge");
  const result = await f.scan(); refuses(result, "known_value");
  expect(result.stdout.toString()).toContain(`commit_content: ${side.slice(0, 12)}`);
});

for (const location of ["lane", "merge"] as const) for (const field of ["message", "author", "committer"] as const) test(`a base merge keeps the unpublished ${field} known value in the ${location}`, async () => {
  const f = fixture(); f.git("branch", "lane");
  f.write("published.txt", "safe\n"); f.commit(); f.rebase();
  f.git("checkout", "lane");
  const key = field === "author" ? "GIT_AUTHOR_NAME" : "GIT_COMMITTER_NAME";
  const previous = f.env[key];
  if (location === "lane" && field !== "message") f.env[key] = catalogValue;
  f.commit(location === "lane" && field === "message" ? `Synthetic ${catalogValue}` : "Synthetic lane change");
  if (location === "lane") f.env[key] = previous;
  if (location === "merge" && field !== "message") f.env[key] = catalogValue;
  const unpublished = f.git("rev-parse", "HEAD");
  f.git("merge", "--no-ff", "-m", location === "merge" && field === "message" ? `Synthetic ${catalogValue}` : "Synthetic base merge", "main");
  f.env[key] = previous;
  const result = await f.scan(); refuses(result, "known_value");
  expect(result.stdout.toString()).toContain((location === "lane" ? unpublished : f.git("rev-parse", "HEAD")).slice(0, 12));
});

test("a merge into the published first parent keeps resolution content and bounds paths", async () => {
  const f = fixture(); f.git("checkout", "-qb", "lane");
  f.write("lane.txt", "safe\n"); f.commit();
  f.git("checkout", "main");
  for (let n = 0; n < 40; n++) f.write(`import-${n}.txt`, `${catalogValue}\n`);
  f.commit(); f.rebase();
  f.git("merge", "--no-commit", "--no-ff", "lane");
  f.write("resolution.txt", `${catalogValue}\n`); f.commit("Synthetic batch merge");
  expect(f.inputs().map(input => input.path).sort()).toEqual(["lane.txt", "resolution.txt"]);
  refuses(await f.scan(), "known_value");
});

test("an octopus base merge bounds published paths and keeps every unpublished parent", async () => {
  const f = fixture(); f.git("branch", "lane"); f.git("checkout", "-qb", "side");
  f.write("side.txt", `${catalogValue}\n`); f.commit();
  const side = f.git("rev-parse", "HEAD");
  f.git("checkout", "main");
  for (let n = 0; n < 40; n++) f.write(`import-${n}.txt`, `${catalogValue}\n`);
  f.commit(); f.rebase();
  f.git("checkout", "lane"); f.write("lane.txt", "safe\n"); f.commit();
  f.git("merge", "--no-commit", "--no-ff", "main", "side");
  f.git("rm", "-f", "side.txt");
  f.write("resolution.txt", `${catalogValue}\n`); f.commit("Synthetic octopus merge");
  const merge = f.git("rev-parse", "HEAD");
  expect(f.git("rev-list", "--parents", "-1", "HEAD").split(" ")).toHaveLength(4);
  expect(f.inputs().map(input => input.path).sort()).toEqual(["lane.txt", "resolution.txt", "side.txt"]);
  const result = await f.scan(); refuses(result, "known_value");
  for (const commit of [side, merge]) expect(result.stdout.toString()).toContain(`commit_content: ${commit.slice(0, 12)}`);
});

for (const kind of ["utf16", "binary-attribute", "disguised-binary"] as const) test(`historical ${kind} blobs are inspected before a later deletion`, async () => {
  const f = fixture();
  if (kind === "binary-attribute") f.write(".gitattributes", "*.txt -diff\n");
  f.write("content.txt", kind === "utf16" ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(home, "utf16le")])
    : kind === "disguised-binary" ? Buffer.from(`\0${home}\0`) : home);
  f.commit(); f.git("rm", "content.txt"); f.commit();
  refuses(await f.scan(), "home_path");
});

test("ident checkout conversion cannot hide raw learned-rule bytes", async () => {
  const f = fixture();
  const rule = "synthetic $Id$ private rule";
  writeFileSync(f.env.LLV_PRIVACY_KNOWN_VALUES_FILE!, rule);
  f.write(".gitattributes", "*.txt -diff ident\n");
  f.write("content.txt", rule);
  f.commit();
  f.git("rm", "content.txt"); f.commit();
  refuses(await f.scan(), "known_value");
});

for (const attributeState of ["dirty removal", "later committed removal"] as const) test(`historical binary attributes survive ${attributeState}`, async () => {
  const f = fixture();
  f.write(".gitattributes", "*.txt -diff\n");
  f.write("content.txt", `synthetic catalog\n${"\n".repeat(10)}unrelated separator\n${"\n".repeat(10)}phrase\n`);
  f.commit(); f.rebase();
  f.write("content.txt", `synthetic catalog\n${"\n".repeat(20)}phrase\n`); f.commit();
  if (attributeState === "dirty removal") {
    rmSync(join(f.repo, ".gitattributes"));
  } else {
    f.git("rm", ".gitattributes"); f.commit();
  }
  refuses(await f.scan(), "known_value");
});

test("Git without check-attr --source reads historical attributes outside a cone sparse checkout", async () => {
  const f = fixture();
  const git = Bun.which("git", { PATH: f.env.PATH });
  if (!git) throw new Error("fixture requires Git");
  const bin = join(f.root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "git"), `#!/bin/sh
check_attr=
for arg do
  case "$arg" in
    check-attr) check_attr=yes ;;
    -h)
      if [ "$check_attr" = yes ]; then
        echo 'usage: git check-attr [--cached] [--stdin] [-z] <attr>'
        exit 129
      fi ;;
    --source|--source=*) if [ "$check_attr" = yes ]; then exit 129; fi ;;
  esac
done
exec "$FIXTURE_GIT" "$@"
`, { mode: 0o700 });
  f.env.FIXTURE_GIT = git;
  f.env.PATH = `${bin}:${f.env.PATH}`;
  const marker = join(f.root, "index-hook-ran");
  f.env.FIXTURE_INDEX_HOOK_MARKER = marker;
  writeFileSync(join(f.repo, ".git", "hooks", "post-index-change"),
    '#!/bin/sh\n: > "$FIXTURE_INDEX_HOOK_MARKER"\n', { mode: 0o700 });

  mkdirSync(join(f.repo, "excluded"));
  f.write("excluded/.gitattributes", "*.txt -diff\n");
  f.write("excluded/data.txt", `synthetic catalog\n${"\n".repeat(10)}safe text\n${"\n".repeat(10)}end\n`);
  f.commit();
  passes(await f.scan());
  f.rebase();
  f.git("sparse-checkout", "init", "--cone");
  f.git("sparse-checkout", "set", "included");
  mkdirSync(join(f.repo, "excluded"), { recursive: true });
  f.write("excluded/data.txt", `synthetic catalog\n${"\n".repeat(20)}phrase\n`);
  f.git("add", "--sparse", "excluded/data.txt");
  f.commit();
  expect(f.inputs().map(input => ({ path: input.path, kind: input.kind }))).toEqual([{ path: "excluded/data.txt", kind: "blob" }]);
  const index = f.git("ls-files", "--stage");

  refuses(await f.scan(), "known_value");
  expect(f.git("ls-files", "--stage")).toBe(index);
  expect(existsSync(marker)).toBe(false);
});

test("new symbolic links are refused even when removed before HEAD", async () => {
  const f = fixture();
  f.git("update-index", "--add", "--cacheinfo", "120000", f.git("hash-object", "-w", "content.txt"), "link");
  f.git("commit", "--quiet", "-m", "Synthetic link");
  f.git("rm", "--cached", "link"); f.commit();
  refuses(await f.scan(), "unsafe_path");
});

test("missing known-value configuration is refused in added-lines mode", async () => {
  const f = fixture();
  delete f.env.LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE; delete f.env.LLV_PRIVACY_KNOWN_VALUES_FILE;
  // The CLI has a committed default catalog; this case explicitly models a
  // caller that opts out so the missing-configuration refusal stays covered.
  f.env.LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE = "";
  refuses(await f.scan(), "configuration_error");
});

test("commit messages keep their privacy checks", async () => {
  const f = fixture();
  f.commit(`Synthetic message ${catalogValue}`);
  refuses(await f.scan(), "known_value");
});

test("recorded identities keep their privacy checks", async () => {
  const f = fixture();
  f.env.GIT_AUTHOR_EMAIL = mailbox; f.commit();
  refuses(await f.scan(), "email_address");
});

function png(withLiveSource = true) {
  const chunk = (kind: string, bytes: Buffer) => {
    const type = Buffer.from(kind); let crc = 0xffffffff;
    for (const byte of Buffer.concat([type, bytes])) {
      crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
    const size = Buffer.alloc(4); size.writeUInt32BE(bytes.length);
    const checksum = Buffer.alloc(4); checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([size, type, bytes, checksum]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("tEXt", Buffer.from(`Description\0${home}`)), ...(withLiveSource ? [chunk("tEXt", Buffer.from("capture-source\0live-fixture"))] : []), chunk("IDAT", deflateSync(Buffer.from([0, 0, 0, 0]))), chunk("IEND", Buffer.alloc(0))]);
}

test("historical image blobs retain metadata and provenance checks", async () => {
  const f = fixture();
  f.write("image.png", png()); f.commit();
  f.write("duplicate.png", png()); f.commit();
  f.git("rm", "image.png", "duplicate.png"); f.commit();
  const result = await f.scan();
  for (const finding of ["home_path", "provenance_missing", "media_live_source"]) refuses(result, finding);
});

test("explicit paths cannot replace the pushed selection", async () => {
  const f = fixture(); f.write("content.txt", home); f.commit();
  f.write("safe.txt", "safe");
  refuses(await f.scan(["--paths", "safe.txt"]), "inspection_error");
});

test("a known value in an identity name remains private beside a safe mailbox", async () => {
  const f = fixture(); f.env.GIT_AUTHOR_NAME = catalogValue; f.commit();
  refuses(await f.scan(), "known_value");
});

test("a removed pre-existing violation is excluded from a distant safe addition", async () => {
  const f = fixture(); const rows = "safe row\n".repeat(20);
  f.write("content.txt", home + "\n" + rows); f.commit(); f.rebase();
  f.write("content.txt", rows + "safe addition\n"); f.commit();
  passes(await f.scan());
});

test("an uninspectable binary blob remains a refusal after it is deleted", async () => {
  const f = fixture(); f.write("opaque.bin", Buffer.from([0xff, 0xff, 0, 1])); f.commit();
  f.git("rm", "opaque.bin"); f.commit();
  refuses(await f.scan(), "inspection_error");
});

test("identical binary blobs keep filename-dependent inspection errors in either path order", async () => {
  const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("safe binary data", "utf16le")]);

  const textOnly = fixture(); textOnly.write("safe.txt", bytes); textOnly.commit();
  passes(await textOnly.scan());

  const binaryOnly = fixture(); binaryOnly.write("opaque.bin", bytes); binaryOnly.commit();
  refuses(await binaryOnly.scan(), "inspection_error");

  const textFirst = fixture();
  textFirst.write("a.txt", bytes); textFirst.write("b.bin", bytes); textFirst.commit();
  refuses(await textFirst.scan(), "inspection_error");

  const binaryFirst = fixture();
  binaryFirst.write("a.bin", bytes); binaryFirst.write("b.txt", bytes); binaryFirst.commit();
  refuses(await binaryFirst.scan(), "inspection_error");
});

test("a historical image cannot borrow a later manifest", async () => {
  const f = fixture(); f.write("image.png", png()); f.write("privacy-manifest.json", "{}"); f.commit();
  f.git("rm", "image.png", "privacy-manifest.json"); f.commit();
  refuses(await f.scan(), "provenance_invalid");
});

test("metadata and provenance checks work with only Git installed", async () => {
  const f = fixture(); const bin = join(f.root, "only-git"); mkdirSync(bin);
  const nativeGit = Bun.which("git", { PATH: checkEnvironment(process.env).PATH ?? "" });
  if (!nativeGit) throw new Error("Git fixture executable is unavailable");
  symlinkSync(nativeGit, join(bin, "git")); f.env.PATH = bin;
  f.write("image.png", png()); f.commit();
  const result = await f.scan();
  refuses(result, "home_path"); refuses(result, "provenance_missing");
});

for (const name of [":(exclude)*.txt", "[abc].txt", "-leading.txt"]) test(`commit paths are literal: ${name}`, async () => {
  const f = fixture(); f.write(name, home); f.commit();
  rmSync(join(f.repo, name)); f.commit();
  refuses(await f.scan(), "home_path");
});

test("approved fixture media passes from its own commit snapshot", async () => {
  const f = fixture(); const folder = "fixtures/approved";
  mkdirSync(join(f.repo, folder), { recursive: true });
  const image = `${folder}/positive.png`; const bytes = png(false);
  const generator = 'const PRIVACY_GENERATOR_RUNTIME = "1.3.3";\nconst PRIVACY_GENERATOR_VERSION = "fixture-generator-v1";\n';
  f.write(`${folder}/generate.ts`, generator); f.write(image, bytes);
  f.write(`${folder}/privacy-manifest.json`, JSON.stringify({ schemaVersion: 2, assets: [{
    path: "positive.png", classification: "adversarial-synthetic", source: "deterministic-generator",
    description: "Approved synthetic fixture used by commit input tests.",
    generator: "generate.ts", generatorRuntime: "bun-1.3.3", generatorVersion: "fixture-generator-v1",
    generatorSha256: createHash("sha256").update(generator).digest("hex"),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    sourceDigests: [createHash("sha256").update("synthetic source").digest("hex")],
    expectedFindingClasses: ["home_path"],
  }] }));
  f.commit(); f.rebase();
  f.git("rm", image); f.commit(); f.write(image, bytes); f.commit(); f.git("rm", image); f.commit();
  passes(await f.scan());
});
