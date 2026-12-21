import { afterEach, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isolatedEnvironment } from "../local-gate";
import { applyReturn, configFile, Demux, health, mapArguments, markUnhealthy, outputConflict, parseControl, parseProbe, readUstar, redact, remoteEnvironment, resolveTarget, returnPlan, scanBudgetMs, shapeOf, ship, sshFailure, sshProbe, UNHEALTHY_MS, type Control, type Tree } from "./client";
import { git } from "./harness.fixture";
import { envClass } from "./env-classes";
import { commandEnvironment, completion, ISOLATED_KEYS, PERSISTENT_KEYS, ustarEntry, type Manifest } from "./serve";

const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function scratch(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gate-runner-unit-")));
  made.push(dir);
  return dir;
}
const REPO = path.resolve(import.meta.dir, "..", "..");

test("the target comes from LLV_GATE_RUNNER, then the configured file; off and malformed values stay here", () => {
  const dir = scratch();
  const config = path.join(dir, "gate-runner.json");
  expect(resolveTarget({ LLV_GATE_RUNNER: "off", LLV_GATE_RUNNER_CONFIG: config })).toEqual({ off: "LLV_GATE_RUNNER=off" });
  expect(resolveTarget({ LLV_GATE_RUNNER: "runner-a", LLV_GATE_RUNNER_CONFIG: config })).toEqual({ alias: "runner-a" });
  expect(resolveTarget({ LLV_GATE_RUNNER_CONFIG: config })).toBeNull();
  fs.writeFileSync(config, JSON.stringify({ ssh: "runner-b" }));
  expect(resolveTarget({ LLV_GATE_RUNNER_CONFIG: config })).toEqual({ alias: "runner-b" });
  fs.writeFileSync(config, JSON.stringify({ ssh: "-oProxyCommand=x" }));
  expect(resolveTarget({ LLV_GATE_RUNNER_CONFIG: config })).toHaveProperty("off");
  expect(resolveTarget({ LLV_GATE_RUNNER: "a b" })).toHaveProperty("off");
});

// T23: an agent's private HOME and XDG_CONFIG_HOME must not hide the file.
test("the client and the wrapper both look for the runner file under the passwd home", () => {
  const dir = scratch();
  const passwd = spawnSync("getent", ["passwd", String(process.getuid!())], { encoding: "utf8" }).stdout.split(":")[5]!;
  const probe = spawnSync(process.execPath, ["-e", `import("${path.join(import.meta.dir, "client.ts")}").then(m => process.stdout.write(m.configFile({})))`], {
    env: { PATH: process.env.PATH, HOME: path.join(dir, "home"), XDG_CONFIG_HOME: path.join(dir, "xdg") } as unknown as NodeJS.ProcessEnv, encoding: "utf8",
  });
  expect(probe.stdout).toBe(path.join(passwd, ".config", "delegatus", "gate-runner.json"));
  expect(configFile({ LLV_GATE_RUNNER_CONFIG: "/x.json" })).toBe("/x.json");

  // The wrapper's branch: a stub getent names a passwd home that holds the
  // file, while HOME names another that does not; and the reverse.
  const bin = path.join(dir, "bin"), passwdHome = path.join(dir, "passwd-home"), home = path.join(dir, "home");
  fs.mkdirSync(bin); fs.mkdirSync(path.join(passwdHome, ".config", "delegatus"), { recursive: true }); fs.mkdirSync(path.join(home, ".config", "delegatus"), { recursive: true });
  fs.writeFileSync(path.join(bin, "getent"), `#!/bin/sh\necho "user:x:1:1::${passwdHome}:/bin/sh"\n`, { mode: 0o755 });
  const marker = path.join(dir, "client-started");
  const owned = path.join(dir, "owned-runner-started");
  // A stand-in Bun: the reuse probe answers "no inherited slot", the client
  // records that it started and decides "here", and the local run is a no-op.
  fs.writeFileSync(path.join(bin, "fake-bun"), `#!/bin/bash\ncase "$1:$2" in\n  */cpu-admission.ts:--reuse-slot) exit 75 ;;\n  */cpu-admission.ts:--wait|*/cpu-admission.ts:--claim|*/cpu-admission.ts:--release-slot) exit 0 ;;\n  */gate-runner/client.ts:*) echo started > ${marker}; echo here > "$LLV_GATE_RUNNER_DECISION"; exit 0 ;;\n  */owned-runner.ts:*) echo owned > ${owned}; exit 0 ;;\n  *) exit 0 ;;\nesac\n`, { mode: 0o755 });
  const wrapper = path.join(REPO, "scripts", "gate-slot.sh");
  const run = (terminalBinding?: string) => spawnSync("/bin/bash", [wrapper, "/bin/true"], {
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"), LLV_GATE_BUN: path.join(bin, "fake-bun"), DELEGATUS_AGENT_CPU: "off", LLV_GATE_LOCK_DIR: dir, LLV_GATE_POLL_SECONDS: "0", LLV_GATE_TERMINAL_BINDING: terminalBinding,
      LLV_GATE_TERMINAL_PHASE_FILE: terminalBinding ? path.join(dir, "gate-phase") : undefined } as unknown as NodeJS.ProcessEnv,
    encoding: "utf8", timeout: 20_000,
  });
  fs.writeFileSync(path.join(home, ".config", "delegatus", "gate-runner.json"), "{}");
  run();
  expect(fs.existsSync(marker)).toBeFalse();
  fs.writeFileSync(path.join(passwdHome, ".config", "delegatus", "gate-runner.json"), "{}");
  run();
  expect(fs.readFileSync(marker, "utf8")).toBe("started\n");
  fs.rmSync(marker);
  const local = run("issued-run-binding");
  expect(local.status).toBe(0);
  expect(fs.readFileSync(owned, "utf8")).toBe("owned\n");
  expect(fs.existsSync(marker)).toBeFalse();
});

