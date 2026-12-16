import { expect, test, afterAll, afterEach, beforeAll } from "bun:test";
import { writeFileSync, mkdirSync, readFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { report, git, MergeBatch, MAX_REQUIRED_CHECK_POLLS, commandRunner, type CommandRunner } from "./merge-batch";
import { isolatedEnvironment } from "./local-gate";
import { batchView, cleanupBatchFixtures, FIXED_CARRY_TIME, isBatchMerge, isolateBatchGateLocks, landingFixture, restartBatch, successfulCommand, testResult } from "./merge-batch.fixture";

afterEach(cleanupBatchFixtures);
let restoreGateLocks: () => void;
beforeAll(() => { restoreGateLocks = isolateBatchGateLocks(); });
afterAll(() => restoreGateLocks());

test("T1 four main-only moves carry the original validation, rerun publication privacy and merge the fourth tip", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "value.ts", "export const value = 1;\n");
  await f.batch.build(`12@${head}`);
  const validated = structuredClone((await f.batch.gate()).gated!);
  f.commands.length = 0;
  let moves = 0;
  const published: string[] = [];
  const gh = async (args: string[]) => {
    if (args[0] === "pr" && args[1] === "view" && args[2] === "99" && moves < 4) {
      f.seed(`advance-${++moves}.txt`, "main movement");
      return batchView(f, "SUCCESS", "BEHIND");
    }
    if (args[0] === "pr" && ["create", "edit"].includes(args[1]!)) published.push(f.batch.read().tip);
    return f.batch.gh(args);
  };
  const state = await restartBatch(f, gh).land();
  expect(state.refreshes).toBe(0);
  expect(state.gated!.candidate).toEqual(validated.candidate);
  expect(state.gated!.tip).toBe(validated.tip);
  expect(state.gated!.members).toEqual(validated.members);
  expect(state.gated!.carried).toHaveLength(4);
  expect(state.gated!.carried!.every(entry => entry.at === FIXED_CARRY_TIME)).toBeTrue();
  expect(new Set(state.gated!.carried!.map(entry => entry.main)).size).toBe(4);
  expect(state.gated!.carried!.map(entry => entry.tip)).toEqual(published.slice(1));
  expect(f.commands.filter(args => args.includes("--check-commits"))).toHaveLength(5);
  expect(f.commands.filter(args => args.includes("--paths"))).toHaveLength(5);
  expect(f.commands.some(args => args.includes("tsc") || args.some(arg => arg.endsWith("eslint-changes.ts")) || args[3] === "test")).toBeFalse();
  expect(f.calls.find(isBatchMerge)!.at(-1)).toBe(`sha=${state.gated!.carried!.at(-1)!.tip}`);
  expect(report(state)).toContain(`Fully validated: ${JSON.stringify(validated.candidate)}`);
  expect(report(state)).toContain(`Carried: main ${state.base}`);
}, 30_000);

test.each([false, true])("T2 main moves during tests; conflict=%s determines whether the remainder needs a full gate", async conflict => {
  let moved = false, baselines = 0, types = 0;
  const f = landingFixture("green", async (cwd, args) => {
    if (args.includes("tsc")) types++;
    if (args[2] === "bun" && args[3] === "test") {
      if (readFileSync(join(cwd, "refresh.test.ts"), "utf8") === "native baseline") baselines++;
      if (!moved && cwd === f.batch.read().work) {
        moved = true;
        f.seed(conflict ? "story.txt" : "advance.txt", conflict ? "conflicting story\n" : "main moved");
      }
      return testResult("refresh.test.ts");
    }
    return successfulCommand(args);
  });
  f.seed("refresh.test.ts", "native baseline");
  const head = f.addPr(12, "refresh.test.ts", "candidate test");
  const other = f.addPr(13, "story.txt", "reviewed story\n");
  const built = await f.batch.build(`12@${head},13@${other}`);
  const state = await restartBatch(f).gate();
  expect(types).toBe(conflict ? 2 : 1);
  expect(baselines).toBe(conflict ? 2 : 1);
  expect(state.refreshes).toBe(conflict ? 1 : 0);
  expect(state.rows.map(row => row.status)).toEqual(["clean", conflict ? "deferred" : "clean"]);
  expect(state.gated!.candidate.main).toBe(conflict ? state.base : built.base);
  expect(state.gated!.carried).toHaveLength(conflict ? 0 : 1);
  expect((await restartBatch(f).land()).rows[0]!.status).toBe("merged");
}, 20_000);

