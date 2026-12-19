import { expect, test, afterAll, afterEach, beforeAll } from "bun:test";
import { writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { git, MergeBatch, commandRunner, type CommandRunner, candidateOf, requiredVerdict } from "./merge-batch";
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { POST as batchLanding } from "../src/app/api/forge/batch-landing/route";
import { proxy } from "../src/proxy";
import { agentRegistry, closeAgentRegistryForTests } from "../src/lib/agent/registry";
import { projectIdentityFromRemote } from "../src/lib/projects/identity";
import { buildPipeline, createPipelineWithDelivery, withDeliveryMutation } from "../src/lib/pipelines/store";
import { withAgentConfigSandbox } from "../src/lib/runtime/agentConfigSandbox";
import { agentCodexPublicationPolicy } from "../src/lib/git/agentPublicationIdentity";
import * as merger from "./merge-batch";
import { bindGateCheckRoot } from "../src/lib/runtime/gateCheckTool";
import { GATE_CHECK_LAUNCH_ROOT_ENV, GATE_CHECK_ROOT_ENV, GATE_CHECK_ROOT_IDENTITY_ENV } from "../src/lib/runtime/gateCheckRecord";
import { isolatedEnvironment } from "./local-gate";
import { FIXED_CARRY_TIME, batchView, cleanupBatchFixtures, extendPr, isBatchMerge, isolateBatchGateLocks, landingFixture, restartBatch, review, unchangedCulprit } from "./merge-batch.fixture";

afterEach(cleanupBatchFixtures);
let restoreGateLocks: () => void;
beforeAll(() => { restoreGateLocks = isolateBatchGateLocks(); });
afterAll(() => restoreGateLocks());

test("one batch rebase-merges without a local receipt with exact head, closes originals with landed SHAs and keeps branches", async () => {
  const f = landingFixture();
  const a = f.addPr(12, "a.txt", "good"), b = f.addPr(13, "b.txt", "good");
  const built = await f.batch.build(`12@${a},13@${b}`);
  const state = await f.batch.land();
  expect(state.rows.map((row) => row.status)).toEqual(["merged", "merged"]);
  expect(state.rows[0]!.commit).not.toBe(built.rows[0]!.commit);
  expect(state.gated).toBeNull();
  expect(f.commands).toHaveLength(2);
  expect(f.commands[0]).toContain("--check-commits");
  expect(f.commands[1]).toContain("--paths");
  expect(f.calls.filter(isBatchMerge)).toHaveLength(1);
  expect(f.calls.filter((args) => args[1] === "close").map((args) => args[args.indexOf("--comment") + 1]))
    .toEqual(state.rows.map((row) => `Landed on main as ${row.commit} through #99. https://github.com/example/fixture/pull/99`));
  expect(git(f.repo, ["ls-remote", "origin", "refs/heads/topic-12"])).toContain(a);
  for (let index = 0; index < state.rows.length; index++) {
    const landed = state.rows[index]!.commit, original = built.rows[index]!.commit;
    expect(git(f.repo, ["show", "-s", "--format=%an%n%ae", landed]))
      .toBe(git(built.work, ["show", "-s", "--format=%an%n%ae", original]));
    expect(git(f.repo, ["show", "-s", "--format=%cn%n%ce", landed]))
      .toBe(`${f.forge.committerName}\n${f.forge.committerEmail}`);
    expect(git(f.repo, ["show", "-s", "--format=%B", landed]))
      .toBe(git(built.work, ["show", "-s", "--format=%B", original]));
  }
});

test("an attributed red required check drops its PR and lands the remainder", async () => {
  const f = landingFixture("attributed");
  const a = f.addPr(12, "a.txt", "good"), b = f.addPr(13, "b.txt", "bad");
  f.views.get(12)!.statusCheckRollup = [{ name: "privacy", status: "COMPLETED", conclusion: "SUCCESS" }];
  f.views.get(13)!.statusCheckRollup = [{ name: "privacy", status: "COMPLETED", conclusion: "FAILURE" }];
  await f.batch.build(`12@${a},13@${b}`); await f.batch.gate();
  const state = await f.batch.land();
  expect(state.rows.map((row) => row.status)).toEqual(["merged", "culprit"]);
  expect(f.calls.filter(isBatchMerge)).toHaveLength(1);
  expect(git(f.repo, ["ls-tree", "--name-only", "HEAD"])).not.toContain("b.txt");
});

test("an unattributable red merges nothing", async () => {
  const f = landingFixture("unknown");
  const a = f.addPr(12, "a.txt", "good");
  await f.batch.build(`12@${a}`); await f.batch.gate();
  await expect(f.batch.land()).rejects.toThrow("Cannot attribute red required checks");
  expect(f.calls.filter(isBatchMerge)).toHaveLength(0);
});

test("privacy log notices remain diagnostic when every reviewed member check is green", async () => {
  const f = landingFixture("privacy-file");
  const a = f.addPr(12, "a.txt", "good"), b = f.addPr(13, "b.txt", "also good");
  f.views.get(12)!.statusCheckRollup = [{ name: "privacy", status: "COMPLETED", conclusion: "SUCCESS" }];
  f.views.get(13)!.statusCheckRollup = [{ name: "privacy", status: "COMPLETED", conclusion: "SUCCESS" }];
  await f.batch.build(`12@${a},13@${b}`);
  await expect(f.batch.land()).rejects.toThrow("Cannot attribute red required checks");
  expect(f.batch.read().rows.map(row => row.status)).toEqual(["clean", "clean"]);
  expect(f.batch.read().hostedAttribution?.at(-1)).toMatchObject({ check: "privacy", source: "privacy diagnostic" });
  expect(f.calls.some(args => isBatchMerge(args) || args[1] === "close")).toBeFalse();
  expect(f.calls.some(args => args[0] === "run" && args[1] === "view")).toBeTrue();
});

test("a required check from another GitHub App stays pending and cannot merge", async () => {
  expect(requiredVerdict([{ context: "typecheck", app_id: 17 }], [
    { name: "typecheck", app: { id: "MDM6QXBwMTc=", databaseId: 17 }, status: "COMPLETED", conclusion: "SUCCESS" },
  ])).toBe("green");
  expect(requiredVerdict([{ context: "typecheck", app_id: 17 }], [
    { name: "typecheck", app: { id: "MDM6QXBwMjM=", databaseId: 23 }, status: "COMPLETED", conclusion: "SUCCESS" },
  ])).toBe("pending");
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "healthy");
  await f.batch.build(`12@${head}`);
  const state = f.batch.read(); state.landPolls = 239; f.batch.save(state);
  const gh = async (args: string[]) => {
    if (args[0] === "api" && args[1]?.endsWith("/protection")) return JSON.stringify({
      required_status_checks: { checks: [{ context: "privacy", app_id: 17 }], strict: true },
    });
    if (args[0] === "pr" && args[1] === "view" && args[2] === "99") return JSON.stringify({
      state: "OPEN", baseRefName: "main", headRefName: f.batch.read().branch, headRefOid: f.batch.read().tip,
      mergeStateStatus: "CLEAN", statusCheckRollup: [{ name: "privacy", app: { id: "MDM6QXBwMjM=", databaseId: 23 }, status: "COMPLETED", conclusion: "SUCCESS" }],
    });
    return f.batch.gh(args);
  };
  await expect(restartBatch(f, gh).land()).rejects.toThrow("polling bound");
  expect(f.calls.some(isBatchMerge)).toBeFalse();
});