function gitTree(): Tree { return { kind: "git", root: REPO }; }
function exportTree(): Tree { return { kind: "export", root: REPO, record: { version: 1, checkout: REPO, head: "0".repeat(40), repository: "/r" } }; }

test("only the declared command shapes go remote, and an export takes only the history-free ones", () => {
  const git = gitTree(), exported = exportTree();
  const shape = (argv: string[], tree = git) => shapeOf(argv, tree, REPO);
  expect(shape(["/opt/bun", "scripts/local-gate.ts", "pre-push", "--admitted"])).toMatchObject({ name: "pre-push" });
  expect(shape(["bun", "scripts/local-gate.ts", "pre-push"])).toHaveProperty("reason");
  expect(shape(["bun", "test", "src/x.test.ts"])).toMatchObject({ name: "test", driver: false });
  expect(shape(["bun", "test", "src/components/kanban/kanbanBoard.browser.test.tsx"])).toMatchObject({ name: "test", driver: true });
  expect(shape(["bun", "run", "test", "src/x.test.ts"])).toMatchObject({ name: "test" });
  expect(shape(["bunx", "tsc", "--noEmit"])).toMatchObject({ name: "tsc" });
  expect(shape(["bun", "scripts/local-gate-tests.ts", "a.test.ts"])).toMatchObject({ name: "local-gate-tests" });
  expect(shape(["bun", "scripts/eslint-changes.ts"])).toMatchObject({ name: "eslint-changes" });
  expect(shape(["bun", "run", "build"])).toHaveProperty("reason");
  expect(shape(["node", "test"])).toHaveProperty("reason");
  // The geometry driver runs here from either kind of tree (§8.1).
  expect(shape(["bun", "scripts/capture-board-geometry.ts"])).toHaveProperty("reason");
  expect(shape(["bun", "scripts/capture-board-geometry.ts"], exported)).toHaveProperty("reason");
  expect(shape(["bun", "scripts/local-gate.ts", "pre-push", "--admitted"], exported)).toHaveProperty("reason");
  expect(shape(["bun", "scripts/local-gate-tests.ts"], exported)).toHaveProperty("reason");
  expect(shape(["bun", "test", "src/x.test.ts"], exported)).toMatchObject({ name: "test" });
  expect(shape(["bunx", "tsc"], exported)).toMatchObject({ name: "tsc" });
});

// T21 (manifest side): absolute in-tree paths travel relative to the working directory.
test("absolute in-tree arguments become relative; anything leaving the tree runs here", () => {
  const cwd = path.join(REPO, "src");
  expect(mapArguments(["/opt/tools/bun", "test", path.join(REPO, "src/x.test.ts"), "--timeout=600"], REPO, cwd)).toEqual(["bun", "test", "./x.test.ts", "--timeout=600"]);
  expect(mapArguments(["bunx", "tsc", `--project=${path.join(REPO, "tsconfig.json")}`], REPO, cwd)).toEqual(["bunx", "tsc", "--project=../tsconfig.json"]);
  expect(mapArguments(["bun", "test", REPO], REPO, cwd)).toEqual(["bun", "test", ".."]);
  expect(mapArguments(["bun", "test", "/etc/passwd"], REPO, cwd)).toHaveProperty("reason");
  expect(mapArguments(["bun", "test", "../../outside.test.ts"], REPO, cwd)).toHaveProperty("reason");
  expect(mapArguments(["bun", "test", "../scripts/a.test.ts"], REPO, cwd)).toEqual(["bun", "test", "../scripts/a.test.ts"]);
});

// T12 (selection side) and the output map.
test("only classified variables travel; credentials and local paths never do", () => {
  const out = scratch();
  const publication = {
    LLV_GATE_PUBLICATION_POLICY: "github-ci", LLV_GATE_CANONICAL_TOOLS: "1",
    LLV_GATE_PUBLICATION_RECEIPT: "/fixture/publication.json", LLV_GATE_PUBLICATION_ID: "operation",
    LLV_GATE_PUBLICATION_EPOCH: "1", LLV_GATE_PUBLICATION_FENCE: "fence",
    LLV_GATE_PUBLICATION_REF: "refs/heads/main", LLV_GATE_PUBLICATION_REMOTE_HEAD: "a".repeat(40),
    LLV_GATE_PUBLICATION_OBSERVED: "observed",
  };
  for (const name of Object.keys(publication)) expect(envClass(name)).toBe("never");
  const result = remoteEnvironment({
    ...publication,
    GH_TOKEN: "t", LLV_TOKEN: "t", OPENROUTER_API_KEY: "k", LLV_PRIVACY_KNOWN_VALUES_FILE: "/secret", HOME: "/srv/x", SOME_UNKNOWN: "1",
    LLV_GATE_STATE_DIR: "/fixture/installation-state",
    LLV_KANBAN_BROWSER_TEST: "1", NODE_OPTIONS: "--max-old-space-size=6144", PD_OUT: out, LLV_REPORTS_OUT: ".artifacts/r",
    BOARD_POLL_BASE_FILE: path.join(REPO, "fixtures", "x.json"),
  }, REPO, REPO);
  expect(result).toEqual({
    env: { LLV_KANBAN_BROWSER_TEST: "1", NODE_OPTIONS: "--max-old-space-size=6144", LLV_REPORTS_OUT: ".artifacts/r", BOARD_POLL_BASE_FILE: "./fixtures/x.json" },
    outputs: { PD_OUT: out },
  });
  expect(remoteEnvironment({ OVERVIEW_BASELINE_BUNDLE: "/var/tmp/bundle.js" }, REPO, REPO)).toHaveProperty("reason");
  expect(remoteEnvironment({ KANBAN_PROTOTYPE_URL: "http://127.0.0.1:3000" }, REPO, REPO)).toHaveProperty("reason");
  expect(remoteEnvironment({ LLV_HISTORY_BASE: "/abs/outside" }, REPO, REPO)).toHaveProperty("reason");
});