test("a member head moving during hosted checks stays open and the rebuilt tip gets its own checks", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "healthy"), other = f.addPr(13, "b.txt", "moving");
  const built = await f.batch.build(`12@${head},13@${other}`);
  f.commands.length = 0;
  let moved = false;
  const gh = async (args: string[]) => {
    const result = await f.batch.gh(args);
    if (!moved && args[0] === "pr" && args[1] === "view" && args[2] === "99") {
      moved = true; f.views.get(13)!.headRefOid = f.base;
    }
    return result;
  };
  const state = await restartBatch(f, gh).land();
  expect(state.rows.map(row => row.status)).toEqual(["merged", "head-moved"]);
  expect(state.refreshes).toBe(1);
  expect(f.commands).toHaveLength(4);
  expect(state.gated).toBeNull();
  expect(f.calls.find(isBatchMerge)!.at(-1)).toBe(`sha=${state.tip}`);
  expect(state.tip).not.toBe(built.tip);
  expect(f.calls.filter(args => args[1] === "close").map(args => args[2])).toEqual(["12"]);
});

test("an unattributable hosted red on a refreshed tip stops without local work across restarts", async () => {
  const f = landingFixture();
  const a = f.addPr(12, "a.txt", "healthy");
  await f.batch.build(`12@${a}`); await f.batch.gate();
  let moved = false, fallbackLogs = 0;
  const gh = async (args: string[]) => {
    if (args[0] === "pr" && args[1] === "view" && args[2] === "99") {
      if (!moved) { moved = true; f.seed("advance.txt", "new main"); return batchView(f, "SUCCESS", "BEHIND"); }
      return batchView(f, "FAILURE");
    }
    if (args[0] === "run") { fallbackLogs++; return "unattributable hosted failure"; }
    return f.batch.gh(args);
  };
  f.commands.length = 0;
  await expect(restartBatch(f, gh).land()).rejects.toThrow("Cannot attribute red required checks");
  expect(f.commands.filter(args => args.includes("tsc"))).toHaveLength(0);
  expect(f.batch.read().refreshes).toBe(0);
  expect(f.batch.read().gated!.carried).toHaveLength(1);
  await expect(restartBatch(f, gh).land()).rejects.toThrow("Cannot attribute red required checks");
  expect(f.commands.filter(args => args.includes("tsc"))).toHaveLength(0);
  expect(fallbackLogs).toBe(2);
  expect(f.calls.some(isBatchMerge)).toBeFalse();
});

test("the finite land bound and carried evidence survive a fresh process adapter", async () => {
  const f = landingFixture("behind");
  const head = f.addPr(12, "a.txt", "healthy");
  await f.batch.build(`12@${head}`); await f.batch.gate();
  const state = f.batch.read(); state.landPolls = MAX_REQUIRED_CHECK_POLLS - 2; f.batch.save(state);
  await expect(restartBatch(f).land()).rejects.toThrow("polling bound");
  const exhausted = f.batch.read();
  expect(exhausted.landPolls).toBe(MAX_REQUIRED_CHECK_POLLS);
  expect(exhausted.refreshes).toBe(0);
  expect(exhausted.gated!.carried).toHaveLength(2);
  const commands = f.commands.length;
  const cliRoot = join(f.root, "cli"); mkdirSync(cliRoot);
  const ghFile = join(cliRoot, "gh");
  writeFileSync(ghFile, '#!/bin/sh\ncase "$1" in\nrepo) echo "example/fixture" ;;\napi) echo \'{"required_status_checks":{"contexts":["privacy"],"strict":true}}\' ;;\n*) exit 91 ;;\nesac\n');
  chmodSync(ghFile, 0o755);
  const result = await commandRunner(f.repo, [process.execPath, join(import.meta.dir, "merge-batch.ts"), "land"], {
    ...isolatedEnvironment(join(cliRoot, "isolation"), process.env), TMPDIR: f.root, PATH: `${cliRoot}:${process.env.PATH}`,
    LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:9",
  });
  expect(result.code).toBe(1); expect(result.output).toContain("polling bound");
  expect(f.commands).toHaveLength(commands);
  expect(f.batch.read().gated!.carried).toEqual(exhausted.gated!.carried);
  expect(f.calls.some(isBatchMerge)).toBeFalse();
}, 30_000);