test("a red check run from the required App attributes only the member red on its reviewed head", async () => {
  const f = landingFixture();
  const bad = f.addPr(12, "bad.txt", "bad"), good = f.addPr(13, "good.txt", "good");
  const built = await f.batch.build(`12@${bad},13@${good}`);
  const gh = async (args: string[]) => {
    if (args[0] === "api" && args[1]?.endsWith("/protection")) return JSON.stringify({
      required_status_checks: { checks: [{ context: "typecheck", app_id: 17 }], strict: true },
    });
    if (args[0] === "api" && args[1]?.includes("/check-runs")) {
      const sha = /\/commits\/([a-f0-9]+)\/check-runs/.exec(args[1])?.[1];
      const failing = sha === built.tip || sha === bad;
      return JSON.stringify({ name: "typecheck", status: "completed", conclusion: failing ? "failure" : "success", app_id: 17 });
    }
    if (args[0] === "pr" && args[1] === "view" && args[2] === "99" && f.batch.read().tip === built.tip) return JSON.stringify({
      state: "OPEN", baseRefName: "main", headRefName: f.batch.read().branch, headRefOid: built.tip,
      mergeStateStatus: "CLEAN", statusCheckRollup: [{ name: "typecheck", status: "COMPLETED", conclusion: "FAILURE" }],
    });
    if (args[0] === "pr" && args[1] === "view" && args[2] === "12" && args[4]?.includes("statusCheckRollup")) return JSON.stringify({
      number: 12, headRefOid: bad, statusCheckRollup: [{ name: "typecheck", status: "COMPLETED", conclusion: "FAILURE" }],
    });
    return f.batch.gh(args);
  };
  const state = await restartBatch(f, gh).land();
  expect(state.rows.map(row => row.status)).toEqual(["culprit", "merged"]);
  expect(state.hostedAttribution?.[0]).toMatchObject({ check: "typecheck", prs: [12], source: "reviewed head" });
  expect(f.calls.some(isBatchMerge)).toBeTrue();
});

test("same-name red check from another App cannot identify a member", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "healthy");
  const built = await f.batch.build(`12@${head}`);
  const gh = async (args: string[]) => {
    if (args[0] === "api" && args[1]?.endsWith("/protection")) return JSON.stringify({
      required_status_checks: { checks: [{ context: "privacy", app_id: 17 }], strict: true },
    });
    if (args[0] === "pr" && args[1] === "view" && args[2] === "12" && args[4]?.includes("statusCheckRollup")) return JSON.stringify({
      number: 12, headRefOid: head,
      statusCheckRollup: [{ name: "privacy", app: { id: "MDM6QXBwMjM=", databaseId: 23 }, status: "COMPLETED", conclusion: "FAILURE" }],
    });
    if (args[0] === "pr" && args[1] === "view" && args[2] === "99") return JSON.stringify({
      state: "OPEN", baseRefName: "main", headRefName: f.batch.read().branch, headRefOid: built.tip,
      mergeStateStatus: "CLEAN", statusCheckRollup: [{ name: "privacy", app: { id: "MDM6QXBwMTc=", databaseId: 17 }, status: "COMPLETED", conclusion: "FAILURE" }],
    });
    return f.batch.gh(args);
  };
  await expect(restartBatch(f, gh).land()).rejects.toThrow("Cannot attribute red required checks");
  expect(f.batch.read().rows[0]!.status).toBe("clean");
  expect(f.calls.some(args => isBatchMerge(args) || args[1] === "close")).toBeFalse();
});

test("main moving at the merge boundary republishes and lands once with the PR's original base OID", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "healthy");
  const built = await f.batch.build(`12@${head}`);
  let newMain: string | undefined;
  const gh = async (args: string[]) => {
    if (!newMain && args.some(arg => arg.startsWith("query=query LandingSnapshot("))) {
      expect(f.batch.read().published).toBe(built.tip);
      f.seed("advance.txt", "main moved");
      newMain = git(f.repo, ["rev-parse", "origin/main"]);
    }
    return f.batch.gh(args);
  };
  const landed = await restartBatch(f, gh).land();
  expect(landed.base).toBe(newMain!);
  expect(landed.published).toBe(landed.tip);
  expect(landed.tip).not.toBe(built.tip);
  expect(f.calls.filter(args => args[1] === "edit")).toHaveLength(1);
  const writes = f.calls.filter(isBatchMerge);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toContain(`sha=${landed.tip}`);
  expect(landed.rows[0]!.detail).toBe("closed");
});

test("an unreadable main ref at the merge boundary leaves the batch open", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "healthy");
  await f.batch.build(`12@${head}`);
  const gh = async (args: string[]) => {
    const result = await f.batch.gh(args);
    return args.some(arg => arg.startsWith("query=query LandingSnapshot("))
      ? JSON.stringify({ ...JSON.parse(result), main: null }) : result;
  };
  await expect(restartBatch(f, gh).land()).rejects.toThrow("Cannot verify main");
  expect(f.calls.some(args => isBatchMerge(args) || args[1] === "close")).toBeFalse();
});

test("retargeting the batch PR during member review leaves both branches untouched", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "healthy");
  await f.batch.build(`12@${head}`);
  const gh = async (args: string[]) => {
    const result = await f.batch.gh(args);
    if (args[0] === "api" && args[1]?.includes("/12/reviews?")) f.setBatchBase("alternate");
    return result;
  };
  await expect(restartBatch(f, gh).land()).rejects.toThrow("Batch destination or head changed at merge boundary");
  expect(f.calls.some(isBatchMerge)).toBeFalse();
  expect(git(f.repo, ["ls-remote", "origin", "refs/heads/main"]).split(/\s/)[0]).toBe(f.base);
  expect(git(f.repo, ["ls-remote", "origin", `refs/heads/${f.batch.read().branch}`]).split(/\s/)[0]).toBe(f.batch.read().tip);
});