// The conversation-open motion case: its label travels and its frames come back.
test("a remote conversation-open run keeps its label and returns its frame directory", () => {
  const root = scratch(), frames = scratch();
  const result = remoteEnvironment({ LLV_KANBAN_BROWSER_TEST: "1", LLV_OPEN_MOTION_LABEL: "after", LLV_OPEN_MOTION_FRAMES: frames }, root, root);
  expect(result).toEqual({ env: { LLV_KANBAN_BROWSER_TEST: "1", LLV_OPEN_MOTION_LABEL: "after" }, outputs: { LLV_OPEN_MOTION_FRAMES: frames } });
  if (!("outputs" in result)) throw new Error("refused");
  const entry = (name: string) => ustarEntry(name, Buffer.from(name));
  const archive = Buffer.concat([entry("out/LLV_OPEN_MOTION_FRAMES/390-no-preference-en-light-short/000.png"), entry("tree/evidence/conversation-open/open-motion.json"), Buffer.alloc(1024)]);
  applyReturn(returnPlan(readUstar(archive), root, result.outputs));
  expect(fs.readFileSync(path.join(frames, "390-no-preference-en-light-short/000.png"), "utf8")).toBe("out/LLV_OPEN_MOTION_FRAMES/390-no-preference-en-light-short/000.png");
  expect(fs.existsSync(path.join(root, "evidence/conversation-open/open-motion.json"))).toBe(true);
});

// T13: every variable the drivers and the local gate read has a class.
test("every environment variable the four drivers and scripts/local-gate*.ts read is classified", () => {
  const sources = [
    "src/components/kanban/kanbanBoard.browser.test.tsx", "src/components/mobile/issue1671Evidence.browser.test.tsx",
    "src/components/conversation/conversationWindow.browser.test.tsx", "scripts/capture-board-geometry.ts",
    ...fs.readdirSync(path.join(REPO, "scripts")).filter(name => /^local-gate.*\.ts$/.test(name) && !name.includes(".test.")).map(name => `scripts/${name}`),
  ];
  const names = new Set<string>();
  for (const file of sources) for (const match of fs.readFileSync(path.join(REPO, file), "utf8").matchAll(/process\.env(?:\.([A-Z_][A-Z0-9_]*)|\["([A-Z_][A-Z0-9_]*)"\])/g)) names.add(match[1] ?? match[2]!);
  expect(names.size).toBeGreaterThan(100);
  expect([...names].filter(name => !envClass(name)).sort()).toEqual([]);
});

// The kanban driver's frame directories travel as outputs, and their frames come back.
test("the kanban driver's frame directories are remapped and their frames return to the requested roots", () => {
  const root = scratch();
  const names = ["PIPELINE_RETURN_PNG_DIR", "NARROW_SHELF_PNG_DIR", "MCP_LANGUAGE_PNG_DIR", "LLV_SOUND_CAPTIONS_OUT"];
  const requested = Object.fromEntries(names.map(name => [name, path.join(scratch(), "evidence")]));
  for (const name of names) expect(envClass(name)).toBe("output-dir");
  expect(remoteEnvironment(requested, root, root)).toEqual({ env: {}, outputs: requested });
  const archive = Buffer.concat([...names.map(name => ustarEntry(`out/${name}/frame-en-light.png`, Buffer.from(name))), Buffer.alloc(1024)]);
  applyReturn(returnPlan(readUstar(archive), root, requested));
  for (const name of names) expect(fs.readFileSync(path.join(requested[name]!, "frame-en-light.png"), "utf8")).toBe(name);
});

// T18: the runner gives every key the local gate isolates a fresh or a persistent directory.
test("serve.ts isolates every key isolatedEnvironment replaces", () => {
  const dir = scratch();
  const isolated = isolatedEnvironment(dir, {} as NodeJS.ProcessEnv);
  const replaced = Object.keys(isolated).filter(key => isolated[key]?.startsWith(dir) && key !== "CLAUDE_CODE_TMPDIR");
  expect(replaced.length).toBeGreaterThan(8);
  expect(replaced.filter(key => !ISOLATED_KEYS.includes(key) && !PERSISTENT_KEYS.includes(key))).toEqual([]);
  // T17: an isolated check never goes remote.
  expect(isolated.LLV_GATE_RUNNER).toBe("off");
});