test.each([false, true])("a legacy receipt is reusable only on its exact tuple, main moved=%s", async moved => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "healthy");
  await f.batch.build(`12@${head}`); await f.batch.gate();
  const state = f.batch.read(); delete state.gated!.members; delete state.gated!.carried; f.batch.save(state);
  if (moved) f.seed("advance.txt", "main moved");
  f.commands.length = 0;
  const landed = await restartBatch(f).land();
  expect(landed.refreshes).toBe(0);
  expect(landed.gated).toEqual(moved ? null : state.gated);
  expect(f.commands.filter(args => args.includes("tsc"))).toHaveLength(0);
});

test.each(["candidate privacy", "body privacy", "create", "edit", "reviews", "merge refusal"])("main movement during %s is rebuilt and merged only at the newest hosted-checked tip", async boundary => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "healthy");
  await f.batch.build(`12@${head}`); await f.batch.gate();
  // An initial main move ensures that the edit path has a prior publication.
  let moved = false, preparedEdit = false;
  const advance = () => { moved = true; f.seed("advance-race.txt", "main moved during await"); };
  const gh = async (args: string[]) => {
    if (boundary === "edit" && !preparedEdit && args[0] === "pr" && args[1] === "view" && args[2] === "99") {
      preparedEdit = true; f.seed("advance-edit.txt", "prepare edit"); return batchView(f, "SUCCESS", "BEHIND");
    }
    const result = await f.batch.gh(args);
    if (!moved && ((args[0] === "pr" && args[1] === boundary) || (boundary === "reviews" && args[1]?.includes("/99/reviews?")))) advance();
    return result;
  };
  const run: CommandRunner = async (cwd, args, env) => {
    if (args[0] === "gh") {
      const request = args.slice(1);
      if (!moved && boundary === "merge refusal" && isBatchMerge(request)) {
        expect(request).toContain("--include");
        advance();
        return { code: 1, output: "HTTP/2.0 405 Method Not Allowed\r\n\r\n" };
      }
      return { code: 0, output: await gh(request) };
    }
    const result = await f.batch.run(cwd, args, env);
    if (!moved && args[3] === "scripts/privacy-publication-gate.ts" && ((boundary === "candidate privacy" && args.includes("--check-commits"))
      || (boundary === "body privacy" && args.includes("--paths")))) advance();
    return result;
  };
  const state = await new MergeBatch(f.repo, f.batch.stateFile, run, undefined, async () => {}, () => FIXED_CARRY_TIME, f.batch.admission).land();
  expect(moved).toBeTrue(); expect(state.refreshes).toBe(0);
  const carries = state.gated!.carried!;
  expect(carries.at(-1)!.main).toBe(state.base);
  expect(f.calls.findLast(isBatchMerge)!.at(-1)).toBe(`sha=${carries.at(-1)!.tip}`);
  expect(state.rows[0]!.status).toBe("merged");
}, 30_000);

