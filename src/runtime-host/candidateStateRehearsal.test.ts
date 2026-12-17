import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { copyCandidateState } from "../../scripts/candidate-state-rehearsal";
import { buildRegistryPerformanceDataset, scaledRegistryPerformanceShape } from "@/lib/agent/registryPerformanceDataset";
import { CANDIDATE_REHEARSAL_PREFIX, candidateRehearsalBudget, compareCandidateRehearsal, type CandidateRehearsalReport } from "./candidateStateRehearsal";
import { HostCommandViewerDeploymentAdapter } from "./deploymentAdapter";
import { clean, passingArtifact } from "./fixtures/candidateArtifactEvidence";

async function probe(root: string): Promise<{ code: number; report: CandidateRehearsalReport }> {
  const state = path.join(root, "copy");
  const home = path.join(root, "home");
  const env = {
    PATH: process.env.PATH,
    HOME: home, TMPDIR: root, XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_CACHE_HOME: path.join(home, "cache"), CODEX_HOME: path.join(home, "codex"),
    LLV_STATE_DIR: state, LLV_AGENT_REGISTRY_SQLITE: "sqlite",
    LLV_RUNTIME_HOST_SOCKET: path.join(root, "absent.sock"), NODE_ENV: "production",
  };
  const child = Bun.spawn([process.execPath, "run", path.join(import.meta.dir, "candidateStateRehearsal.ts")], {
    env, stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const line = stdout.split("\n").findLast(line => line.startsWith(CANDIDATE_REHEARSAL_PREFIX));
  if (!line) throw new Error(`isolated rehearsal produced no report (exit ${code}): ${stderr.slice(-1_000)}`);
  expect(fs.existsSync(env.LLV_RUNTIME_HOST_SOCKET)).toBeFalse();
  return { code, report: JSON.parse(line.slice(CANDIDATE_REHEARSAL_PREFIX.length)) };
}

test("the real entry reads the seeded registry and persisted board with an empty HOME", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rehearsal-test-"));
  try {
    const source = path.join(root, "source");
    fs.mkdirSync(source);
    buildRegistryPerformanceDataset(source, scaledRegistryPerformanceShape(0.02));
    fs.writeFileSync(path.join(source, "files-scan-snapshot.json"), JSON.stringify({
      version: 1, schemaVersion: 12, epoch: "recorded", generation: 1,
      snapshot: {
        complete: true, projectCatalog: [{ project: "demo", smt: 10, conversations: 1 }],
        files: [{ path: path.join(root, "fixture-session.jsonl"), root: "codex-sessions", name: "fixture-session.jsonl",
          project: "demo", title: "Traced example", engine: "codex", fmt: "codex", kind: "main", parent: null,
          mtime: 10, size: 20, activity: "idle", proc: null, pid: null, model: null, pendingQuestion: null, waitingInput: null }],
      },
    }));
    copyCandidateState(source, path.join(root, "copy"));
    const result = await probe(root);
    expect(result).toMatchObject({ code: 0, report: { storage: { ok: true }, board: { ok: true }, rows: { snapshot: 0 } } });
    expect(result.report.rows!.board).toBeGreaterThan(0);
    expect(result.report.rows!.registry).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(source, "state.sqlite"))).toBeFalse();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 45_000);

test("a failing schema refuses storage and an empty copy can answer zero rows", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rehearsal-empty-"));
  try {
    const copy = path.join(root, "copy");
    fs.mkdirSync(copy);
    fs.writeFileSync(path.join(copy, ".candidate-rehearsal"), "");
    const empty = await probe(root);
    expect(empty).toMatchObject({ code: 0, report: { storage: { ok: true }, board: { ok: true }, rows: { snapshot: 0, board: 0 } } });
    const filename = path.join(copy, "state.sqlite");
    const db = new Database(filename);
    const statement = "CREATE TABLE fixture_schema (id INTEGER)";
    db.exec(statement);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    const bytes = fs.readFileSync(filename);
    const offset = bytes.indexOf(statement);
    expect(offset).toBeGreaterThanOrEqual(0);
    const invalidSql = "CREATE TABLE fixture_schema (id INT,".padEnd(statement.length - 1) + ")";
    Buffer.from(invalidSql).copy(bytes, offset);
    fs.writeFileSync(filename, bytes);
    const invalid = await probe(root);
    expect(invalid).toMatchObject({
      code: 1, report: { storage: { ok: false, detail: expect.stringContaining("storage incompatible: state database") }, board: null },
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 45_000);

function observation(boardMs: number, load = clean): CandidateRehearsalReport {
  return {
    storage: { ok: true }, board: { ok: true }, rows: { registry: 5, snapshot: 1, board: 1 },
    timings: { registryOpenMs: 400, stateOpenMs: 400, snapshotMs: 1_200, coldBoardMs: boardMs, warmBoardMs: 500, loopMaxMs: 60 },
    load,
  };
}

test("missing steal keeps local timing inconclusive and survives the deployment evidence reader", async () => {
  const candidate = observation(6_200, { ...clean, stealPercent: null });
  const result = await compareCandidateRehearsal(false, async () => ({
    base: null, candidate: { report: candidate },
  }), () => false, () => 0);
  const detail = "local rehearsal inconclusive: missing load sensors (stealPercent)";
  const stored = { candidate, base: null, spoiled: false, signals: [], missingSensors: ["stealPercent"] };
  expect(result).toMatchObject({
    storage: { ok: true }, board: { ok: true }, timing: { ok: false, detail }, retryable: true, attempts: [stored],
  });
  const { artifact, producer, scenario } = passingArtifact();
  const endpoint = "http://127.0.0.1:19312";
  const adapter = new HostCommandViewerDeploymentAdapter(async () => JSON.parse(JSON.stringify({
    checkedAt: "2026-01-01T00:00:00.000Z", endpoint, processReady: true, rootStatus: 200,
    authenticatedStatus: null, unauthorizedStatus: null, assets: [], ok: false, detail,
    artifactPerformance: {
      expected: true, revision: artifact.revision, tree: artifact.tree, candidateImage: artifact.image.id,
      measuredImage: artifact.image.id, scenarioVersion: scenario.version, producerRunId: producer.runId,
    },
    localChecks: {
      readiness: { ok: true }, rollback: { ok: true }, storage: result.storage, board: result.board, timing: result.timing,
      rehearsal: { attempts: result.attempts, copyCpuSeconds: 1 },
    },
  })));
  expect(await adapter.verifyCandidate({
    revision: artifact.revision, artifactEvidence: true, image: "viewer:test", container: "viewer-test", endpoint,
  })).toMatchObject({
    ok: false, detail, localChecks: { timing: { ok: false, detail }, rehearsal: { attempts: [stored] } },
  });
});

test("a missing serving rehearsal keeps its reason separate from measured load", async () => {
  const baseFailure = "the serving rehearsal did not report";
  const result = await compareCandidateRehearsal(true, async () => ({
    base: { failed: { ok: false, detail: baseFailure }, retryable: true },
    candidate: { report: observation(6_200) },
  }), () => false, () => 0);
  expect(result).toMatchObject({
    timing: { ok: false, detail: `local rehearsal inconclusive: ${baseFailure}` },
    retryable: true, attempts: [{ spoiled: false, signals: [], baseFailure }],
  });
});

test("the local rehearsal confirms a slowdown with three clean alternating pairs", async () => {
  for (const last of [12_000, 11_999]) {
    const orders: string[] = [];
    const values = [13_000, 11_800, last];
    const result = await compareCandidateRehearsal(true, async order => {
      orders.push(order.join(","));
      return { base: { report: observation(6_000) }, candidate: { report: observation(values.shift()!) } };
    }, () => true);
    expect(orders).toEqual(["base,candidate", "candidate,base", "base,candidate"]);
    expect(result.timing?.ok).toBe(last < 12_000);
    expect(result.retryable).toBeFalse();
    if (last < 12_000) expect(result.timing?.notes).toContainEqual(expect.objectContaining({ metric: "cold board read" }));
  }
});

test("a measured first pair can reserve a full confirmation beyond the ordinary window", async () => {
  let clock = 0;
  const now = () => clock;
  const budget = candidateRehearsalBudget(true, 520_000, now);
  const deadlines: number[] = [];
  const result = await compareCandidateRehearsal(true, async () => {
    deadlines.push(budget.deadline());
    clock += 235_000;
    expect(now()).toBeLessThan(budget.deadline());
    return { base: { report: observation(6_000) }, candidate: { report: observation(13_000) } };
  }, budget.repeatFits, now);
  expect(deadlines).toEqual([420_000, 475_000]);
  expect(result).toMatchObject({
    storage: { ok: true }, board: { ok: true }, retryable: true,
    timing: { ok: false, detail: expect.stringContaining("remaining budget") },
    attempts: [
      { spoiled: false, signals: [], base: { timings: { coldBoardMs: 6_000 } }, candidate: { timings: { coldBoardMs: 13_000 } } },
      { spoiled: false, signals: [], base: { timings: { coldBoardMs: 6_000 } }, candidate: { timings: { coldBoardMs: 13_000 } } },
    ],
  });
});

test("a clean first pair can use the full prior window before its duration is known", async () => {
  let clock = 0;
  const now = () => clock;
  const budget = candidateRehearsalBudget(true, 300_000, now);
  const firstDeadline = budget.deadline();
  const result = await compareCandidateRehearsal(true, async () => {
    expect(now()).toBeLessThan(firstDeadline);
    clock += 160_000;
    expect(now()).toBeLessThanOrEqual(firstDeadline);
    return { base: { report: observation(6_000) }, candidate: { report: observation(6_100) } };
  }, budget.repeatFits, now);
  expect(result).toMatchObject({ retryable: false, timing: { ok: true } });
  expect(result.attempts).toHaveLength(1);
});

test("confirmation is budgeted from a completed clean pair", async () => {
  let clock = 0;
  const now = () => clock;
  const budget = candidateRehearsalBudget(true, 300_000, now);
  const durations: number[] = [];
  const result = await compareCandidateRehearsal(true, async () => {
    const started = now();
    clock += 80_000;
    durations.push(clock - started);
    return { base: { report: observation(6_000) }, candidate: { report: observation(13_000) } };
  }, budget.repeatFits, now);
  expect(durations).toEqual([80_000, 80_000, 80_000]);
  expect(result).toMatchObject({ retryable: false, attempts: [{ spoiled: false }, { spoiled: false }, { spoiled: false }] });
  expect(result.timing?.detail).toContain("small-machine degradation");
});

test("a confirmation timeout keeps the clean pair and makes the rehearsal retryable", async () => {
  let clock = 0;
  const now = () => clock;
  const budget = candidateRehearsalBudget(true, 300_000, now);
  const base = observation(6_000);
  const candidate = observation(13_000);
  const result = await compareCandidateRehearsal(true, async order => {
    if (order[0] === "base") {
      clock = 120_000;
      return { base: { report: base }, candidate: { report: candidate } };
    }
    clock = budget.deadline();
    return { base: null, candidate: { failed: { ok: false, detail: "local rehearsal reached its deadline" }, retryable: true } };
  }, budget.repeatFits, now);
  expect(result).toEqual({
    storage: candidate.storage, board: candidate.board, retryable: true,
    timing: { ok: false, detail: "local rehearsal reached its deadline" },
    attempts: [{ base, candidate, spoiled: false, signals: [] }],
  });
});

test("outside load requires a clean repeat and never overrides storage failure", async () => {
  let attempts = 0;
  const noisy = observation(13_000, { ...clean, stealPercent: 14 });
  const result = await compareCandidateRehearsal(true, async () => ({
    base: { report: observation(6_000) }, candidate: { report: ++attempts === 1 ? noisy : observation(6_200) },
  }), () => true);
  expect(attempts).toBe(2);
  expect(result).toMatchObject({
    timing: { ok: true }, retryable: false,
    attempts: [{ spoiled: true, signals: ["CPU steal averaged 14.0%"] }, { spoiled: false, signals: [] }],
  });
  const bad = await compareCandidateRehearsal(false, async () => ({
    base: null, candidate: { report: { ...noisy, storage: { ok: false, detail: "incompatible" }, board: null } },
  }), () => { throw new Error("storage refusal must not repeat"); });
  expect(bad).toMatchObject({ storage: { ok: false, detail: "incompatible" }, retryable: false });
});