test("two remote gate file workers share runner-local package caches through isolation", () => {
  const runnerHome = scratch(), run = scratch(), callerHome = scratch();
  const home = spyOn(os, "homedir").mockReturnValue(runnerHome);
  const tree = gitTree();
  const keys = ["BUN_INSTALL_CACHE_DIR", "UV_CACHE_DIR", "GOMODCACHE"] as const;
  const sent = remoteEnvironment(Object.fromEntries(keys.map(key => [key, path.join(callerHome, key)])), tree.root, tree.root);
  expect(sent).toEqual({ env: {}, outputs: {} });
  const manifest: Manifest = { version: 1, id: "000000000001", kind: "git", tree: "0".repeat(40),
    argv: ["bun", "scripts/local-gate-tests.ts"], cwd: ".", shape: "local-gate-tests", env: {}, outputs: [], chrome: false };
  const worker = (name: string, env: Record<string, string>) =>
    isolatedEnvironment(path.join(run, name), env as NodeJS.ProcessEnv);
  try {
    const source = { NODE_ENV: "test" } as const;
    const command = commandEnvironment(run, manifest, source);
    const first = worker("worker-a", command), second = worker("worker-b", command);
    expect(first.HOME).not.toBe(second.HOME);
    expect(first.XDG_CACHE_HOME).not.toBe(second.XDG_CACHE_HOME);
    for (const [key, segments] of [
      ["BUN_INSTALL_CACHE_DIR", [".bun", "install", "cache"]], ["UV_CACHE_DIR", [".cache", "uv"]], ["GOMODCACHE", ["go", "pkg", "mod"]],
    ] as const) {
      const cache = path.join(runnerHome, ...segments);
      expect(first[key]).toBe(cache);
      expect(second[key]).toBe(cache);
      fs.mkdirSync(first[key]!, { recursive: true });
      fs.writeFileSync(path.join(first[key]!, "entry"), key);
      expect(fs.readFileSync(path.join(second[key]!, "entry"), "utf8")).toBe(key);
    }
    const overrides = Object.fromEntries(keys.map(key => [key, path.join(runnerHome, "configured", key)]));
    fs.writeFileSync(path.join(runnerHome, ".gate-runner.env"), keys.map(key => `${key}=${overrides[key]}`).join("\n"));
    expect(worker("worker-c", commandEnvironment(run, manifest, source))).toMatchObject(overrides);
    fs.unlinkSync(path.join(runnerHome, ".gate-runner.env"));
    expect(worker("worker-d", commandEnvironment(run, manifest, { ...source, ...overrides }))).toMatchObject(overrides);
  } finally { home.mockRestore(); }
});

// T8 (stream side).
test("control records are removed with their leading newline, across chunk boundaries, and a forged record without the nonce passes through", () => {
  const nonce = "a".repeat(64);
  const out: Buffer[] = [], records: (Control | null)[] = [];
  const demux = new Demux(nonce, bytes => out.push(Buffer.from(bytes)), record => records.push(record));
  const stream = Buffer.from(`\n${nonce} started\nline one\nend 0 ${"b".repeat(40)}\npartial without newline\n${nonce} end 3 ${"c".repeat(40)}\n`);
  for (let index = 0; index < stream.length; index += 7) demux.push(stream.subarray(index, index + 7));
  demux.end();
  expect(Buffer.concat(out).toString()).toBe(`line one\nend 0 ${"b".repeat(40)}\npartial without newline`);
  expect(records).toEqual([{ kind: "started" }, { kind: "end", code: 3, tree: "c".repeat(40) }]);
  expect(parseControl("setup-failed tree check the runner checked out tree x for y")).toEqual({ kind: "setup-failed", step: "tree check", detail: "the runner checked out tree x for y" });
  expect(parseControl("setup-failed containment systemctl exited 1")).toEqual({ kind: "setup-failed", step: "containment", detail: "systemctl exited 1" });
  expect(parseControl("no-verdict the run's completion record disagrees with its unit (unit exit 255)")).toEqual({ kind: "no-verdict", reason: "the run's completion record disagrees with its unit (unit exit 255)" });
});

// The verdict is the unit's code, and the command's writable record only tells
// a real 0 from a clean-signal death or a stopped unit.
test("a completion record the command could plant never turns into a verdict the unit did not give", () => {
  expect(completion(0, "0\n")).toEqual({ code: 0 });
  expect(completion(3, "3\n")).toEqual({ code: 3 });
  expect(completion(69, "69\n")).toEqual({ code: 69 });
  // exec killed by SIGKILL after the command planted 0: systemd-run exits 255.
  expect(completion(255, "0\n")).toHaveProperty("reason");
  // exec ended by a clean-exit signal, or the unit stopped: systemd-run exits 0 and exec wrote nothing.
  expect(completion(0, null)).toHaveProperty("reason");
  // A record rewritten after exec wrote its own.
  expect(completion(1, "0\n")).toHaveProperty("reason");
  expect(completion(0, "0")).toHaveProperty("reason");
  expect(completion(0, "0\n0\n")).toHaveProperty("reason");
  expect(completion(null, "0\n")).toHaveProperty("reason");
});