test("retargeting after the final batch-only read stops the write to either branch", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "healthy");
  git(f.repo, ["push", "origin", `${f.base}:refs/heads/alternate`]);
  await f.batch.build(`12@${head}`);
  let reads = 0;
  const gh = async (args: string[]) => {
    const result = await f.batch.gh(args);
    if (args[0] === "pr" && args[1] === "view" && args[2] === "99" && ++reads === 2) f.setBatchBase("alternate");
    return result;
  };
  await expect(restartBatch(f, gh).land()).rejects.toThrow("Batch destination or head changed at merge boundary");
  expect(reads).toBe(2);
  expect(f.calls.some(isBatchMerge)).toBeFalse();
  for (const ref of ["main", "alternate"]) expect(git(f.repo, ["ls-remote", "origin", `refs/heads/${ref}`]).split("\t")[0]).toBe(f.base);
});

test.each([1, 2])("a member advancing after snapshot %i excludes its old patch", async after => {
  const f = landingFixture();
  const a = f.addPr(12, "a.txt", "first"), b = f.addPr(13, "b.txt", "second");
  const built = await f.batch.build(`12@${a},13@${b}`);
  let snapshots = 0;
  const gh = async (args: string[]) => {
    const result = await f.batch.gh(args);
    if (args[0] === "pr" && args[1] === "view" && args[2] === "13"
      && args[4] === "number,headRefOid" && ++snapshots === after) {
      const next = extendPr(f, 12, { "a.txt": "advanced" });
      f.views.get(12)!.headRefOid = next;
      f.views.get(12)!.headRefName = "topic-12";
    }
    return result;
  };
  const landed = await restartBatch(f, gh).land();
  expect(landed.rows.map(row => row.status)).toEqual(["head-moved", "merged"]);
  expect(landed.tip).not.toBe(built.tip);
  expect(git(f.repo, ["ls-tree", "--name-only", landed.tip])).not.toContain("a.txt");
  expect(f.calls.find(isBatchMerge)!.at(-1)).toBe(`sha=${landed.tip}`);
});

test.each([
  { change: "retarget", reply: "green" }, { change: "retarget", reply: "lost-response" },
  { change: "member push", reply: "green" }, { change: "member push", reply: "lost-response" },
] as const)("a $change inside the forge write stops closure across restart ($reply)", async ({ change, reply }) => {
  const f = landingFixture(reply);
  const head = f.addPr(12, "a.txt", "healthy");
  git(f.repo, ["branch", "alternate", f.base]);
  git(f.repo, ["push", "origin", "alternate"]);
  const built = await f.batch.build(`12@${head}`);
  const gh = async (args: string[]) => {
    if (isBatchMerge(args)) {
      if (change === "retarget") f.setBatchBase("alternate");
      else extendPr(f, 12, { "a.txt": "new work" });
    }
    return f.batch.gh(args);
  };
  const destination = change === "retarget" ? "alternate" : "main";
  await expect(restartBatch(f, gh).land()).rejects.toThrow(`GitHub merged batch #99 into ${destination}`);
  const state = f.batch.read();
  expect(state.landingIncident).toContain(change === "retarget" ? "destination or head" : `#12 ${head} ->`);
  expect(state.landed).toBeFalse();
  expect(state.rows[0]!.status).toBe("clean");
  const landed = git(f.repo, ["rev-parse", `origin/${destination}`]);
  expect(git(f.repo, ["rev-parse", `${landed}^{tree}`])).toBe(git(f.repo, ["rev-parse", `${built.tip}^{tree}`]));
  expect(git(f.repo, ["rev-parse", change === "retarget" ? "origin/main" : "origin/alternate"])).toBe(f.base);
  const retry = await commandRunner(f.repo, [process.execPath, join(import.meta.dir, "merge-batch.ts"), "land"], {
    ...isolatedEnvironment(join(f.root, "resume"), process.env), TMPDIR: f.root,
    LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1",
  });
  expect(retry.code).toBe(1);
  expect(retry.output).toContain(state.landingIncident!);
  expect(f.calls.filter(isBatchMerge)).toHaveLength(1);
  expect(f.calls.some(args => args[1] === "close")).toBeFalse();
});

test("a legacy run with a locally excluded member must rebuild the original reviewed list", async () => {
  const f = landingFixture();
  const first = f.addPr(12, "first.txt", "first"), second = f.addPr(13, "second.txt", "second");
  const state = await f.batch.build(`12@${first},13@${second}`);
  // The old gate removed the last patch and stored a consistent reduced tip.
  state.version = 3;
  state.rows[1]!.status = "culprit";
  state.rows[1]!.detail = "local test regression";
  state.tip = state.rows[0]!.commit;
  git(state.work, ["reset", "--hard", state.tip]);
  f.batch.save(state);
  const calls = f.calls.length;
  await expect(restartBatch(f).land()).rejects.toThrow("build the original reviewed list in a fresh TMPDIR");
  expect(f.calls).toHaveLength(calls);
  expect(git(f.repo, ["rev-parse", "origin/main"])).toBe(f.base);
});

test("a successful merge with a lost response recovers receipts without rebuilding or merging again", async () => {
  const f = landingFixture("lost-response");
  const a = f.addPr(12, "a.txt", "good");
  await f.batch.build(`12@${a}`); await f.batch.gate();
  const state = await f.batch.land();
  expect(state.rows[0]!.status).toBe("merged");
  expect((await f.batch.land()).rows[0]!.detail).toBe("closed");
  expect(f.calls.filter(isBatchMerge)).toHaveLength(1);
});

test.each(["connection reset", "HTTP/2.0 502 Bad Gateway"])("a delayed merge after %s recovers each original with one write", async diagnostic => {
  const f = landingFixture();
  const a = f.addPr(12, "a.txt", "first"), b = f.addPr(13, "b.txt", "second");
  const built = await f.batch.build(`12@${a},13@${b}`);
  const writes: string[][] = [];
  const run: CommandRunner = async (cwd, args, env) => {
    if (args[0] !== "gh") return f.batch.run(cwd, args, env);
    const request = args.slice(1);
    if (isBatchMerge(request)) {
      writes.push(request);
      return { code: 1, output: diagnostic };
    }
    return { code: 0, output: await f.batch.gh(request) };
  };
  const resume = () => new MergeBatch(f.repo, f.batch.stateFile, run, undefined, undefined, undefined, f.batch.admission).land();
  await expect(resume()).rejects.toThrow("Merge outcome unknown");
  expect(f.batch.read().mergeIntent).toBe(built.tip);
  await expect(resume()).rejects.toThrow("Recorded merge attempt is still open");
  expect(f.batch.read().mergeIntent).toBe(built.tip);
  expect(f.calls.some(args => args[1] === "close")).toBeFalse();

  // The forge now applies the request whose client already disconnected.
  await f.batch.gh(writes[0]!);
  const mergedTip = git(f.repo, ["rev-parse", "origin/main"]);
  const landed = await resume();
  expect(writes).toHaveLength(1);
  expect(landed.tip).toBe(built.tip);
  expect(landed.base).toBe(built.base);
  expect(landed.landPolls).toBe(1);
  expect(landed.rows.map(row => [row.status, row.commit])).toEqual([
    ["merged", git(f.repo, ["rev-parse", `${mergedTip}^`])], ["merged", mergedTip],
  ]);
  expect(f.calls.filter(args => args[1] === "close").map(args => args[2])).toEqual(["12", "13"]);
});