test("T4 a carried hosted typecheck red stops while an explicit real TypeScript bisect diagnoses it", async () => {
  const compiler = join(import.meta.dir, "../node_modules/typescript/bin/tsc");
  let types = 0, bisects = 0;
  const runner: CommandRunner = async (cwd, args, env) => {
    if (args.includes("tsc")) {
      types++;
      return commandRunner(cwd, args.slice(2), { ...(env ?? process.env), PATH: compilerPath });
    }
    if (args[0] === "git" && args[1] === "bisect") {
      bisects++;
      expect(args.slice(2, 4)).toEqual(["run", process.execPath]);
      return commandRunner(cwd, args, { ...(env ?? process.env), PATH: compilerPath, LLV_GATE_PSI_FILE: pressureFile });
    }
    return successfulCommand(args);
  };
  const f = landingFixture("green", runner);
  const compilerPath = compilerShim(f.root, `exec ${shellArgument(process.execPath)} ${shellArgument(compiler)} --noEmit\n`);
  // The real bisect uses a private gate queue and a deterministic CPU sample.
  const pressureFile = join(f.root, "cpu-pressure");
  writeFileSync(pressureFile, "some avg10=0.00 total=1\n");
  f.seed("tsconfig.json", JSON.stringify({
    compilerOptions: { strict: true, lib: ["ES5"], types: [], skipLibCheck: true },
    include: ["*.ts"],
  }));
  f.seed("contract.ts", "export const requireCount = (value: number) => value;\n");
  const a = f.addPr(12, "healthy.ts", "export const healthy = true;\n");
  const b = f.addPr(13, "feature.ts", 'import { requireCount } from "./contract"; requireCount(1);\n');
  await f.batch.build(`12@${a},13@${b}`); await f.batch.gate();
  let moved = false;
  const gh = async (args: string[]) => {
    if (args[0] === "pr" && args[1] === "view" && args[2] === "99") {
      if (!moved) {
        moved = true; f.seed("contract.ts", "export const requireCount = (value: string) => value;\n");
        return batchView(f, "SUCCESS", "BEHIND");
      }
      if (f.batch.read().rows[1]!.status === "clean") return batchView(f, "FAILURE").replaceAll('"privacy"', '"typecheck"');
    }
    if (args[0] === "api" && args[1]!.endsWith("branches/main")) return JSON.stringify({ protection: { required_status_checks: { contexts: ["typecheck"] } } });
    if (args[0] === "api" && args[1]!.endsWith("/protection")) return JSON.stringify({ required_status_checks: { contexts: ["typecheck"], strict: true } });
    if (args[0] === "run") throw new Error("Unexpected workflow log for typecheck");
    const result = await f.batch.gh(args);
    return args[0] === "pr" && args[1] === "view" && args[2] === "99" ? result.replaceAll('"privacy"', '"typecheck"') : result;
  };
  const land = () => restartBatch(f, gh, runner).land();
  await expect(land()).rejects.toThrow("Cannot attribute red required checks");
  expect(types).toBe(1);
  expect(bisects).toBe(0);
  expect(f.batch.read().gated!.carried).toHaveLength(1);

  const diagnostics = await restartBatch(f, f.batch.gh, runner).gate();
  expect(bisects).toBe(1);
  expect(types).toBeGreaterThan(1);
  expect(diagnostics.rows.map(row => row.status)).toEqual(["clean", "clean"]);
  expect(diagnostics.attributionLog.map(entry => [entry.test.file, entry.prs, entry.reason]))
    .toEqual([["tsc", [13], "local diagnostic only"]]);
  expect(diagnostics.refreshes).toBe(0);
  expect(diagnostics.gated).toBeNull();
  expect(diagnostics.validationHistory![0]!.carried).toHaveLength(1);

  const typesAfterDiagnostics = types;
  await expect(land()).rejects.toThrow("Cannot attribute red required checks");
  expect(types).toBe(typesAfterDiagnostics);
  expect(bisects).toBe(1);
  expect(f.calls.some(isBatchMerge)).toBeFalse();
}, 60_000);

const shellArgument = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
function compilerShim(root: string, body: string): string {
  const bin = join(root, "compiler-bin"); mkdirSync(bin);
  const file = join(bin, "bunx");
  writeFileSync(file, `#!/bin/sh\n${body}`); chmodSync(file, 0o755);
  return `${bin}:${process.env.PATH}`;
}

test("selected main-only carry ends when the next main excludes a member", async () => {
  const f = landingFixture();
  f.addPr(12, "first.txt", "first");
  const head = f.addPr(13, "second.txt", "second");
  f.evidence();
  await f.batch.select();
  await f.batch.build("--selected");
  const initial = await f.batch.gate();
  f.seed("other.txt", "other");
  let carried = false;
  const gh = async (args: string[]) => {
    if (args[1] === "create") {
      carried = f.batch.read().gated?.carried?.length === 1;
      f.seed("second.txt", "conflict");
    }
    return f.batch.gh(args);
  };
  await expect(restartBatch(f, gh).land()).rejects.toThrow("Missing integration");
  expect(carried).toBeTrue();
  expect(f.batch.read().gated).toBeNull();
  expect(f.batch.read().validationHistory?.at(-1)?.tip).toBe(initial.tip);
  writeFileSync(join(f.root, "merge-batch-handoffs.json"), JSON.stringify([{ number: 13, head, action: "integration", laneId: "successor" }]));
  await expect(restartBatch(f).land()).rejects.toThrow("gate --local");
  await restartBatch(f).gate();
  const landed = await restartBatch(f).land();
  expect(f.commands.filter(args => args.includes("tsc"))).toHaveLength(2);
  expect(landed.rows.map(row => row.status)).toEqual(["merged", "deferred"]);
  expect(f.calls.filter(isBatchMerge)).toHaveLength(1);
}, 30_000);