// T14 (archive side).
test("a returned archive is refused whole unless every entry is a regular file under an output root", () => {
  const root = scratch(), out = scratch();
  const regular = (name: string) => ustarEntry(name, Buffer.from(name));
  const end = Buffer.alloc(1024);
  // An entry of another type with a valid checksum.
  const typed = (name: string, type: string) => {
    const entry = Buffer.from(ustarEntry(name, Buffer.alloc(0)));
    entry[156] = type.charCodeAt(0);
    entry.fill(" ", 148, 156);
    let sum = 0; for (let index = 0; index < 512; index++) sum += entry[index]!;
    entry.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return entry;
  };
  const good = Buffer.concat([regular("tree/evidence/x/a.json"), regular("tree/.artifacts/y/b.png"), regular("out/PD_OUT/f.txt"), end]);
  const plan = returnPlan(readUstar(good), root, { PD_OUT: out });
  applyReturn(plan);
  expect(fs.readFileSync(path.join(root, "evidence/x/a.json"), "utf8")).toBe("tree/evidence/x/a.json");
  expect(fs.readFileSync(path.join(out, "f.txt"), "utf8")).toBe("out/PD_OUT/f.txt");
  for (const hostile of [
    Buffer.concat([regular("tree/../x"), end]),
    Buffer.concat([regular("/etc/x"), end]),
    Buffer.concat([typed("tree/evidence/l", "2"), regular("tree/evidence/l/f"), end]),
    Buffer.concat([typed("tree/evidence/h", "1"), end]),
    Buffer.concat([typed("tree/evidence/d", "5"), end]),
    Buffer.concat([typed("tree/evidence/p", "x"), end]),
    Buffer.concat([regular("tree/scripts/gate-slot.sh"), end]),
    Buffer.concat([regular("tree/.githooks/pre-push"), end]),
    Buffer.concat([regular("out/OTHER/f"), end]),
    Buffer.concat([regular("tree/evidence/../../x"), end]),
  ]) expect(() => returnPlan(readUstar(hostile), root, { PD_OUT: out })).toThrow();
  const corrupt = Buffer.from(regular("tree/evidence/h")); corrupt[156] = "1".charCodeAt(0);
  expect(() => readUstar(Buffer.concat([corrupt, end]))).toThrow("checksum");
  expect(() => readUstar(Buffer.concat([typed("tree/evidence/h", "1"), end]))).toThrow("not a regular file");
  // A local symlink on the way is refused before anything is written.
  fs.symlinkSync("/", path.join(root, "evidence", "escape"));
  expect(() => returnPlan(readUstar(Buffer.concat([regular("tree/evidence/escape/f"), end])), root, {})).toThrow("other than a directory");
});

const snapshot = (dirs: string[]) => {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) out[full] = `link:${fs.readlinkSync(full)}`;
      else if (entry.isDirectory()) { out[full] = "dir"; walk(full); } else out[full] = fs.readFileSync(full, "utf8");
    }
  };
  for (const dir of dirs) walk(dir);
  return out;
};

// §8.8: entries are checked against each other, not only against the disk.
test("entries that conflict with each other, and output directories that overlap, write nothing", () => {
  const root = scratch(), out = scratch(), other = scratch();
  const end = Buffer.alloc(1024);
  const regular = (name: string) => ustarEntry(name, Buffer.from(name));
  fs.mkdirSync(path.join(root, "evidence"));
  fs.writeFileSync(path.join(root, "evidence", "kept.json"), "original");
  fs.writeFileSync(path.join(out, "kept.txt"), "original");
  const link = path.join(other, "into-tree");
  fs.symlinkSync(path.join(root, "evidence"), link);
  const before = snapshot([root, out, other]);
  for (const names of [
    ["tree/evidence/kept.json", "tree/evidence/collision", "tree/evidence/collision/child"],
    ["tree/evidence/kept.json", "tree/evidence/collision/child", "tree/evidence/collision"],
    ["tree/evidence/kept.json", "tree/evidence/same", "tree/evidence/same"],
    ["out/PD_OUT/kept.txt", "out/PD_OUT/a", "out/PD_OUT/a/b/c"],
  ]) {
    const archive = Buffer.concat([...names.map(regular), end]);
    expect(() => returnPlan(readUstar(archive), root, { PD_OUT: out })).toThrow("refused");
    expect(snapshot([root, out, other])).toEqual(before);
  }
  // Two variables naming the same directory, a nested one, one inside the
  // checkout through a link, and one holding the checkout.
  const overlapping: Record<string, string>[] = [{ PD_OUT: out, SEND_PAINT_OUT: out }, { PD_OUT: out, SEND_PAINT_OUT: path.join(out, "nested") }, { PD_OUT: link }, { PD_OUT: path.dirname(root) }];
  for (const outputs of overlapping) {
    const archive = Buffer.concat([regular("out/PD_OUT/kept.txt"), end]);
    expect(() => returnPlan(readUstar(archive), root, outputs)).toThrow("refused");
    expect(remoteEnvironment(outputs, root, root)).toHaveProperty("reason");
    expect(snapshot([root, out, other])).toEqual(before);
  }
});

// §8.8: a missing output directory is where its nearest existing ancestor really is.
test("a missing output directory beneath a link to the checkout, or to another output, writes nothing", () => {
  const root = scratch(), out = scratch(), other = scratch();
  const end = Buffer.alloc(1024);
  const alias = path.join(other, "alias"), outAlias = path.join(other, "out-alias");
  fs.symlinkSync(root, alias);
  fs.symlinkSync(out, outAlias);
  fs.symlinkSync(path.join(other, "nowhere"), path.join(other, "dangling"));
  const before = snapshot([root, out, other]);
  const maps: Record<string, string>[] = [
    { PD_OUT: path.join(alias, "new-source") },
    { PD_OUT: path.join(alias, "new", "deeper") },
    { PD_OUT: path.join(out, "fresh"), SEND_PAINT_OUT: path.join(outAlias, "fresh", "inner") },
    { PD_OUT: path.join(out, "a"), SEND_PAINT_OUT: path.join(outAlias, "a") },
    { PD_OUT: path.join(other, "dangling", "x") },
  ];
  for (const outputs of maps) {
    const archive = Buffer.concat([ustarEntry("out/PD_OUT/injected.ts", Buffer.from("x")), ...(outputs.SEND_PAINT_OUT ? [ustarEntry("out/SEND_PAINT_OUT/injected.ts", Buffer.from("y"))] : []), end]);
    expect(outputConflict(root, outputs)).not.toBeNull();
    expect(() => returnPlan(readUstar(archive), root, outputs)).toThrow("refused");
    expect(remoteEnvironment(outputs, root, root)).toHaveProperty("reason");
    expect(snapshot([root, out, other])).toEqual(before);
  }
  // A missing directory beneath a link elsewhere is accepted and written at the real place.
  const plan = returnPlan(readUstar(Buffer.concat([ustarEntry("out/PD_OUT/f.txt", Buffer.from("ok")), end])), root, { PD_OUT: path.join(outAlias, "made", "here") });
  expect(plan.map(entry => entry.target)).toEqual([path.join(out, "made", "here", "f.txt")]);
  applyReturn(plan);
  expect(fs.readFileSync(path.join(out, "made", "here", "f.txt"), "utf8")).toBe("ok");
  expect(fs.existsSync(path.join(root, "made"))).toBeFalse();
});