test("a red required check names a member only on its reviewed head, then rebuilds and waits for the remainder", async () => {
  const f = landingFixture();
  const healthy = f.addPr(12, "healthy.txt", "healthy");
  const bad = f.addPr(13, "bad.txt", "bad");
  const built = await f.batch.build(`12@${healthy},13@${bad}`);
  let waited = 0;
  const seen: string[] = [];
  const gh = async (args: string[]) => {
    if (args[1]?.endsWith("/protection")) return JSON.stringify({ required_status_checks: { contexts: ["typecheck"], strict: true } });
    if (args[0] === "pr" && args[1] === "view" && args[3] === "--json" && args[4]?.endsWith("statusCheckRollup")) {
      const number = Number(args[2]);
      const conclusion = number === 13 ? "FAILURE" : "SUCCESS";
      return JSON.stringify({ number, headRefOid: f.views.get(number)!.headRefOid,
        statusCheckRollup: [{ name: "typecheck", status: "COMPLETED", conclusion }] });
    }
    if (args[0] === "pr" && args[1] === "view" && args[2] === "99" && args[4]?.includes("statusCheckRollup")) {
      const state = f.batch.read();
      seen.push(state.tip);
      return batchView(f, state.tip === built.tip ? "FAILURE" : waited ? "SUCCESS" : "").replaceAll('"privacy"', '"typecheck"');
    }
    return f.batch.gh(args);
  };
  const batch = new MergeBatch(f.repo, f.batch.stateFile, f.batch.run, gh, async () => {
    waited++;
    expect(f.calls.some(isBatchMerge)).toBeFalse();
  }, undefined, f.batch.admission);
  const state = await batch.land();
  expect(waited).toBe(1);
  expect(seen).toEqual([built.tip, state.tip, state.tip, state.tip]);
  expect(state.rows.map(row => row.status)).toEqual(["merged", "culprit"]);
  expect(state.rows[1]!.detail).toBe("typecheck: failed on unchanged reviewed head");
  expect(state.hostedAttribution).toEqual([{ candidate: candidateOf(built), tip: built.tip, check: "typecheck", prs: [13], source: "reviewed head" }]);
  expect(f.calls.find(isBatchMerge)!.at(-1)).toBe(`sha=${state.tip}`);
  expect(state.gated).toBeNull();
  expect(f.commands).toHaveLength(4);
  unchangedCulprit(f, 13, bad);
});

test.each(["wrong head", "different check", "pending rerun"])("hosted attribution refuses %s evidence", async evidence => {
  const f = landingFixture();
  const head = f.addPr(12, "healthy.txt", "healthy");
  const built = await f.batch.build(`12@${head}`);
  const gh = async (args: string[]) => {
    if (args[1]?.endsWith("/protection")) return JSON.stringify({ required_status_checks: { contexts: ["typecheck"], strict: true } });
    if (args[0] === "pr" && args[1] === "view" && args[4]?.endsWith("statusCheckRollup")) {
      return JSON.stringify({ number: 12, headRefOid: evidence === "wrong head" ? built.base : head,
        statusCheckRollup: [{ name: evidence === "different check" ? "runtime-gate" : "typecheck",
          status: evidence === "pending rerun" ? "IN_PROGRESS" : "COMPLETED", conclusion: "FAILURE" }] });
    }
    if (args[0] === "pr" && args[1] === "view" && args[2] === "99") return batchView(f, "FAILURE").replaceAll('"privacy"', '"typecheck"');
    return f.batch.gh(args);
  };
  await expect(restartBatch(f, gh).land()).rejects.toThrow(`Cannot attribute red required checks on ${built.tip}: typecheck`);
  expect(f.batch.read().rows[0]!.status).toBe("clean");
  expect(f.batch.read().hostedAttribution).toBeUndefined();
  expect(f.calls.some(args => isBatchMerge(args) || args[1] === "close")).toBeFalse();
  expect(f.commands).toHaveLength(2);
});

test("a single moved member cannot publish or merge its reviewed patch", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "healthy.txt", "healthy");
  const built = await f.batch.build(`12@${head}`);
  f.views.get(12)!.headRefOid = built.base;
  const state = await f.batch.land();
  expect(state.rows[0]!.status).toBe("head-moved");
  expect(state.tip).toBe(built.base);
  expect(f.calls.some(args => isBatchMerge(args) || ["create", "close"].includes(args[1]!))).toBeFalse();
  expect(f.commands).toEqual([]);
});

test("a failed build cannot be reported as an empty landed batch", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "healthy.txt", "healthy");
  const broken = restartBatch(f, async args => {
    if (args[0] === "api" && args[1] === "graphql") throw new Error("closing references unavailable");
    return f.batch.gh(args);
  });
  await expect(broken.build(`12@${head}`)).rejects.toThrow("closing references unavailable");
  await expect(restartBatch(f).land()).rejects.toThrow("Batch build did not complete");
  expect(f.batch.read().landed).toBeFalse();
  expect(f.commands).toEqual([]);
});

test("T6 a late human request drops its member; a bot request survives the rebuilt batch", async () => {
  const f = landingFixture();
  const a = f.addPr(12, "a.txt", "healthy"), b = f.addPr(13, "b.txt", "human veto"), c = f.addPr(14, "c.txt", "bot request");
  await f.batch.build(`12@${a},13@${b},14@${c}`); await f.batch.gate();
  f.commands.length = 0;
  const gh = async (args: string[]) => {
    if (args[0] === "api" && args[1]!.includes("/reviews?")) {
      expect(args).toContain("--paginate");
      if (args[1]!.includes("/13/")) return review("reviewer-a", "CHANGES_REQUESTED");
      if (args[1]!.includes("/14/")) return review("automation[bot]", "CHANGES_REQUESTED");
      return "";
    }
    return f.batch.gh(args);
  };
  const state = await restartBatch(f, gh).land();
  expect(state.rows.map(row => row.status)).toEqual(["merged", "culprit", "merged"]);
  expect(state.rows[1]!.detail).toBe("review: human change request outstanding");
  expect(state.refreshes).toBe(1);
  expect(f.commands.filter(args => args.includes("tsc"))).toHaveLength(0);
  expect(git(f.repo, ["ls-remote", "origin", "refs/heads/topic-13"]).split(/\s/)[0]).toBe(b);
});