// T4: the shipped mode is the file's, whatever the checkout's core.fileMode or core.symlinks.
test("capture records the executable bit and a link replaced by a file as they are on disk, and leaves the caller's index and config", () => {
  const repo = scratch();
  git(repo, "init", "--quiet");
  fs.writeFileSync(path.join(repo, "check.sh"), "#!/bin/sh\necho one\n", { mode: 0o644 });
  fs.writeFileSync(path.join(repo, "run.sh"), "#!/bin/sh\necho two\n", { mode: 0o755 });
  fs.symlinkSync("check.sh", path.join(repo, "link"));
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=t", "-c", "user.email=noreply@example.invalid", "commit", "--quiet", "--no-verify", "-m", "base");
  git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(repo, "config", "core.fileMode", "false");
  git(repo, "config", "core.symlinks", "false");
  fs.chmodSync(path.join(repo, "check.sh"), 0o755);
  fs.chmodSync(path.join(repo, "run.sh"), 0o644);
  fs.rmSync(path.join(repo, "link"));
  fs.writeFileSync(path.join(repo, "link"), "now a file\n");
  const index = path.join(repo, ".git", "index"), config = path.join(repo, ".git", "config");
  const before = { index: fs.readFileSync(index), config: fs.readFileSync(config, "utf8"), staged: git(repo, "ls-files", "-s") };
  const work = scratch();
  const shipment = ship({ kind: "git", root: repo }, work, undefined);
  const modes = Object.fromEntries(git(work, "--git-dir", shipment.gitDir, "ls-tree", shipment.commit).split("\n").map(line => { const [meta, name] = line.split("\t"); return [name, meta!.split(" ")[0]]; }));
  expect(modes).toEqual({ "check.sh": "100755", "run.sh": "100644", link: "100644" });
  expect(fs.statSync(path.join(repo, "check.sh")).mode & 0o111).not.toBe(0);
  expect(fs.statSync(path.join(repo, "run.sh")).mode & 0o111).toBe(0);
  expect(fs.readFileSync(index)).toEqual(before.index);
  expect(fs.readFileSync(config, "utf8")).toBe(before.config);
  expect(git(repo, "ls-files", "-s")).toBe(before.staged);
});

test("a write that fails part-way leaves every original file and no staged file behind", () => {
  const root = scratch();
  const evidence = path.join(root, "evidence");
  fs.mkdirSync(path.join(evidence, "locked"), { recursive: true });
  fs.writeFileSync(path.join(evidence, "first.json"), "original");
  fs.chmodSync(path.join(evidence, "locked"), 0o555);
  try {
    const before = snapshot([root]);
    const plan = returnPlan(readUstar(Buffer.concat([ustarEntry("tree/evidence/first.json", Buffer.from("new")), ustarEntry("tree/evidence/fresh/x.json", Buffer.from("new")), ustarEntry("tree/evidence/locked/y.json", Buffer.from("new")), Buffer.alloc(1024)])), root, {});
    expect(() => applyReturn(plan)).toThrow();
    expect(snapshot([root])).toEqual(before);
  } finally {
    fs.chmodSync(path.join(evidence, "locked"), 0o755);
  }
});

// T6/T7 (cache side).
test("a probe answer is cached for a minute, and a failed run keeps every caller here for 30 minutes", () => {
  const cache = scratch();
  const ssh = path.join(cache, "ssh"), calls = path.join(cache, "calls");
  fs.writeFileSync(ssh, `#!/bin/sh\necho x >> ${calls}\necho "bun=${Bun.version}"; echo disk=99999999; echo manager=ok; echo main=${"a".repeat(40)}; echo runs=0\n`, { mode: 0o755 });
  const env = { LLV_GATE_RUNNER_CACHE: cache, LLV_GATE_RUNNER_SSH: ssh };
  const count = () => fs.readFileSync(calls, "utf8").split("\n").filter(Boolean).length;
  const now = 1_800_000_000_000;
  expect(health(env, "r", now)).toMatchObject({ healthy: true, main: "a".repeat(40) });
  expect(health(env, "r", now + 30_000)).toMatchObject({ healthy: true });
  expect(count()).toBe(1);
  expect(health(env, "r", now + 61_000)).toMatchObject({ healthy: true });
  expect(count()).toBe(2);
  markUnhealthy(env, "a run lost its verdict", now + 62_000);
  expect(health(env, "r", now + 62_000 + 15 * 60_000 + 1)).toMatchObject({ healthy: false });
  expect(count()).toBe(2);
  expect(health(env, "r", now + 62_000 + UNHEALTHY_MS + 1)).toMatchObject({ healthy: true });
  expect(count()).toBe(3);
  expect(parseProbe(`bun=0.0.1\ndisk=1\nmain=\n`, "1.4.0")).toMatchObject({ healthy: false });
});

// A name lookup failing on this machine is asked again shortly and never cached.
test("a host name that does not resolve is asked again after a short wait, the reason says so, and the refusal is not cached", () => {
  const dir = scratch();
  const calls = path.join(dir, "calls"), failures = path.join(dir, "failures");
  const ssh = path.join(dir, "ssh");
  fs.writeFileSync(ssh, `#!/bin/sh
echo x >> "${calls}"
if [ "$(wc -l < "${calls}")" -le "$(cat "${failures}")" ]; then echo "ssh: Could not resolve hostname runner-alias: Temporary failure in name resolution" >&2; exit 255; fi
echo "bun=${Bun.version}"; echo disk=99999999; echo manager=ok; echo main=${"a".repeat(40)}; echo runs=0
`, { mode: 0o755 });
  const count = () => fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").split("\n").filter(Boolean).length : 0;
  const env = { LLV_GATE_RUNNER_CACHE: path.join(dir, "cache"), LLV_GATE_RUNNER_SSH: ssh, LLV_GATE_RUNNER_RESOLVE_RETRY_MS: "20" };
  const now = 1_800_000_000_000;
  // Two failed lookups, then the name resolves: the third try answers.
  fs.writeFileSync(failures, "2");
  expect(health(env, "r", now)).toMatchObject({ healthy: true });
  expect(count()).toBe(3);
  // A lookup that keeps failing is tried three times, and the next caller
  // asks again rather than reading a cached refusal.
  fs.rmSync(calls); fs.rmSync(path.join(dir, "cache"), { recursive: true, force: true });
  fs.writeFileSync(failures, "100");
  const refused = health(env, "r", now);
  expect(refused.healthy).toBeFalse();
  expect(refused.reason).toMatch(/^ssh exited 255: the runner's host name does not resolve on this machine \(asked 3 times over \d+ s\)$/);
  expect(count()).toBe(3);
  expect(health(env, "r", now + 1_000)).toMatchObject({ healthy: false });
  expect(count()).toBe(6);
  // The default waits are 1 and 3 s; any other failure is not asked again.
  const started = Date.now();
  expect(sshProbe({ ...env, LLV_GATE_RUNNER_RESOLVE_RETRY_MS: undefined }, "r", "true")).toMatchObject({ ok: false, unresolved: true });
  expect(Date.now() - started).toBeGreaterThanOrEqual(4_000);
  const denied = path.join(dir, "ssh-denied");
  fs.writeFileSync(denied, `#!/bin/sh
echo x >> "${calls}"
echo "runner-alias: Permission denied (publickey)." >&2
exit 255
`, { mode: 0o755 });
  fs.rmSync(calls);
  expect(sshProbe({ ...env, LLV_GATE_RUNNER_SSH: denied }, "r", "true")).toEqual({ ok: false, reason: "ssh exited 255: the runner refused this machine's key", unresolved: false });
  expect(count()).toBe(1);
});

// T30 (budget side).
test("the privacy scan gets what is left of the push budget less a minute, at least 30 s, or the publication budget", () => {
  const now = 1_800_000_000_000;
  expect(scanBudgetMs({}, now)).toBe(15 * 60_000);
  expect(scanBudgetMs({ LLV_GATE_PUSH_DEADLINE: String(now + 25 * 60_000) }, now)).toBe(24 * 60_000);
  expect(scanBudgetMs({ LLV_GATE_PUSH_DEADLINE: String(now + 45_000) }, now)).toBe(30_000);
  expect(scanBudgetMs({ LLV_GATE_PUSH_DEADLINE: String(now - 1) }, now)).toBe(30_000);
  expect(scanBudgetMs({ LLV_GATE_PUSH_DEADLINE: "soon" }, now)).toBe(15 * 60_000);
  expect(scanBudgetMs({ LLV_GATE_PUSH_DEADLINE: String(now + 25 * 60_000), LLV_GATE_RUNNER_SCAN_TIMEOUT_MS: "1000" }, now)).toBe(1000);
});

// T28: SSH's own diagnostics name the host, the account and its address.
test("a failing runner's reason keeps its kind and drops hosts, accounts, addresses and paths everywhere it is written", () => {
  const dir = scratch();
  const host = "gate-sentinel-host.example.net", account = "sentinel-account", address = "203.0.113.77";
  const stderrs = [
    `ssh: Could not resolve hostname ${host}: Name or service not known`,
    `${account}@${host}: Permission denied (publickey).`,
    `@@@@@@@@@@@@@@@@@@@@\nWARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nOffending ECDSA key in /home/${account}/.ssh/known_hosts:3\nHost key for ${host} (${address}) has changed\nHost key verification failed.`,
    `ssh: connect to host ${address} port 22: Connection refused`,
  ];
  const kinds = ["the runner's host name does not resolve", "the runner refused this machine's key", "the runner's host key is not the pinned one", "the runner refused the connection"];
  for (const [index, stderr] of stderrs.entries()) {
    const cache = path.join(dir, `cache-${index}`), ssh = path.join(dir, `ssh-${index}`), decision = path.join(dir, `decision-${index}`);
    fs.writeFileSync(ssh, `#!/bin/sh\ncat <<'EOF' >&2\n${stderr}\nEOF\nexit 255\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, "gate-runner.json"), JSON.stringify({ ssh: "runner-alias" }));
    const run = spawnSync(process.execPath, [path.join(import.meta.dir, "client.ts"), "bun", "test", "scripts/gate-runner/client.test.ts"], {
      cwd: REPO, encoding: "utf8", timeout: 60_000,
      env: { PATH: process.env.PATH, HOME: path.join(dir, "home"), TMPDIR: dir, LLV_STATE_DIR: path.join(dir, "state"), LLV_GATE_RUNNER_CONFIG: path.join(dir, "gate-runner.json"), LLV_GATE_RUNNER_CACHE: cache, LLV_GATE_RUNNER_SSH: ssh, LLV_GATE_RUNNER_DECISION: decision, LLV_GATE_RUNNER_RESOLVE_RETRY_MS: "10" } as unknown as NodeJS.ProcessEnv,
    });
    expect(run.status).toBe(0);
    expect(fs.readFileSync(decision, "utf8")).toBe("here\n");
    expect(run.stderr).toContain(`gate-runner: running here: the runner is unavailable: ssh exited 255: ${kinds[index]}`);
    const written = [run.stdout, run.stderr, ...fs.readdirSync(cache).map(name => fs.readFileSync(path.join(cache, name), "utf8"))].join("\n");
    expect(written).toContain(kinds[index]!);
    for (const sentinel of [host, account, address, "/home/", "known_hosts"]) expect(written).not.toContain(sentinel);
  }
  expect(sshFailure(null, "", true)).toBe("ssh did not answer within 10 s");
  expect(sshFailure(255, "something else entirely", false)).toBe("ssh exited 255");
  expect(redact(`clone failed: fatal: repository '/srv/${account}/mirror.git' does not exist; see https://${host}/x`)).toBe("clone failed: fatal: repository '<path>' does not exist; see <url>");
  expect(redact(`Timeout, server ${host} not responding. ${account}@${host} ${address}:22 fe80::1:2`)).toBe("Timeout, server <host> not responding. <account>@<host> <address> <address>");
  // Reasons the client itself writes keep every word.
  for (const reason of ["containment failed: systemctl --user set-property exited 1: refused by policy", `tree check failed: the runner checked out tree ${"a".repeat(40)} for ${"b".repeat(40)}`, "marked unhealthy until 05:44Z"]) expect(redact(reason)).toBe(reason);
});

// remoteOnly (remote-gate-runner.md §8.16): a command the runner takes never
// runs here. The runner's refusal ends it without a verdict; a command the
// runner never takes still runs here.
test("with remoteOnly an unavailable runner ends a routable command with no verdict instead of running it here", () => {
  const dir = scratch();
  const ssh = path.join(dir, "ssh"), config = path.join(dir, "gate-runner.json");
  fs.writeFileSync(ssh, "#!/bin/sh\necho 'ssh: connect to host 203.0.113.77 port 22: Connection refused' >&2\nexit 255\n", { mode: 0o755 });
  const run = (argv: string[], setting: Record<string, unknown>, index: number) => {
    fs.writeFileSync(config, JSON.stringify(setting));
    const decision = path.join(dir, `decision-${index}`), cache = path.join(dir, `cache-${index}`);
    const result = spawnSync(process.execPath, [path.join(import.meta.dir, "client.ts"), ...argv], {
      cwd: REPO, encoding: "utf8", timeout: 60_000,
      env: { PATH: process.env.PATH, HOME: path.join(dir, "home"), TMPDIR: dir, LLV_STATE_DIR: path.join(dir, "state"), LLV_GATE_RUNNER_CONFIG: config, LLV_GATE_RUNNER_CACHE: cache, LLV_GATE_RUNNER_SSH: ssh, LLV_GATE_RUNNER_DECISION: decision, LLV_GATE_RUNNER_RESOLVE_RETRY_MS: "10" } as unknown as NodeJS.ProcessEnv,
    });
    const log = path.join(cache, "runner-decisions.log");
    return { status: result.status, stderr: result.stderr, decision: fs.existsSync(decision) ? fs.readFileSync(decision, "utf8") : null,
      logged: fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map(line => line.split("\t")[1]) : [] };
  };
  const tests = ["bun", "test", "scripts/gate-runner/client.test.ts"];
  const refused = run(tests, { ssh: "runner-alias", remoteOnly: true }, 0);
  expect(refused.status).toBe(75);
  // No "here" answer: gate-slot.sh exits with this status and runs nothing.
  expect(refused.decision).toBeNull();
  expect(refused.stderr).toContain("gate-runner: no verdict: remote-runner-unavailable: the runner is unavailable: ssh exited 255: the runner refused the connection; remoteOnly keeps it off this machine");
  expect(refused.stderr).not.toContain("running here");
  expect(refused.logged).toEqual(["no-verdict"]);
  // Without the key, or with it false, the same refusal still runs here.
  for (const [index, setting] of [{ ssh: "runner-alias" }, { ssh: "runner-alias", remoteOnly: false }].entries()) {
    const here = run(tests, setting, index + 1);
    expect(here.status).toBe(0);
    expect(here.decision).toBe("here\n");
    expect(here.stderr).toContain("gate-runner: running here: the runner is unavailable");
    expect(here.logged).toEqual(["here"]);
  }
  // A command the runner never takes stays here under remoteOnly as well.
  const install = run(["npm", "install"], { ssh: "runner-alias", remoteOnly: true }, 3);
  expect(install.status).toBe(0);
  expect(install.decision).toBe("here\n");
  expect(install.logged).toEqual(["ineligible"]);
}, 120_000);