test.each([
  { name: "paginated late human", reviews: [...Array.from({ length: 100 }, () => review("automation[bot]", "COMMENTED")), review("reviewer-a", "CHANGES_REQUESTED")], blocked: true },
  { name: "approval clears the same human", reviews: [review("reviewer-a", "CHANGES_REQUESTED"), review("REVIEWER-A", "APPROVED")], blocked: false },
  { name: "dismissal clears the same human", reviews: [review("reviewer-a", "CHANGES_REQUESTED"), review("reviewer-a", "DISMISSED")], blocked: false },
  { name: "comment leaves a human request standing", reviews: [review("reviewer-a", "CHANGES_REQUESTED"), review("reviewer-a", "COMMENTED")], blocked: true },
  { name: "pending leaves a human request standing", reviews: [review("reviewer-a", "CHANGES_REQUESTED"), review("reviewer-a", "PENDING")], blocked: true },
  { name: "another human cannot clear a request", reviews: [review("reviewer-a", "CHANGES_REQUESTED"), review("reviewer-b", "APPROVED")], blocked: true },
  { name: "unknown author cannot be cleared by another", reviews: [review(null, "CHANGES_REQUESTED"), review("reviewer-a", "APPROVED")], blocked: true },
  { name: "typed bot request", reviews: [review("automation", "CHANGES_REQUESTED", true)], blocked: false },
  { name: "bot suffix request", reviews: [review("automation[bot]", "CHANGES_REQUESTED")], blocked: false },
  { name: "aggregate request without proof", reviews: [], blocked: true, decision: "CHANGES_REQUESTED" },
  { name: "aggregate request proven to be a bot", reviews: [review("automation[bot]", "CHANGES_REQUESTED")], blocked: false, decision: "CHANGES_REQUESTED" },
])("pre-merge review rule: $name", async ({ reviews, blocked, decision }) => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "healthy");
  await f.batch.build(`12@${head}`); await f.batch.gate();
  f.views.get(12)!.reviewDecision = decision;
  let reads = 0;
  const gh = async (args: string[]) => {
    if (args[0] === "api" && args[1]!.includes("/12/reviews?")) {
      reads++; expect(args).toContain("--paginate");
      expect(args.at(-1)).toBe('.[] | {reviewer: .user.login, isBot: (.user.type == "Bot"), state, commit_id} | @json');
      return reviews.join("\n");
    }
    return f.batch.gh(args);
  };
  const state = await restartBatch(f, gh).land();
  expect(reads).toBe(1);
  expect(state.rows[0]!.status).toBe(blocked ? "culprit" : "merged");
  expect(f.calls.filter(isBatchMerge)).toHaveLength(blocked ? 0 : 1);
});

test.each([false, true])("the batch PR itself observes the human rule, bot=%s", async bot => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "healthy");
  await f.batch.build(`12@${head}`); await f.batch.gate();
  const gh = async (args: string[]) => {
    if (args[0] === "api" && args[1]!.includes("/99/reviews?")) return review(bot ? "automation[bot]" : "reviewer-a", "CHANGES_REQUESTED");
    return f.batch.gh(args);
  };
  if (bot) expect((await restartBatch(f, gh).land()).landed).toBeTrue();
  else {
    await expect(restartBatch(f, gh).land()).rejects.toThrow("Batch review: human change request outstanding");
    expect(f.calls.some(isBatchMerge)).toBeFalse();
  }
});

test.each([12, 99])("unreadable or malformed reviews for PR %s fail closed", async number => {
  for (const raw of [undefined, "{", "null", '{}', review("reviewer-a", "unknown")]) {
    const f = landingFixture();
    const head = f.addPr(12, "a.txt", "healthy");
    await f.batch.build(`12@${head}`); await f.batch.gate();
    const gh = async (args: string[]) => {
      if (args[0] === "api" && args[1]!.includes(`/${number}/reviews?`)) {
        if (raw === undefined) throw new Error("review read unavailable");
        return raw;
      }
      return f.batch.gh(args);
    };
    await expect(restartBatch(f, gh).land()).rejects.toThrow();
    expect(f.calls.some(isBatchMerge)).toBeFalse();
    expect(f.batch.read().mergeIntent).toBeUndefined();
  }
}, 30_000);

test.each([0, 3])("a later review-read failure preserves membership and its cap across a process restart (%s spent)", async spent => {
  const f = landingFixture();
  const vetoed = f.addPr(12, "vetoed.txt", "human vetoed patch"), healthy = f.addPr(13, "healthy.txt", "healthy");
  await f.batch.build(`12@${vetoed},13@${healthy}`); await f.batch.gate();
  const state = f.batch.read(); state.refreshes = spent; f.batch.save(state);
  let unreadable = true;
  const gh = async (args: string[]) => {
    if (args[0] === "api" && args[1]?.includes("/12/reviews?")) return review("reviewer-a", "CHANGES_REQUESTED");
    if (unreadable && args[0] === "api" && args[1]?.includes("/13/reviews?")) throw new Error("review read unavailable");
    return f.batch.gh(args);
  };
  await expect(restartBatch(f, gh).land()).rejects.toThrow("review read unavailable");
  const interrupted = f.batch.read();
  expect(interrupted.rows.map(row => row.status)).toEqual(["clean", "clean"]);
  expect(interrupted.refreshes).toBe(spent);
  expect(interrupted.gated).toEqual(state.gated);
  expect(f.calls.some(isBatchMerge)).toBeFalse();
  // A new process runs the real gate state machine with isolated fixture
  // command results and the same forge heads. Its receipt must include both
  // patches still present in the tip; no partial removal may be certified.
  const source = `import { MergeBatch } from ${JSON.stringify(join(import.meta.dir, "merge-batch.ts"))};
    const views = new Map(${JSON.stringify([...f.views])});
    await new MergeBatch(${JSON.stringify(f.repo)}, ${JSON.stringify(f.batch.stateFile)},
      async () => ({code: 0, output: ""}), async args => {
        if (args[0] === "api" && args[1] === "graphql") {
          const number = Number(args.find(arg => arg.startsWith("number=")).slice(7));
          return views.get(number).closingIssuesReferences.map(issue => issue.number).join("\\n");
        }
        return JSON.stringify(views.get(Number(args[2])));
      }).gate();`;
  const result = await commandRunner(f.repo, [process.execPath, "-e", source], {
    ...isolatedEnvironment(join(f.root, "restart-gate"), process.env), TMPDIR: f.root,
    LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:9",
  });
  expect(result.code).toBe(0);
  expect(f.batch.read().gated!.members!.map(member => member.number)).toEqual([12, 13]);
  unreadable = false;
  if (spent === 0) {
    const landed = await restartBatch(f, gh).land();
    expect(landed.refreshes).toBe(1);
    expect(landed.rows.map(row => row.status)).toEqual(["culprit", "merged"]);
    expect(existsSync(join(f.repo, "vetoed.txt"))).toBeFalse();
    expect(existsSync(join(f.repo, "healthy.txt"))).toBeTrue();
  } else {
    await expect(restartBatch(f, gh).land()).rejects.toThrow("Membership revalidation required more than three times");
    expect(f.batch.read().revalidationExhausted).toBeTrue();
    expect(f.batch.read().gated).toBeNull();
    const retry = await commandRunner(f.repo, [process.execPath, join(import.meta.dir, "merge-batch.ts"), "gate", "--local"], {
      ...isolatedEnvironment(join(f.root, "exhausted-gate"), process.env), TMPDIR: f.root,
      LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:9",
    });
    expect(retry.code).toBe(1); expect(retry.output).toContain("Membership revalidation required more than three times");
    expect(f.calls.some(isBatchMerge)).toBeFalse();
  }
}, 30_000);

test("a restarted gate refuses partial persisted membership while its removed patch remains in the tip", async () => {
  const f = landingFixture();
  const vetoed = f.addPr(12, "vetoed.txt", "human vetoed patch"), healthy = f.addPr(13, "healthy.txt", "healthy");
  await f.batch.build(`12@${vetoed},13@${healthy}`); await f.batch.gate();
  const state = f.batch.read();
  state.rows[0]!.status = "culprit";
  state.rows[0]!.detail = "review: human change request outstanding";
  state.gated = null; state.refreshes = 1; f.batch.save(state);
  const result = await commandRunner(f.repo, [process.execPath, join(import.meta.dir, "merge-batch.ts"), "gate", "--local"], {
    ...isolatedEnvironment(join(f.root, "partial-gate"), process.env), TMPDIR: f.root,
    LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:9",
  });
  expect(result.code).toBe(1); expect(result.output).toContain("tip does not match its clean membership");
  expect(f.batch.read().gated).toBeNull();
  await expect(restartBatch(f).land()).rejects.toThrow("Batch tip does not match its clean membership");
  expect(f.calls.some(isBatchMerge)).toBeFalse();
});

test("authority changing while reviews await prevents the exact-tip merge", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "healthy");
  await f.batch.build(`12@${head}`); await f.batch.gate();
  const gh = async (args: string[]) => {
    const result = await f.batch.gh(args);
    if (args[0] === "api" && args[1]!.includes("/99/reviews?")) f.forge.credential = "personal";
    return result;
  };
  await expect(restartBatch(f, gh).land()).rejects.toThrow("verified machine principal");
  expect(f.calls.some(isBatchMerge)).toBeFalse();
});

test.each(["publication", "merge"])("the final %s guard refuses worktree changes after an awaited check", async boundary => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "healthy");
  await f.batch.build(`12@${head}`); await f.batch.gate();
  const tamper = () => writeFileSync(join(f.batch.read().work, "unreviewed.txt"), "unreviewed change");
  const run: CommandRunner = async (cwd, args, env) => {
    const result = await f.batch.run(cwd, args, env);
    if (boundary === "publication" && args.includes("--paths")) tamper();
    return result;
  };
  const gh = async (args: string[]) => {
    const result = await f.batch.gh(args);
    if (boundary === "merge" && args[1]?.includes("/99/reviews?")) tamper();
    return result;
  };
  await expect(restartBatch(f, gh, run).land()).rejects.toThrow("Batch worktree changed outside this run");
  expect(f.calls.some(isBatchMerge)).toBeFalse();
  if (boundary === "publication") expect(f.batch.read().published).toBeNull();
});

test.each([false, undefined])("missing strict protection refuses every publication effect: %j", async strict => {
  const f = landingFixture();
  const head = f.addPr(12, "a.txt", "healthy");
  await f.batch.build(`12@${head}`); await f.batch.gate();
  const gh = async (args: string[]) => args[0] === "api" && args[1]!.endsWith("/protection")
    ? JSON.stringify({ required_status_checks: { contexts: ["privacy"], strict } }) : f.batch.gh(args);
  await expect(restartBatch(f, gh).land()).rejects.toThrow("strict required checks");
  expect(f.batch.read().published).toBeNull();
  expect(f.calls.some(args => args[1] === "create" || isBatchMerge(args))).toBeFalse();
});

test("membership revalidation cap remains durable and does not certify an exhausted candidate", async () => {
  const f = landingFixture();
  const a = f.addPr(12, "a.txt", "healthy"), b = f.addPr(13, "b.txt", "moving");
  await f.batch.build(`12@${a},13@${b}`); await f.batch.gate();
  const state = f.batch.read(); state.refreshes = 3; f.batch.save(state);
  f.views.get(13)!.isDraft = true;
  await expect(restartBatch(f).land()).rejects.toThrow("Membership revalidation required more than three times");
  expect(f.batch.read().gated).toBeNull();
  expect(f.batch.read().refreshes).toBe(3);
  expect(f.batch.read().revalidationExhausted).toBeTrue();
  await expect(restartBatch(f).land()).rejects.toThrow("Membership revalidation required more than three times");
  const result = await commandRunner(f.repo, [process.execPath, join(import.meta.dir, "merge-batch.ts"), "gate", "--local"], {
    ...isolatedEnvironment(join(f.root, "restart-gate"), process.env), TMPDIR: f.root,
    LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:9",
  });
  expect(result.code).toBe(1);
  expect(result.output).toContain("Membership revalidation required more than three times");
  expect(f.batch.read().gated).toBeNull();
  expect(f.calls.some(args => args[1] === "create" || isBatchMerge(args))).toBeFalse();
});

test.each(["patch", "order", "head"])("landing refuses changed immutable membership %s", async change => {
  const f = landingFixture();
  const a = f.addPr(12, "a.txt", "healthy"), b = f.addPr(13, "b.txt", "other");
  await f.batch.build(`12@${a},13@${b}`); await f.batch.gate();
  const state = f.batch.read();
  if (change === "patch") state.rows[0]!.patch = "bad";
  else if (change === "head") state.rows[0]!.head = b;
  else state.rows.reverse();
  state.gated = null;
  f.batch.save(state);
  await expect(restartBatch(f).land()).rejects.toThrow(change === "order" ? "tip does not match its clean membership" : "does not match its reviewed head");
  expect(f.calls.some(isBatchMerge)).toBeFalse();
});

test("admission holds every original and the batch until an exact result arrives", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "one.txt", "ready");
  await f.batch.build(`12@${head}`);
  const events: string[] = [];
  let active = true;
  const batch = new MergeBatch(f.repo, f.batch.stateFile, f.batch.run, f.batch.gh, async () => {}, undefined, {
    async reserve(_, targets) {
      expect(targets.map(target => target.number)).toEqual([99, 12]);
      expect(targets[1]).toMatchObject({ headRepository: "example/fixture", branch: "refs/heads/topic-12" });
      events.push("reserve");
      if (active) throw new Error("active delivery");
    },
    async intent() { events.push("intent"); return { expiresAt: Date.now() + 15 * 60_000 }; },
    async release() { events.push("release"); },
  });
  await expect(batch.land()).rejects.toThrow("active delivery");
  expect(f.calls.filter(isBatchMerge)).toHaveLength(0);
  expect(events).toEqual(["reserve"]);
  await expect(batch.land()).rejects.toThrow("unresolved");
  active = false;
  const state = batch.read();
  state.landingReservation!.admitUntil = 0;
  writeFileSync(batch.stateFile, JSON.stringify(state));
  await batch.land();
  expect(f.calls.filter(isBatchMerge)).toHaveLength(1);
  expect(events).toEqual(["reserve", "release", "reserve", "intent", "release"]);
}, 30000);

test("a merger whose lease is too short to send the merge releases and merges nothing", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "one.txt", "ready");
  await f.batch.build(`12@${head}`);
  const events: string[] = [];
  const batch = new MergeBatch(f.repo, f.batch.stateFile, f.batch.run, f.batch.gh, async () => {}, undefined, {
    async reserve(_, __, number) { events.push(`reserve ${number}`); },
    async intent() { events.push("intent"); return { expiresAt: Date.now() + 60_000 }; },
    async release() { events.push("release"); },
  });
  await expect(batch.land()).rejects.toThrow("lease is too short");
  expect(f.calls.filter(isBatchMerge)).toHaveLength(0);
  expect(events).toEqual(["reserve 99", "intent", "release"]);
  expect(batch.read().mergeIntent).toBeUndefined();
  expect(batch.read().landingReservation).toBeUndefined();
}, 30000);

const fixtureUuid = (ordinal: number) => `00000000-0000-4000-8000-${String(ordinal).padStart(12, "0")}`;

test.each(["numbered", "branch-only"] as const)("a sandboxed merger respects a %s owner in the Viewer and lands after completion", async kind => {
  const f = landingFixture();
  const previousState = process.env.LLV_STATE_DIR;
  closeAgentRegistryForTests();
  process.env.LLV_STATE_DIR = join(f.root, "viewer-state");
  try { await landWithSandboxedMerger(f, kind); }
  finally {
    closeAgentRegistryForTests();
    if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
  }
}, 30000);

async function landWithSandboxedMerger(f: ReturnType<typeof landingFixture>, kind: "numbered" | "branch-only") {
  const capability = (kind === "numbered" ? "C" : "D").repeat(43);
  const repository = "example/fixture";
  const headRepository = kind === "branch-only" ? "fork/fixture" : repository;
  const remote = "https://github.com/example/fixture.git";
  const project = projectIdentityFromRemote(remote, f.repo)!.project;
  const registry = agentRegistry();
  const launch = registry.beginSpawnRequest({
    engine: "codex", cwd: f.repo, role: "merger", explicitProject: project,
    spawnCapabilityDigest: createHash("sha256").update(capability).digest("hex"),
    launchProfile: { title: "Batch merger", cwd: f.repo },
  });
  if (launch.kind !== "created") throw new Error("Expected a new merger launch");
  expect(registry.settleSpawn(launch.receipt.launchId, {
    key: { engine: "codex", sessionId: fixtureUuid(kind === "numbered" ? 12 : 13) },
    artifactPath: join(f.root, "merger.jsonl"), cwd: f.repo, accountId: null, status: "live", host: null,
    claimEpoch: 0, claimOwner: null, pendingAction: null,
  }).kind).toBe("settled");
  const target = { repository: project, remote: `https://github.com/${headRepository.toUpperCase()}.git`, branch: "refs/heads/topic-12",
    ...(kind === "numbered" ? { pr: 12, branch: "refs/heads/alternate" } : {}) };
  const ownerId = `fixture-owner-${kind}`;
  const draft = (id: string) => buildPipeline({ id, task: "Refresh fixture", project, repoDir: f.repo, stages: [{
    id: "build", kind: "run", prompt: "build", next: null,
    effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null },
  }],
    srcPath: null, srcConversationId: null, now: FIXED_CARRY_TIME, state: "draft" });
  await createPipelineWithDelivery(draft(ownerId), target);
  const previousKey = process.env.LLV_TOKEN;
  process.env.LLV_TOKEN = "fixture".repeat(4);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => {
    const next = new NextRequest(request);
    const perimeter = proxy(next);
    return perimeter.headers.get("x-middleware-next") === "1" ? batchLanding(next) : perimeter;
  } });
  try {
    const env = withAgentConfigSandbox({ ...isolatedEnvironment(join(f.root, "child"), process.env),
      LLV_VIEWER_CONTROL_URL: server.url.origin, LLV_SPAWN_CAPABILITY: capability },
      { ...process.env, TMPDIR: f.root }, join(f.root, "agent"));
    expect(env.LLV_STATE_DIR).not.toBe(process.env.LLV_STATE_DIR);
    const allow = ["PATH", "HOME", "LLV_STATE_DIR", "NODE_ENV"];
    const gateRoot = bindGateCheckRoot(f.root)!;
    const shell = agentCodexPublicationPolicy(kind === "numbered" ? { include_only: allow }
      : { filters: Object.fromEntries(allow.map(key => [key, "include"])) }, env, gateRoot);
    const included = new Set<string>(kind === "numbered" ? shell.include_only as string[]
      : [...allow, ...Object.keys(shell.filters as Record<string, string>)]);
    expect(shell.set).not.toHaveProperty("LLV_SPAWN_CAPABILITY");
    expect(shell.set).toMatchObject({
      [GATE_CHECK_LAUNCH_ROOT_ENV]: gateRoot.root,
      [GATE_CHECK_ROOT_ENV]: gateRoot.physicalRoot,
      [GATE_CHECK_ROOT_IDENTITY_ENV]: gateRoot.rootDirectoryIdentity,
    });
    expect([...included]).toEqual(expect.arrayContaining([
      GATE_CHECK_LAUNCH_ROOT_ENV, GATE_CHECK_ROOT_ENV, GATE_CHECK_ROOT_IDENTITY_ENV,
    ]));
    const childEnv = Object.fromEntries(Object.entries(env).filter(([key]) => included.has(key)));
    const admission = merger.viewerLandingAdmission(childEnv);
    const head = f.addPr(12, "held.txt", "member patch");
    if (kind === "branch-only") Object.assign(f.views.get(12)!, { headRepository: { nameWithOwner: headRepository } });
    const spawnProbe = Bun.spawn([process.execPath, "-e", `
      const {viewerLandingAdmission} = await import("./scripts/merge-batch.ts");
      const {id, repository, targets} = JSON.parse(process.env.FIXTURE_RESERVATION);
      try { await viewerLandingAdmission().reserve({id, repository, admitUntil: Date.now() + 15000}, targets, 99); }
      catch (error) { console.log(error.message); process.exit(23); }
    `], { env: { ...childEnv, FIXTURE_RESERVATION: JSON.stringify({
      id: fixtureUuid(3), repository,
      targets: [{ number: 12, headRepository, branch: "refs/heads/topic-12" },
        { number: 99, headRepository: repository, branch: "refs/heads/merge-batch/fixture" }],
    }) }, stdout: "pipe", stderr: "pipe" });
    const [probe, output, errors] = await Promise.all([spawnProbe.exited, new Response(spawnProbe.stdout).text(), new Response(spawnProbe.stderr).text()]);
    expect(probe, errors).toBe(23);
    expect(output.trim()).toBe(`Batch held: PR #12 has active delivery owner lane ${ownerId}`);

    const dispatched = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const gh = async (args: string[]) => {
      if (isBatchMerge(args)) {
        dispatched.resolve();
        await finish.promise;
      }
      return f.batch.gh(args);
    };
    const batch = new merger.MergeBatch(f.repo, f.batch.stateFile, f.batch.run, gh, async () => {}, () => FIXED_CARRY_TIME, admission);
    await batch.build(`12@${head}`);
    await batch.gate();
    await expect(merger.viewerLandingAdmission({ ...childEnv, LLV_SPAWN_CAPABILITY: "" }).release({
      id: fixtureUuid(1), repository,
    })).rejects.toThrow("requires a merger launch capability");
    await expect(admission.release({
      id: fixtureUuid(1), repository: "example/another",
    })).rejects.toThrow("launched for this repository");
    await expect(batch.land()).rejects.toThrow(`Batch held: PR #12 has active delivery owner lane ${ownerId}`);
    expect(f.calls.filter(isBatchMerge)).toHaveLength(0);

    withDeliveryMutation(tx => {
      const current = tx.get(ownerId)!;
      current.state = "completed";
      current.closedAt = FIXED_CARRY_TIME;
      current.cursor = null;
      if (kind === "branch-only") current.delivery!.operation = { id: "member-publisher", sha: head, epoch: 1, state: "running" };
      tx.put(current);
    });
    if (kind === "branch-only") {
      await expect(batch.land()).rejects.toThrow(`Batch held: PR #12 has active delivery owner lane ${ownerId}`);
      expect(f.calls.filter(isBatchMerge)).toHaveLength(0);
      withDeliveryMutation(tx => {
        const current = tx.get(ownerId)!;
        delete current.delivery!.operation;
        tx.put(current);
      });
    }
    const landing = batch.land();
    try {
      await Promise.race([dispatched.promise, landing.then(() => { throw new Error("Batch merge did not dispatch"); })]);
      const deadline = performance.now() + 2000;
      await expect(createPipelineWithDelivery(draft(`during-${ownerId}`), target, false, { admissionDeadline: deadline }))
        .rejects.toThrow("PR merge is in flight in a batch merge (batch PR #99)");
      expect((await createPipelineWithDelivery(draft(`other-${ownerId}`), { ...target, pr: 13, branch: "refs/heads/peer" },
        false, { admissionDeadline: deadline })).delivery?.disposition).toBe("owner");
    } finally {
      finish.resolve();
      await landing;
    }
    expect((await landing).rows[0]!.status).toBe("merged");
    expect(f.calls.filter(isBatchMerge)).toHaveLength(1);
    expect((await createPipelineWithDelivery(draft(`after-${ownerId}`), target)).delivery?.disposition).toBe("owner");
  } finally {
    await server.stop(true);
    if (previousKey === undefined) delete process.env.LLV_TOKEN; else process.env.LLV_TOKEN = previousKey;
  }
}

test("an unknown batch merge retains its reservation and only reconciles on restart", async () => {
  const f = landingFixture();
  const held = new Set<string>();
  let sent: string[] | undefined;
  let dispatches = 0;
  const admission: merger.LandingAdmission = {
    reserve: async ({ id }) => { held.add(id); },
    intent: async () => ({ expiresAt: Date.now() + 15 * 60_000 }),
    release: async ({ id }) => { held.delete(id); },
  };
  const gh = async (args: string[]) => {
    if (isBatchMerge(args)) {
      sent = args;
      dispatches++;
      throw new Error("merge response lost before the first read");
    }
    return f.batch.gh(args);
  };
  const restart = () => new merger.MergeBatch(f.repo, f.batch.stateFile, f.batch.run, gh, async () => {}, () => FIXED_CARRY_TIME, admission);
  const head = f.addPr(12, "held.txt", "member patch");
  const initial = restart();
  await initial.build(`12@${head}`);
  await initial.gate();
  await expect(initial.land()).rejects.toThrow("Merge outcome unknown");
  const id = initial.read().landingReservation!.id;
  expect(held).toEqual(new Set([id]));
  await expect(restart().land()).rejects.toThrow("Recorded merge attempt is still open");
  expect(dispatches).toBe(1);
  expect(held.has(id)).toBe(true);

  await f.batch.gh(sent!); // The delayed forge side of the original request settles.
  expect((await restart().land()).rows[0]!.status).toBe("merged");
  expect(dispatches).toBe(1);
  expect(held.size).toBe(0);
});

test("selected publication requires the exact gate and recovers one ordered landing across restarts", async () => {
  const f = landingFixture("lost-response");
  f.addPr(13, "second.txt", "second");
  f.addPr(12, "first.txt", "first");
  f.evidence();
  await f.batch.select();
  await f.batch.build("--selected");
  await expect(restartBatch(f).land()).rejects.toThrow("gate --local");
  expect(f.calls.some(args => args[1] === "create")).toBeFalse();
  const green = await restartBatch(f).gate();
  const invalid = structuredClone(green);
  invalid.gated!.members!.reverse();
  f.batch.save(invalid);
  await expect(restartBatch(f).land()).rejects.toThrow("gate --local");
  f.batch.save(green);
  await restartBatch(f).gate();
  expect(f.commands.filter(args => args.includes("tsc"))).toHaveLength(1);
  const landed = await restartBatch(f).land();
  expect(landed.rows.map(row => [row.number, row.status])).toEqual([[12, "merged"], [13, "merged"]]);
  expect(f.commands.filter(args => args[0]?.endsWith("/delegatus-heavy"))).toHaveLength(2);
  expect(f.calls.filter(isBatchMerge)).toHaveLength(1);
  expect(f.calls.filter(args => args[1] === "close").map(args => args[2])).toEqual(["12", "13"]);
});

test("approval withdrawn after selection blocks publication even with a green local receipt", async () => {
  const f = landingFixture();
  const head = f.addPr(12, "first.txt", "first");
  f.evidence().pulls[12]!.owner = null;
  f.saveLanes();
  f.votes.set(12, JSON.stringify({ reviewer: "one", state: "APPROVED", isBot: false, commit_id: head }));
  await f.batch.select();
  await f.batch.build("--selected");
  await f.batch.gate();
  f.votes.clear();
  await expect(restartBatch(f).land()).rejects.toThrow("Eligibility changed");
  expect(f.calls.some(args => args[1] === "create")).toBeFalse();
});
