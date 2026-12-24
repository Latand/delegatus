import { NextRequest } from "next/server";
import { DELETE as cancelDeploymentRoute } from "@/app/api/runtime/deployments/[deploymentId]/route";

import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";

import { CandidateBuildRefusal, type ViewerDeploymentStatus, type ViewerReleaseIdentity } from "@/lib/runtime/contracts";
import { runtimeHostClient, UnixRuntimeHostClient } from "@/lib/runtime/client";
import { initialAuto, readAuto, writeAuto } from "@/lib/selfUpdate/auto";
import { initialCheck } from "@/lib/selfUpdate/checkState";
import { productionDeps } from "@/lib/selfUpdate/instance";
import { managedIdempotencyKey, readManagedRecord } from "@/lib/selfUpdate/managed";
import { SelfUpdateService, type ServiceDeps } from "@/lib/selfUpdate/service";
import { idleCheck, type Revision } from "@/lib/selfUpdate/types";

import { CANDIDATE_PERFORMANCE_BOUNDS } from "./candidatePerformance";
import { ViewerDeploymentCoordinator } from "./deployment";
import { FakeDeploymentAdapter, healthy, release } from "./fixtures/fakeDeploymentAdapter";
import { HostCommandViewerDeploymentAdapter } from "./deploymentAdapter";
import { viewerCandidateDockerArgs, viewerComposeServiceFromConfig } from "./candidateContainer";
import { RuntimeHost } from "./host";
import { testEndpoint } from "./fixtures/testEndpoint";
import { RuntimeJournal } from "./journal";
import { serveRuntimeHost } from "./socket";
import { currentRuntimeHostGeneration, writeRuntimeHostRelease } from "./hostRelease";

const sandboxes: string[] = [];
afterEach(() => {
  for (const dir of sandboxes.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function journal(name: string): RuntimeJournal {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `llv-deploy-${name}-`));
  sandboxes.push(dir);
  return new RuntimeJournal(path.join(dir, "runtime.sqlite"), { now: () => 1_000 });
}

test("recovery retires a legacy artifact wait while preserving its reason", async () => {
  const reason = "Artifact evidence remained pending in the retired explicit revision flow";
  let row = {
    deploymentId: "legacy-artifact-wait", idempotencyKey: "legacy-wait-key", requestedRevision: "a".repeat(40), revision: "a".repeat(40),
    phase: "waiting-for-artifact", terminal: false, candidate: null, previous: null,
    mcpRuntime: { candidate: null, previous: null, publications: [], health: [] }, health: [], error: reason,
    owner: { pid: 10, startIdentity: "old" }, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", revisionNumber: 1,
  } as unknown as ViewerDeploymentStatus;
  const fakeJournal = {
    activeViewerDeployment: () => row,
    updateViewerDeployment: (_id: string, update: Partial<ViewerDeploymentStatus>) => {
      row = { ...row, ...update, revisionNumber: row.revisionNumber + 1 } as ViewerDeploymentStatus;
      return row;
    },
  } as unknown as RuntimeJournal;
  const adapter = new FakeDeploymentAdapter();
  const coordinator = new ViewerDeploymentCoordinator(fakeJournal, adapter, { pid: 11, startIdentity: "new" });
  const recovered = await coordinator.recover();
  expect(recovered).toMatchObject({ phase: "failed", terminal: true, error: reason });
  expect(adapter.calls.some(call => call.startsWith("build:"))).toBe(false);
});

test("reconciliation fences a deployment while resolution is held, across host restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-deploy-fenced-"));
  sandboxes.push(dir);
  const filename = path.join(dir, "runtime.sqlite");
  const store = new RuntimeJournal(filename);
  const adapter = new FakeDeploymentAdapter();
  const held = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const resolve = adapter.resolveRevision.bind(adapter);
  adapter.resolveRevision = async revision => { entered.resolve(); await held.promise; return resolve(revision); };
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });
  const request = { revision: "a".repeat(40), idempotencyKey: "fenced-deploy" };
  const original = coordinator.requestViewerDeployment(request).then(value => ({ value, error: null }), error => ({ value: null, error: error as Error }));
  try {
    await entered.promise;
    await expect(coordinator.requestViewerDeployment({ ...request, reconcileOnly: true })).rejects.toThrow("permanently closed");
    held.resolve();
    expect((await original).error?.message).toContain("permanently closed");
    expect(store.viewerDeploymentByIdempotencyKey(request.idempotencyKey)).toBeNull();
    expect(adapter.calls.some(call => call.startsWith("build:"))).toBe(false);
    const child = Bun.spawn([process.execPath, "-e", `
      import { RuntimeJournal } from "./src/runtime-host/journal";
      import { ViewerDeploymentCoordinator } from "./src/runtime-host/deployment";
      import { FakeDeploymentAdapter } from "./src/runtime-host/fixtures/fakeDeploymentAdapter";
      const store = new RuntimeJournal(process.argv[1]);
      const adapter = new FakeDeploymentAdapter();
      const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 11, startIdentity: "11:1" });
      const request = JSON.parse(process.argv[2]);
      const answers = [];
      try {
        for (const reconcileOnly of [false, true]) {
          try { await coordinator.requestViewerDeployment({ ...request, reconcileOnly }); answers.push("unexpected admission"); }
          catch (error) { answers.push(error.code); }
        }
        try { await coordinator.requestViewerDeployment({ ...request, revision: "b".repeat(40), reconcileOnly: true }); }
        catch (error) { answers.push(error.code); }
        console.log(JSON.stringify({ answers, calls: adapter.calls }));
      } finally { store.close(); }
    `, filename, JSON.stringify(request)], { cwd: process.cwd(), env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({ answers: ["deploy_not_admitted", "deploy_not_admitted", "idempotency-conflict"], calls: [] });
    adapter.resolveRevision = resolve;
    const fresh = await coordinator.requestViewerDeployment({ revision: request.revision, idempotencyKey: "fresh-deploy" });
    expect(fresh.state).toBe("accepted");
    await coordinator.waitForDeployment(fresh.deploymentId);
    expect(await coordinator.requestViewerDeployment({ revision: request.revision, idempotencyKey: "fresh-deploy", reconcileOnly: true })).toMatchObject({ state: "accepted", deploymentId: fresh.deploymentId, replayed: true });
    await expect(store.joinActiveViewerDeployment({ idempotencyKey: request.idempotencyKey, requestedRevision: request.revision, expectedDeploymentId: fresh.deploymentId })).rejects.toThrow("permanently closed");
    expect(await store.joinActiveViewerDeployment({ idempotencyKey: "fresh-joined-key", requestedRevision: request.revision, expectedDeploymentId: fresh.deploymentId })).toMatchObject({ state: "accepted", deploymentId: fresh.deploymentId });
    expect(adapter.calls.filter(call => call.startsWith("build:"))).toHaveLength(1);
  } finally {
    held.resolve();
    const outcome = await original;
    if (outcome.value?.state === "accepted") await coordinator.waitForDeployment(outcome.value.deploymentId);
    store.close();
  }
}, 30_000);

function journalFile(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `llv-deploy-${name}-`));
  sandboxes.push(dir);
  return path.join(dir, "runtime.sqlite");
}

async function recoverHostHandoffAsSuccessor(
  store: RuntimeJournal,
  adapter: FakeDeploymentAdapter,
  deploymentId: string,
  candidate: ViewerReleaseIdentity,
  owner: { pid: number; startIdentity: string },
) {
  const successor = new ViewerDeploymentCoordinator(store, adapter, owner, {
    ownerAlive: () => false,
    hostGeneration: () => ({ image: candidate.image, revision: candidate.revision }),
  });
  await successor.recover();
  return successor.waitForDeployment(deploymentId);
}

/* These cover admission, idempotency, ownership and health. Deploy authority
   lives with the designated agent at the MCP deploy binding (#795); admission
   takes any well-formed request from the local surfaces that reach it. */

test("deployment admission is serialized and idempotent", async () => {
  const store = journal("admission");
  const adapter = new FakeDeploymentAdapter();
  let releaseBuild!: () => void;
  adapter.buildGate = new Promise<void>((resolve) => { releaseBuild = resolve; });
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });

  const first = await coordinator.requestViewerDeployment({ idempotencyKey: "deploy-one" });
  const replay = await coordinator.requestViewerDeployment({ idempotencyKey: "deploy-one" });
  const busy = await coordinator.requestViewerDeployment({ idempotencyKey: "deploy-two" });

  expect(first).toMatchObject({ state: "accepted", replayed: false, revision: "a".repeat(40) });
  if (first.state !== "accepted") throw new Error("deployment was not accepted");
  expect(replay).toEqual({ ...first, replayed: true });
  expect(busy).toEqual({ state: "busy", deploymentId: first.deploymentId, revision: "a".repeat(40) });
  expect(adapter.calls.filter((call) => call.startsWith("resolve:"))).toEqual(["resolve:origin/main"]);
  expect(adapter.calls.filter((call) => call.startsWith("build:"))).toHaveLength(1);

  releaseBuild();
  await coordinator.waitForDeployment(first.deploymentId);
  expect(adapter.calls.some((call) => call.startsWith("retain-only:"))).toBe(true);
  store.close();
});

test("a matching busy SHA durably binds its join key through settlement and journal reopen", async () => {
  const file = journalFile("busy-join-key");
  const store = new RuntimeJournal(file, { now: () => 1_000 });
  const adapter = new FakeDeploymentAdapter();
  let releaseBuild!: () => void;
  adapter.buildGate = new Promise<void>((resolve) => { releaseBuild = resolve; });
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });
  const revision = "a".repeat(40);
  let closed = false;
  try {
    const first = await coordinator.requestViewerDeployment({ revision, idempotencyKey: "seat-a-key" });
    if (first.state !== "accepted") throw new Error("first deployment was not accepted");
    const joined = await coordinator.requestViewerDeployment({ revision, idempotencyKey: "seat-b-join" });
    expect(joined).toEqual({ state: "accepted", deploymentId: first.deploymentId, revision, replayed: false });
    expect(await coordinator.requestViewerDeployment({ revision: "b".repeat(40), idempotencyKey: "different-sha-key" }))
      .toEqual({ state: "busy", deploymentId: first.deploymentId, revision });
    expect(store.viewerDeploymentByIdempotencyKey("seat-b-join")).toMatchObject({
      deploymentId: first.deploymentId,
      idempotencyKey: "seat-b-join",
      requestedRevision: revision,
    });
    releaseBuild();
    await coordinator.waitForDeployment(first.deploymentId);
    store.close();
    closed = true;

    const reopened = new RuntimeJournal(file, { now: () => 2_000 });
    const replayCoordinator = new ViewerDeploymentCoordinator(reopened, new FakeDeploymentAdapter(), { pid: 11, startIdentity: "11:1" });
    expect(await replayCoordinator.requestViewerDeployment({ revision, idempotencyKey: "seat-b-join" }))
      .toEqual({ state: "accepted", deploymentId: first.deploymentId, revision, replayed: true });
    expect(reopened.viewerDeploymentByIdempotencyKey("seat-b-join")?.terminal).toBe(true);
    reopened.close();
    expect(adapter.calls.filter(call => call.startsWith("build:"))).toHaveLength(1);
  } finally {
    releaseBuild();
    if (!closed) store.close();
  }
});

test("same-SHA join retries a contended journal lock without blocking the host loop", async () => {
  const file = journalFile("busy-join-lock");
  const store = new RuntimeJournal(file, { now: () => 1_500 });
  const adapter = new FakeDeploymentAdapter();
  const build = Promise.withResolvers<void>();
  adapter.buildGate = build.promise;
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 12, startIdentity: "12:1" });
  const peer = new Database(file);
  try {
    const first = await coordinator.requestViewerDeployment({ revision: "c".repeat(40), idempotencyKey: "lock-original" });
    if (first.state !== "accepted") throw new Error("initial deployment was not accepted");
    peer.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
    let loopReleaseRan = false;
    const joining = coordinator.requestViewerDeployment({ revision: "c".repeat(40), idempotencyKey: "lock-join" });
    const release = new Promise<void>((resolve, reject) => setImmediate(() => {
      try { peer.exec("ROLLBACK"); loopReleaseRan = true; resolve(); }
      catch (error) { reject(error); }
    }));
    await release;
    const joined = await joining;
    expect(loopReleaseRan).toBe(true);
    expect(joined).toMatchObject({ state: "accepted", deploymentId: first.deploymentId, replayed: false });
    expect(store.viewerDeploymentByIdempotencyKey("lock-join")?.deploymentId).toBe(first.deploymentId);
    expect(adapter.calls.filter(call => call.startsWith("build:"))).toHaveLength(1);
  } finally {
    try { peer.exec("ROLLBACK"); } catch { /* release callback already closed the transaction */ }
    peer.close();
    build.resolve();
    const active = store.activeViewerDeployment();
    if (active) await coordinator.waitForDeployment(active.deploymentId);
    store.close();
  }
});

test("issue 1033: a branch ref is resolved by the host and the ledger records the exact commit", async () => {
  const store = journal("ref-admission");
  const adapter = new FakeDeploymentAdapter();
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });

  const receipt = await coordinator.requestViewerDeployment({ ref: "refs/heads/main", idempotencyKey: "deploy-ref" });

  expect(receipt).toMatchObject({ state: "accepted", revision: "a".repeat(40) });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  expect(adapter.calls.filter((call) => call.startsWith("resolve:"))).toEqual(["resolve:refs/heads/main"]);
  await coordinator.waitForDeployment(receipt.deploymentId);
  /* The exactness the ledger keeps is the RESOLVED commit; the ref is kept
     beside it as what the caller asked for. */
  expect(coordinator.readViewerDeployment(receipt.deploymentId)).toMatchObject({
    requestedRevision: "refs/heads/main",
    revision: "a".repeat(40),
    phase: "succeeded",
    candidate: { revision: "a".repeat(40) },
  });
  store.close();
});

test("issue 1033: a ref outside the canonical repository's branches is refused before resolution", async () => {
  const store = journal("ref-refusal");
  const adapter = new FakeDeploymentAdapter();
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });

  await expect(coordinator.requestViewerDeployment({ ref: "refs/tags/v1", idempotencyKey: "deploy-tag" }))
    .rejects.toThrow("deployment revision must be origin/main, a canonical branch ref, a full commit SHA, or a unique tracked-branch prefix of at least 7 hex characters");

  expect(adapter.calls).toEqual([]);
  store.close();
});

test("genuinely concurrent requests serialize revision resolution and return busy", async () => {
  const store = journal("concurrent-admission");
  const adapter = new FakeDeploymentAdapter();
  let releaseResolve!: () => void;
  adapter.resolveGate = new Promise<void>((resolve) => { releaseResolve = resolve; });
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });

  const firstPromise = coordinator.requestViewerDeployment({ idempotencyKey: "concurrent-one" });
  await Promise.resolve();
  const secondPromise = coordinator.requestViewerDeployment({ idempotencyKey: "concurrent-two" });
  await Promise.resolve();

  expect(adapter.calls.filter((call) => call.startsWith("resolve:"))).toEqual(["resolve:origin/main"]);
  releaseResolve();
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  if (first.state !== "accepted") throw new Error("first deployment was not accepted");
  expect(second).toEqual({ state: "busy", deploymentId: first.deploymentId, revision: first.revision });
  await coordinator.waitForDeployment(first.deploymentId);
  store.close();
});

test("failed revision resolution releases admission for a deterministic retry", async () => {
  const store = journal("admission-timeout");
  const adapter = new FakeDeploymentAdapter();
  adapter.resolveFailures = 1;
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });

  await expect(coordinator.requestViewerDeployment({ idempotencyKey: "timed-out" })).rejects.toThrow("timed out");
  const retry = await coordinator.requestViewerDeployment({ idempotencyKey: "retry-after-timeout" });

  expect(retry).toMatchObject({ state: "accepted", replayed: false });
  if (retry.state === "accepted") await coordinator.waitForDeployment(retry.deploymentId);
  store.close();
});

test("an unhealthy candidate leaves the serving release unchanged", async () => {
  const store = journal("candidate-gate");
  const adapter = new FakeDeploymentAdapter();
  const previous = adapter.current;
  const previousMcpRuntime = adapter.currentMcp;
  adapter.candidateHealth = { ...healthy("http://127.0.0.1/candidate"), ok: false, assets: [{ path: "/_next/static/app.js", status: 404 }], detail: "asset gate failed" };
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });

  const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: "unhealthy" });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  const status = await coordinator.waitForDeployment(receipt.deploymentId);

  expect(status).toMatchObject({ phase: "failed", terminal: true, error: "asset gate failed" });
  expect(status?.health[0]?.assets).toEqual([{ path: "/_next/static/app.js", status: 404 }]);
  expect(adapter.current).toEqual(previous);
  expect(adapter.currentMcp).toEqual(previousMcpRuntime);
  expect(adapter.calls.some((call) => call.startsWith("promote:"))).toBe(false);
  expect(adapter.calls).toContain(`retire:${status?.candidate?.container}`);
  expect(status?.mcpRuntime).toMatchObject({
    candidate: { source: "managed", revision: "a".repeat(40) },
    previous: null,
    publications: [],
  });
  store.close();
});

test("the state copies are made after the candidate passes and before anything of the switch", async () => {
  const store = journal("copy-order");
  const adapter = new FakeDeploymentAdapter();
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });
  const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: "copies" });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  expect(await coordinator.waitForDeployment(receipt.deploymentId)).toMatchObject({ phase: "succeeded" });
  const step = (prefix: string) => adapter.calls.findIndex((call) => call.startsWith(prefix));
  expect(step("verify-candidate:")).toBeGreaterThan(-1);
  expect(step("copy-state")).toBeGreaterThan(step("verify-candidate:"));
  expect(step("promote:")).toBeGreaterThan(step("copy-state"));
  expect(adapter.calls.filter((call) => call === "copy-state")).toHaveLength(1);
  store.close();
});

test("a deployment whose state copies cannot be made stops before the switch with that reason", async () => {
  const store = journal("copy-refused");
  const reason = "No fresh local copy of the state databases could be made, so the release was not switched: 1 bytes are free";
  const adapter = new FakeDeploymentAdapter();
  const previous = adapter.current;
  adapter.copyFailure = new CandidateBuildRefusal(reason, { reason: "candidate-rehearsal", after: "2026-12-01T00:30:00.000Z" });
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });
  const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: "no-copies" });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  const status = await coordinator.waitForDeployment(receipt.deploymentId);

  expect(status).toMatchObject({ phase: "failed", terminal: true, error: reason, previous: null,
    retryReason: "candidate-rehearsal", retryAfter: "2026-12-01T00:30:00.000Z" });
  expect(adapter.current).toEqual(previous);
  /* The serving release is never fenced: neither a promotion nor a rollback ran. */
  expect(adapter.calls.filter((call) => /^(promote|rollback|stage-host-successor)/.test(call))).toEqual([]);
  expect(adapter.calls).toContain(`retire:${status?.candidate?.container}`);

  /* With room again the next deployment goes through. */
  adapter.copyFailure = null;
  const retry = await coordinator.requestViewerDeployment({ idempotencyKey: "copies-again" });
  if (retry.state !== "accepted") throw new Error("deployment was not accepted");
  expect(await coordinator.waitForDeployment(retry.deploymentId)).toMatchObject({ phase: "succeeded" });
  store.close();
});

test("a refused candidate keeps its diagnosis and health evidence when retirement throws", async () => {
  const filename = journalFile("candidate-retirement-refused");
  let store = new RuntimeJournal(filename, { now: () => 1_000 });
  const adapter = new FakeDeploymentAdapter();
  const refusal = "candidate provisioning rehearsal timed out after 100s";
  adapter.candidateHealth = { ...healthy("http://127.0.0.1/candidate"), ok: false, detail: refusal };
  let throwOnRetirement = true;
  adapter.retire = async (candidate) => {
    adapter.calls.push(`retire:${candidate.container}`);
    if (throwOnRetirement) throw new Error("cleanup failed getaddrinfo EAI_AGAIN cachebox at /root/fixture owner/candidate");
  };
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });
  const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: "candidate-retirement-refused" });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  await coordinator.waitForDeployment(receipt.deploymentId);
  store.close();

  store = new RuntimeJournal(filename, { now: () => 1_000 });
  try {
    const record = store.viewerDeployment(receipt.deploymentId);
    expect(record).toMatchObject({
      phase: "failed",
      terminal: true,
      error: `${refusal}; candidate cleanup failed: cleanup failed getaddrinfo EAI_AGAIN [redacted-host] at [redacted-path]`,
      health: [{ ok: false, detail: refusal }],
    });
    expect(record?.error).toContain(refusal);
    expect(record?.error).not.toContain("/root/fixture owner");
    expect(record?.error).not.toContain("cachebox");
    expect(adapter.calls.filter(call => call.startsWith("retire:"))).toHaveLength(1);

    // Recreate the durable interruption window after refusal persistence but
    // before terminal retirement. The recovered adapter would report healthy.
    store.updateViewerDeployment(receipt.deploymentId, { phase: "candidate-health", terminal: false });
    throwOnRetirement = false;
    adapter.candidateHealth = healthy("http://127.0.0.1/candidate");
    const verificationCount = adapter.calls.filter(call => call.startsWith("verify-candidate:")).length;
    const successor = new ViewerDeploymentCoordinator(store, adapter, { pid: 11, startIdentity: "11:2" }, {
      ownerAlive: () => false,
    });
    await successor.recover();
    const recovered = await successor.waitForDeployment(receipt.deploymentId);
    expect(recovered).toMatchObject({ phase: "failed", terminal: true, error: expect.stringContaining(refusal) });
    expect(adapter.calls.filter(call => call.startsWith("verify-candidate:"))).toHaveLength(verificationCount);
    expect(adapter.calls.some(call => call.startsWith("promote:"))).toBe(false);
    expect(adapter.calls.filter(call => call.startsWith("retire:"))).toHaveLength(2);
  } finally {
    store.close();
  }
});

test.each(["refusal", "terminal"] as const)("a transient %s journal refusal retries without generic candidate cleanup", async transition => {
  const filename = journalFile(`refusal-journal-retry-${transition}`);
  const store = new RuntimeJournal(filename, { now: () => 1_000 });
  const adapter = new FakeDeploymentAdapter();
  const refusal = "candidate provisioning rehearsal exited with code 23";
  adapter.candidateHealth = { ...healthy("http://127.0.0.1/candidate"), ok: false, detail: refusal };
  const update = store.updateViewerDeployment.bind(store);
  let refused = false;
  store.updateViewerDeployment = ((id, patch, guard) => {
    const target = transition === "refusal"
      ? patch.error === refusal && patch.phase === undefined
      : patch.phase === "failed" && patch.terminal === true;
    if (target && !refused) { refused = true; throw new Error("database busy"); }
    return update(id, patch, guard);
  }) as typeof store.updateViewerDeployment;
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });
  const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: `refusal-journal-retry-${transition}` });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  const status = await coordinator.waitForDeployment(receipt.deploymentId);

  expect(refused).toBe(true);
  expect(status).toMatchObject({ phase: "failed", terminal: true, error: refusal, health: [{ ok: false, detail: refusal }] });
  expect(adapter.calls.filter(call => call.startsWith("retire:"))).toHaveLength(1);
  store.close();
  const reader = new RuntimeJournal(filename, { now: () => 1_000 });
  try { expect(reader.viewerDeployment(receipt.deploymentId)).toMatchObject({ phase: "failed", error: refusal }); }
  finally { reader.close(); }
});

test("deployment status exposes exact MCP runtime staging and atomic publication evidence", async () => {
  const store = journal("mcp-publication-status");
  const adapter = new FakeDeploymentAdapter();
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });
  const revision = "7".repeat(40);

  const receipt = await coordinator.requestViewerDeployment({
    idempotencyKey: "mcp-publication-status",
    revision,
  });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  const status = await coordinator.waitForDeployment(receipt.deploymentId);

  expect(status).toMatchObject({
    phase: "succeeded",
    terminal: true,
    mcpRuntime: {
      candidate: {
        source: "managed",
        revision,
        artifactDigest: "7".repeat(64),
      },
      previous: {
        source: "legacy",
        revision: "8".repeat(40),
        artifactDigest: "8".repeat(64),
      },
      publications: [{
        action: "activate",
        source: "managed",
        revision,
        artifactDigest: "7".repeat(64),
        durable: true,
      }],
    },
  });
  expect(adapter.calls.findIndex((call) => call === "current-mcp"))
    .toBeLessThan(adapter.calls.findIndex((call) => call.startsWith("promote:")));
  store.close();
});

test("a successor records first-boot MCP publication on the old terminal deployment receipt", async () => {
  const store = journal("mcp-successor-reconciliation");
  const adapter = new FakeDeploymentAdapter();
  const revision = "7".repeat(40);
  const receipt = store.admitViewerDeployment(
    { idempotencyKey: "old-adapter-deployment", requestedRevision: revision, revision },
    { pid: 9, startIdentity: "9:old" },
  );
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  store.updateViewerDeployment(receipt.deploymentId, {
    phase: "succeeded",
    terminal: true,
    candidate: release(revision, "old-adapter-candidate"),
    previous: release("8".repeat(40), "previous"),
    /* The shape the predecessor generation journaled, before MCP health
       evidence had a home on the receipt. */
    mcpRuntime: { candidate: null, previous: null, publications: [] } as unknown as ViewerDeploymentStatus["mcpRuntime"],
  });
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:new" });
  const reconciliation = await adapter.reconcileMcpRuntime(revision);

  const updated = coordinator.recordMcpRuntimeReconciliation(reconciliation);

  expect(updated).toMatchObject({
    phase: "succeeded",
    terminal: true,
    candidate: {
      mcpRuntime: {
        source: "managed",
        revision,
        artifactDigest: "9".repeat(64),
      },
    },
    mcpRuntime: {
      candidate: {
        source: "managed",
        revision,
        artifactDigest: "9".repeat(64),
      },
      publications: [{
        action: "activate",
        revision,
        artifactDigest: "9".repeat(64),
        durable: true,
      }],
      health: [{
        revision,
        artifactDigest: "9".repeat(64),
        ok: true,
      }],
    },
  });
  store.close();
});

test("a post-promotion failure restores the previous healthy release", async () => {
  const store = journal("rollback");
  const adapter = new FakeDeploymentAdapter();
  const previous = adapter.current;
  const previousMcpRuntime = adapter.currentMcp;
  adapter.promotedHealth = { ...healthy("http://127.0.0.1:8898"), ok: false, rootStatus: 503, detail: "stable listener failed" };
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });

  const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: "rollback" });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  const status = await coordinator.waitForDeployment(receipt.deploymentId);

  expect(status).toMatchObject({ phase: "rolled-back", terminal: true, previous });
  expect(adapter.current).toEqual(previous);
  expect(adapter.currentMcp).toEqual(previousMcpRuntime);
  expect(status?.mcpRuntime.publications).toMatchObject([
    { action: "activate", source: "managed", revision: "a".repeat(40), durable: true },
    { action: "restore", ...previousMcpRuntime, durable: true },
  ]);
  expect(adapter.calls.findIndex((call) => call.startsWith("promote:"))).toBeLessThan(adapter.calls.findIndex((call) => call.startsWith("rollback:")));
  expect(adapter.calls).toContain(`retire:${status?.candidate?.container}`);
  expect(status?.health).toHaveLength(2);
  expect(status?.candidateLog).toEqual(adapter.candidateOutput);
  expect(adapter.calls.findIndex((call) => call.startsWith("candidate-log:")))
    .toBeLessThan(adapter.calls.findIndex((call) => call.startsWith("rollback:")));
  store.close();
});

test("issue 1077: a first rollback attempt that fails keeps the reason the candidate was reverted", async () => {
  /* The 2026-08-21 sequence: the promoted MCP read probe failed, the first
     rollback attempt threw while checkpointing a rollback mirror, and the retry
     restored the previous release. The record then named only the mirror. */
  const store = journal("rollback-cause");
  const adapter = new FakeDeploymentAdapter();
  const previous = adapter.current;
  adapter.promotedHealth = { ...healthy("http://127.0.0.1:8898"), ok: false, detail: "MCP runtime read probes failed" };
  const rollback = adapter.rollback.bind(adapter);
  let attempts = 0;
  adapter.rollback = async (...args: Parameters<FakeDeploymentAdapter["rollback"]>) => {
    attempts += 1;
    if (attempts === 1) throw new Error("agent registry rollback mirror did not converge after 2 attempts");
    return rollback(...args);
  };
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });
  try {
    const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: "rollback-cause" });
    if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
    const status = await coordinator.waitForDeployment(receipt.deploymentId);
    expect(attempts).toBe(2);
    expect(status).toMatchObject({
      phase: "rolled-back",
      terminal: true,
      previous,
      error: "MCP runtime read probes failed; first rollback attempt failed: agent registry rollback mirror did not converge after 2 attempts",
    });
  } finally { store.close(); }
});

test("a fenced rollback stays recoverable until its native writer exits", async () => {
  const store = journal("rollback-native-fence");
  const adapter = new FakeDeploymentAdapter();
  adapter.promotedHealth = { ...healthy(stableEndpointForTest()), ok: false, detail: "promoted serving probe failed" };
  const rollback = adapter.rollback.bind(adapter);
  const secondAttempt = Promise.withResolvers<void>();
  let attempts = 0;
  let writerExited = false;
  adapter.rollback = async (...args: Parameters<FakeDeploymentAdapter["rollback"]>) => {
    attempts += 1;
    if (!writerExited) {
      if (attempts === 2) secondAttempt.resolve();
      throw new Error("rollback refused while a native provisioning writer holds the add fence");
    }
    return rollback(...args);
  };
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });
  try {
    const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: "rollback-native-fence" });
    if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
    await secondAttempt.promise;
    expect(store.viewerDeployment(receipt.deploymentId)).toMatchObject({ phase: "rolling-back", terminal: false });
    expect(adapter.current.revision).toBe("a".repeat(40));
    writerExited = true;

    const deadline = Date.now() + 4_000;
    let recovered: ViewerDeploymentStatus | null = null;
    while (Date.now() < deadline) {
      recovered = store.viewerDeployment(receipt.deploymentId);
      if (recovered?.terminal) break;
      await Bun.sleep(25);
    }
    expect(attempts).toBe(3);
    expect(recovered).toMatchObject({ phase: "rolled-back", terminal: true });
    expect(recovered?.previous).toBeDefined();
    expect(adapter.current.revision).toBe(recovered!.previous!.revision);
  } finally { store.close(); }
});

test("a promoted verification deadline enters rollback and frees the deployment lane", async () => {
  const store = journal("startup-deadline");
  const adapter = new FakeDeploymentAdapter();
  const previous = adapter.current;
  adapter.verifyPromoted = async () => {
    throw new Error("deployment adapter verify-promoted timed out while adopting Codex hosts - runtime-host-unavailable");
  };
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });
  try {
    const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: "startup-deadline" });
    if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
    const status = await coordinator.waitForDeployment(receipt.deploymentId);
    expect(status).toMatchObject({ phase: "rolled-back", terminal: true, previous });
    expect(status?.error).toContain("adopting Codex hosts - runtime-host-unavailable");
    const next = await coordinator.requestViewerDeployment({ idempotencyKey: "after-startup-deadline" });
    expect(next.state).toBe("accepted");
    if (next.state === "accepted") await coordinator.waitForDeployment(next.deploymentId);
  } finally { store.close(); }
});

/* Production #518: the runtime-host container runs a baked image and its Bun
   process loads modules once at boot. PID 3970 kept executing a stale image
   (no #389 broker guard), so promptless Claude resume adoption kept failing
   with "message content is required" for hours after the fixed revision was
   deployed. /app is not live-mounted, so a same-image restart would boot the
   identical stale generation — the exact-SHA contract must instead stage the
   freshly built candidate image as the successor runtime-host generation. */
test("runtime-host successor takes over before the Viewer target is promoted", async () => {
  const store = journal("host-successor");
  const adapter = new FakeDeploymentAdapter();
  const handoffs: Array<Record<string, unknown>> = [];
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" }, {
    hostGeneration: () => ({ image: "agent-log-viewer:node22", revision: null }),
    onHostHandoff: (context) => {
      handoffs.push({
        ...context,
        terminalAtHandoff: store.viewerDeployment(context.deploymentId)?.terminal ?? null,
        phaseAtHandoff: store.viewerDeployment(context.deploymentId)?.phase ?? null,
        promotedAtHandoff: adapter.calls.some((call) => call.startsWith("promote:")),
        stagedBeforeHandoff: adapter.calls.some((call) => call.startsWith("stage-host-successor:")),
      });
    },
  });

  const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: "deploy-host-successor", revision: "b".repeat(40) });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  await coordinator.waitForDeployment(receipt.deploymentId);

  const handedOff = store.viewerDeployment(receipt.deploymentId);
  expect(handedOff).toMatchObject({ phase: "promoting", terminal: false });
  /* The staged runtime-host generation IS the deployed candidate: its image
     and revision equal the promoted exact SHA, so the next host boot cannot
     resurrect the stale image. */
  expect(adapter.calls.filter((call) => call.startsWith("stage-host-successor:")))
    .toEqual([`stage-host-successor:${handedOff?.candidate?.image}:${"b".repeat(40)}`]);
  /* Durable ordering: the successor staging lands before the handoff signal,
     while terminal success remains unavailable to the predecessor. */
  expect(handoffs).toEqual([{
    deploymentId: receipt.deploymentId,
    revision: "b".repeat(40),
    successor: handedOff?.candidate,
    previous: { image: "agent-log-viewer:node22", revision: null },
    terminalAtHandoff: false,
    phaseAtHandoff: "promoting",
    promotedAtHandoff: false,
    stagedBeforeHandoff: true,
  }]);
  /* The handoff never tears down promoted releases: engine hosts owned by
     Viewer processes keep running through the runtime-host replacement. */
  expect(adapter.calls.filter((call) => call.startsWith("rollback:"))).toEqual([]);
  expect(adapter.calls.filter((call) => call.startsWith("retire:"))).toEqual([]);

  const successor = new ViewerDeploymentCoordinator(
    store,
    adapter,
    { pid: 11, startIdentity: "11:2" },
    {
      ownerAlive: () => false,
      hostGeneration: () => ({ image: handedOff?.candidate?.image ?? null, revision: handedOff?.candidate?.revision ?? null }),
    },
  );
  await successor.recover();
  const completed = await successor.waitForDeployment(receipt.deploymentId);

  expect(completed).toMatchObject({
    phase: "succeeded",
    terminal: true,
    owner: { pid: 11, startIdentity: "11:2" },
    runtimeHostHandoff: {
      generation: {
        image: handedOff?.candidate?.image,
        revision: handedOff?.candidate?.revision,
      },
      phases: [{ phase: "fence-waiting" }, { phase: "fence-acquired" }, { phase: "journal-open" },
        { phase: "handoff-cleanup-complete" }, { phase: "consumers-recovered" }, { phase: "socket-listening" },
        { phase: "ready" }],
      probe: { requestId: "runtime-host-health-probe", responseId: "runtime-host-health-probe" },
    },
  });
  expect(adapter.calls).toContain(
    `verify-host-successor:${handedOff?.candidate?.image}:${handedOff?.candidate?.revision}`,
  );
  store.close();
});

test.each(["missing", "previous"] as const)("issue 1999: successor with a %s release record completes one handoff after process restart", async recordState => {
  const filename = journalFile(`one-handoff-${recordState}`);
  const store = new RuntimeJournal(filename, { now: () => 1_000 });
  const adapter = new FakeDeploymentAdapter();
  const handoffs: string[] = [];
  const predecessor = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" }, {
    hostGeneration: () => currentRuntimeHostGeneration({ NODE_ENV: "test" }),
    onHostHandoff: context => { handoffs.push(context.deploymentId); },
  });
  const receipt = await predecessor.requestViewerDeployment({ idempotencyKey: "one-handoff", revision: "b".repeat(40) });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  await predecessor.waitForDeployment(receipt.deploymentId);
  const candidate = store.viewerDeployment(receipt.deploymentId)!.candidate!;
  expect(handoffs).toEqual([receipt.deploymentId]);
  expect(adapter.calls.filter(call => call.startsWith("stage-host-successor:"))).toHaveLength(1);
  store.close();
  const releaseFile = path.join(path.dirname(filename), "host-release.json");
  if (recordState === "previous") writeRuntimeHostRelease({ ...candidate,
    image: "viewer:previous", revision: "a".repeat(40), container: "host-previous", stagedAt: "2026-10-19T00:00:00Z" }, releaseFile);
  const child = Bun.spawn([process.execPath, "--eval", `
    import { RuntimeJournal } from "./src/runtime-host/journal";
    import { ViewerDeploymentCoordinator } from "./src/runtime-host/deployment";
    import { FakeDeploymentAdapter } from "./src/runtime-host/fixtures/fakeDeploymentAdapter";
    import { currentRuntimeHostGeneration } from "./src/runtime-host/hostRelease";
    const store = new RuntimeJournal(process.argv[1], { now: () => 2_000 });
    const adapter = new FakeDeploymentAdapter();
    const handoffs = [];
    const generation = currentRuntimeHostGeneration();
    try {
      const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 11, startIdentity: "11:2" }, {
        ownerAlive: () => false, hostGeneration: () => generation, log: () => {},
        onHostHandoff: context => { handoffs.push(context.deploymentId); },
      });
      await coordinator.recover();
      const status = await coordinator.waitForDeployment(process.argv[2]);
      await coordinator.recover();
      console.log(JSON.stringify({ generation, handoffs, calls: adapter.calls, phase: status?.phase }));
    } finally { store.close(); }
  `, filename, receipt.deploymentId], { cwd: process.cwd(), env: { ...process.env,
    LLV_RUNTIME_HOST_RELEASE_TARGET: releaseFile, LLV_RUNTIME_HOST_IMAGE: candidate.image,
    LLV_RUNTIME_HOST_REVISION: candidate.revision, LLV_RUNTIME_HOST_CONTAINER: "host-successor" }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
  const recovered = JSON.parse(stdout);
  expect(recovered).toMatchObject({ generation: { image: candidate.image, revision: candidate.revision }, handoffs: [], phase: "succeeded" });
  expect(recovered.calls.filter((call: string) => call.startsWith("stage-host-successor:"))).toEqual([]);
  expect(recovered.calls.filter((call: string) => call.startsWith("verify-host-successor:"))).toHaveLength(1);
});

test("issue 1412: a failed runtime-host handoff settles terminal and clears deployment admission", async () => {
  const store = journal("host-successor-proof-required");
  const adapter = new FakeDeploymentAdapter();
  adapter.verifyHostFailure = new Error("runtime-host startup evidence is unavailable");
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });

  const receipt = await coordinator.requestViewerDeployment({
    idempotencyKey: "deploy-host-successor-proof-required",
    revision: "b".repeat(40),
  });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  await coordinator.waitForDeployment(receipt.deploymentId);

  expect(store.viewerDeployment(receipt.deploymentId)).toMatchObject({
    phase: "failed",
    terminal: true,
    error: "runtime-host startup evidence is unavailable",
  });
  expect(store.activeViewerDeployment()).toBeNull();
  expect(adapter.calls).toContain(
    `verify-host-successor:${store.viewerDeployment(receipt.deploymentId)?.candidate?.image}:${"b".repeat(40)}`,
  );
  const next = await coordinator.requestViewerDeployment({
    idempotencyKey: "deploy-after-host-successor-proof-failure",
    revision: "c".repeat(40),
  });
  expect(next).toMatchObject({ state: "accepted", replayed: false, revision: "c".repeat(40) });
  if (next.state === "accepted") await coordinator.waitForDeployment(next.deploymentId);
  store.close();
});

/* #1216 reopened. The promote fix could not be delivered by the mechanism it
   fixes, and this is the ordering that makes that true: runtime-host
   succession lives in the `host-handoff` phase, which is downstream of
   `promoting`. A promote that times out rolls back and never reaches it, so
   the runtime host keeps executing the old promote path on the next attempt,
   and the next, and the next. `scripts/bootstrap-runtime-host.ts` exists
   because of this test. */
test("issue 1216: a promote that times out never reaches runtime-host successor staging", async () => {
  const store = journal("promote-timeout-host");
  const adapter = new FakeDeploymentAdapter();
  adapter.promoteFailure = new Error("deployment adapter promote timed out while waiting for hot-state activation");
  const handoffs: string[] = [];
  const lines: string[] = [];
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" }, {
    hostGeneration: () => ({ image: "agent-log-viewer:node22", revision: null }),
    onHostHandoff: (context) => { handoffs.push(context.deploymentId); },
    log: (line) => { lines.push(line); },
  });

  const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: "promote-timeout", revision: "b".repeat(40) });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  await coordinator.waitForDeployment(receipt.deploymentId);

  expect(store.viewerDeployment(receipt.deploymentId)).toMatchObject({
    phase: "rolled-back",
    terminal: true,
    error: "deployment adapter promote timed out while waiting for hot-state activation",
    candidateLog: ["startup failed before hot-state activation"],
  });
  expect(adapter.calls.findIndex((call) => call.startsWith("candidate-log:")))
    .toBeLessThan(adapter.calls.findIndex((call) => call.startsWith("rollback:")));
  /* The runtime host is left on whatever generation it was already running:
     the deployment that carried the promote repair never staged a successor
     that could execute it. */
  expect(adapter.calls.filter((call) => call.startsWith("stage-host-successor:"))).toEqual([]);
  expect(handoffs).toEqual([]);
  expect(lines.some((line) => line.includes("host-handoff"))).toBe(false);
  store.close();
});

/* Three deployments in a row left an operator unable to answer "did this even
   try to replace the runtime host?" from the log. The step now says what it
   decided and why. */
test("issue 1216: the host-handoff step narrates the decision it made", async () => {
  const store = journal("host-handoff-log");
  const adapter = new FakeDeploymentAdapter();
  adapter.hotStateHandOver = "incumbent released hot state after 4s; activation published after 12s";
  const lines: string[] = [];
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" }, {
    hostGeneration: () => ({ image: "agent-log-viewer:node22", revision: null }),
    log: (line) => { lines.push(line); },
  });

  const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: "host-handoff-log", revision: "b".repeat(40) });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  await coordinator.waitForDeployment(receipt.deploymentId);

  const image = store.viewerDeployment(receipt.deploymentId)?.candidate?.image;
  expect(lines).toEqual([
    `[viewer deployment] ${receipt.deploymentId} promote hot-state hand-over: incumbent released hot state after 4s; activation published after 12s`,
    `[viewer deployment] ${receipt.deploymentId} host-handoff staging a successor for ${"b".repeat(40)}; the running generation is untracked`,
    `[viewer deployment] ${receipt.deploymentId} host-handoff staged; the successor waits for the singleton fence while this generation hands off ${"b".repeat(40)}`,
  ]);
  expect(image).toBe(`viewer:${"b".repeat(40)}`);
  store.close();
});

test("issue 1412: a promote whose successor staging fails is terminal and logged", async () => {
  const store = journal("host-handoff-failure-log");
  const adapter = new FakeDeploymentAdapter();
  adapter.stageHostFailure = new Error("runtime-host predecessor container is unavailable for successor staging");
  const lines: string[] = [];
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" }, {
    hostGeneration: () => ({ image: "agent-log-viewer:node22", revision: null }),
    log: (line) => { lines.push(line); },
  });

  const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: "host-handoff-failure", revision: "b".repeat(40) });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  await coordinator.waitForDeployment(receipt.deploymentId);

  const status = store.viewerDeployment(receipt.deploymentId);
  expect(status).toMatchObject({
    phase: "failed",
    terminal: true,
    error: "runtime-host predecessor container is unavailable for successor staging",
  });
  if (!status?.candidate) throw new Error("published Viewer candidate is missing");
  expect(adapter.current).toEqual(status.candidate);
  expect(adapter.calls.findIndex((call) => call.startsWith("promote:")))
    .toBeLessThan(adapter.calls.findIndex((call) => call.startsWith("stage-host-successor:")));
  expect(lines).toContain(
    `[viewer deployment] ${receipt.deploymentId} host-handoff failed: runtime-host predecessor container is unavailable for successor staging`,
  );
  store.close();
});

test("issue 518: a runtime host already on the deployed generation stages no successor", async () => {
  const store = journal("host-current");
  const adapter = new FakeDeploymentAdapter();
  const handoffs: string[] = [];
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" }, {
    hostGeneration: () => ({ image: `viewer:${"b".repeat(40)}`, revision: "b".repeat(40) }),
    onHostHandoff: (context) => { handoffs.push(context.deploymentId); },
  });

  const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: "deploy-host-current", revision: "b".repeat(40) });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  await coordinator.waitForDeployment(receipt.deploymentId);

  expect(store.viewerDeployment(receipt.deploymentId)).toMatchObject({ phase: "succeeded", terminal: true });
  expect(adapter.calls.filter((call) => call.startsWith("stage-host-successor:"))).toEqual([]);
  expect(handoffs).toEqual([]);
  store.close();
});

test("issue 521 review: consecutive same-revision deployments stage each distinct candidate image", async () => {
  const store = journal("host-same-revision-image");
  const adapter = new FakeDeploymentAdapter();
  adapter.buildCandidate = async (deploymentId, candidateRevision) => {
    adapter.calls.push(`build:${candidateRevision}`);
    return {
      ...release(candidateRevision, deploymentId),
      image: `viewer:${candidateRevision}:${deploymentId}`,
      mcpRuntime: {
        source: "managed",
        revision: candidateRevision,
        releaseId: `deploy-${deploymentId.replaceAll("_", "-")}`,
        artifactDigest: "7".repeat(64),
        stagedAt: "2026-07-23T08:00:00.000Z",
      },
    };
  };
  let running = { image: "agent-log-viewer:node22", revision: null as string | null };
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" }, {
    hostGeneration: () => running,
    onHostHandoff: (context) => { running = { image: context.successor.image, revision: context.successor.revision }; },
  });
  const candidateRevision = "b".repeat(40);

  const first = await coordinator.requestViewerDeployment({ idempotencyKey: "same-revision-one", revision: candidateRevision });
  if (first.state !== "accepted") throw new Error("first deployment was not accepted");
  const firstHandoff = await coordinator.waitForDeployment(first.deploymentId);
  if (!firstHandoff?.candidate) throw new Error("first handoff candidate is missing");
  const firstStatus = await recoverHostHandoffAsSuccessor(
    store,
    adapter,
    first.deploymentId,
    firstHandoff.candidate,
    { pid: 11, startIdentity: "11:first" },
  );
  const second = await coordinator.requestViewerDeployment({ idempotencyKey: "same-revision-two", revision: candidateRevision });
  if (second.state !== "accepted") throw new Error("second deployment was not accepted");
  const secondHandoff = await coordinator.waitForDeployment(second.deploymentId);
  if (!secondHandoff?.candidate) throw new Error("second handoff candidate is missing");
  const secondStatus = await recoverHostHandoffAsSuccessor(
    store,
    adapter,
    second.deploymentId,
    secondHandoff.candidate,
    { pid: 12, startIdentity: "12:second" },
  );

  expect(firstStatus?.candidate?.image).not.toBe(secondStatus?.candidate?.image);
  expect(adapter.calls.filter((call) => call.startsWith("stage-host-successor:"))).toEqual([
    `stage-host-successor:${firstStatus?.candidate?.image}:${candidateRevision}`,
    `stage-host-successor:${secondStatus?.candidate?.image}:${candidateRevision}`,
  ]);
  store.close();
});

test("issue 1412: terminal successor staging failure cannot replay into hidden success", async () => {
  const store = journal("host-staging-failed");
  const adapter = new FakeDeploymentAdapter();
  adapter.stageHostFailure = new Error("docker tag failed");
  const handoffs: string[] = [];
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" }, {
    hostGeneration: () => ({ image: "agent-log-viewer:node22", revision: null }),
    onHostHandoff: (context) => { handoffs.push(context.deploymentId); },
  });

  const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: "deploy-host-staging-failed", revision: "b".repeat(40) });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  await coordinator.waitForDeployment(receipt.deploymentId);

  const failed = store.viewerDeployment(receipt.deploymentId);
  expect(failed).toMatchObject({
    phase: "failed",
    terminal: true,
    error: "docker tag failed",
  });
  if (!failed?.candidate) throw new Error("published Viewer candidate is missing");
  expect(adapter.current).toEqual(failed.candidate);
  expect(handoffs).toEqual([]);
  const buildCalls = adapter.calls.filter((call) => call.startsWith("build:"));
  const stageCalls = adapter.calls.filter((call) => call.startsWith("stage-host-successor:"));
  adapter.stageHostFailure = null;
  const replay = await coordinator.requestViewerDeployment({
    idempotencyKey: "deploy-host-staging-failed",
    revision: "b".repeat(40),
  });
  expect(replay).toMatchObject({ state: "accepted", replayed: true, deploymentId: receipt.deploymentId });
  await coordinator.waitForDeployment(receipt.deploymentId);

  expect(store.viewerDeployment(receipt.deploymentId)).toEqual(failed);
  expect(adapter.calls.filter((call) => call.startsWith("build:"))).toEqual(buildCalls);
  expect(adapter.calls.filter((call) => call.startsWith("stage-host-successor:"))).toEqual(stageCalls);
  expect(handoffs).toEqual([]);
  store.close();
});

test("issue 518: a failed candidate never stages a runtime-host successor", async () => {
  const store = journal("host-failed-candidate");
  const adapter = new FakeDeploymentAdapter();
  adapter.candidateHealth = { ...healthy("http://127.0.0.1/candidate"), ok: false, detail: "candidate health gate failed" };
  const handoffs: string[] = [];
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" }, {
    hostGeneration: () => ({ image: "agent-log-viewer:node22", revision: null }),
    onHostHandoff: (context) => { handoffs.push(context.deploymentId); },
  });

  const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: "deploy-host-failed-candidate" });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  await coordinator.waitForDeployment(receipt.deploymentId);

  expect(store.viewerDeployment(receipt.deploymentId)).toMatchObject({ phase: "failed", terminal: true });
  expect(adapter.calls.filter((call) => call.startsWith("stage-host-successor:"))).toEqual([]);
  expect(handoffs).toEqual([]);
  store.close();
});

/* #2761: a candidate the performance gate refuses is retired before anything
   is switched, and the release that was serving keeps serving. */
test("a candidate refused by the performance gate is retired and the serving release is kept", async () => {
  const store = journal("performance-refused-candidate");
  const adapter = new FakeDeploymentAdapter();
  const serving = adapter.current;
  adapter.candidateHealth = {
    ...healthy("http://127.0.0.1/candidate"),
    performance: {
      checkedAt: "2026-10-11T21:00:00.000Z",
      runtime: "bun 1.4.0",
      bounds: CANDIDATE_PERFORMANCE_BOUNDS,
      measurements: null,
      breaches: ["grant-bearing write max 1407ms exceeds 500ms", "warm projection build p95 4467ms exceeds 1000ms"],
      inducedDelayMs: 600,
      ok: false,
      detail: "grant-bearing write max 1407ms exceeds 500ms",
    },
    ok: false,
    detail: "candidate performance gate refused the release: grant-bearing write max 1407ms exceeds 500ms; warm projection build p95 4467ms exceeds 1000ms",
  };
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });

  const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: "deploy-performance-refused" });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  const status = await coordinator.waitForDeployment(receipt.deploymentId);

  expect(status).toMatchObject({
    phase: "failed",
    terminal: true,
    error: "candidate performance gate refused the release: grant-bearing write max 1407ms exceeds 500ms; warm projection build p95 4467ms exceeds 1000ms",
  });
  expect(status?.health.at(-1)?.performance?.breaches).toHaveLength(2);
  expect(adapter.calls).toContain(`retire:${status?.candidate?.container}`);
  expect(adapter.calls.filter((call) => call.startsWith("promote:") || call.startsWith("rollback:"))).toEqual([]);
  expect(adapter.current).toEqual(serving);
  store.close();
});

/* #2761: an adapter answer that passed its probes but carries no performance
   report, read through the real host-command adapter, never reaches
   promotion: the candidate is retired and the serving release kept. */
test("a candidate verification that carries no performance report is retired and the serving release is kept", async () => {
  const store = journal("performance-missing-candidate");
  const adapter = new FakeDeploymentAdapter();
  const serving = adapter.current;
  const host = new HostCommandViewerDeploymentAdapter(async (action) => (action === "verify-candidate" ? {
    ...healthy("http://127.0.0.1/candidate"),
    runtimeHost: {
      checkedAt: "2026-10-12T00:01:00.000Z",
      runtime: "bun 1.4.0",
      succession: { predecessorReadyMs: 1_480, successorTookOverMs: 2_140, completed: true },
      listener: { windowMs: 15_000, polls: 30, answered: 30, abandoned: 15 },
      socket: { polls: 30, answered: 30, abandoned: 15 },
      ok: true,
    },
  } : {}));
  adapter.verifyCandidate = async (candidate) => {
    adapter.calls.push(`verify-candidate:${candidate.container}`);
    return host.verifyCandidate(candidate);
  };
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });

  const receipt = await coordinator.requestViewerDeployment({ idempotencyKey: "deploy-performance-missing" });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  const status = await coordinator.waitForDeployment(receipt.deploymentId);

  expect(status).toMatchObject({
    phase: "failed",
    terminal: true,
    error: "the candidate performance gate reported nothing; a candidate is promoted only on a measured pass",
  });
  expect(status?.health.at(-1)?.performance).toBeUndefined();
  expect(adapter.calls).toContain(`retire:${status?.candidate?.container}`);
  expect(adapter.calls.filter((call) => call.startsWith("promote:") || call.startsWith("rollback:"))).toEqual([]);
  expect(adapter.current).toEqual(serving);
  store.close();
});

test("successful cleanup retains the serving and immediate rollback releases", async () => {
  const store = journal("release-retention");
  const adapter = new FakeDeploymentAdapter();
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });

  const first = await coordinator.requestViewerDeployment({ idempotencyKey: "retention-one", revision: "1".repeat(40) });
  if (first.state !== "accepted") throw new Error("deployment was not accepted");
  const firstStatus = await coordinator.waitForDeployment(first.deploymentId);
  const second = await coordinator.requestViewerDeployment({ idempotencyKey: "retention-two", revision: "2".repeat(40) });
  if (second.state !== "accepted") throw new Error("deployment was not accepted");
  const secondStatus = await coordinator.waitForDeployment(second.deploymentId);

  expect(adapter.calls.filter((call) => call.startsWith("retain-only:")).at(-1)).toBe(
    `retain-only:${secondStatus?.candidate?.container},${firstStatus?.candidate?.container}`,
  );
  store.close();
});

test("restart recovery reclaims a stale build lease and completes the deployment", async () => {
  const filename = journalFile("build-recovery");
  const beforeRestart = new RuntimeJournal(filename, { now: () => 1_000 });
  const receipt = beforeRestart.admitViewerDeployment(
    { idempotencyKey: "recover-build", requestedRevision: "origin/main", revision: "b".repeat(40) },
    { pid: 91, startIdentity: "91:old" },
  );
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  beforeRestart.updateViewerDeployment(receipt.deploymentId, { phase: "building" });
  beforeRestart.close();

  const afterRestart = new RuntimeJournal(filename, { now: () => 2_000 });
  const adapter = new FakeDeploymentAdapter();
  const coordinator = new ViewerDeploymentCoordinator(
    afterRestart,
    adapter,
    { pid: 92, startIdentity: "92:new" },
    { ownerAlive: () => false },
  );
  await coordinator.recover();
  const status = await coordinator.waitForDeployment(receipt.deploymentId);

  expect(status).toMatchObject({ phase: "succeeded", terminal: true, owner: { pid: 92, startIdentity: "92:new" } });
  expect(adapter.calls.filter((call) => call.startsWith("build:"))).toEqual([`build:${"b".repeat(40)}`]);
  afterRestart.close();
});

test("issue 518: restart recovery resumes a durable host-handoff phase", async () => {
  const filename = journalFile("host-handoff-recovery");
  const beforeRestart = new RuntimeJournal(filename, { now: () => 1_000 });
  const receipt = beforeRestart.admitViewerDeployment(
    { idempotencyKey: "recover-host-handoff", requestedRevision: "origin/main", revision: "b".repeat(40) },
    { pid: 91, startIdentity: "91:old" },
  );
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  const previous = release("old", "old");
  const candidate = release("b".repeat(40), receipt.deploymentId);
  beforeRestart.updateViewerDeployment(receipt.deploymentId, {
    phase: "host-handoff",
    previous,
    candidate,
    health: [healthy(candidate.endpoint), healthy("http://127.0.0.1:8898")],
  });
  beforeRestart.close();

  const afterRestart = new RuntimeJournal(filename, { now: () => 2_000 });
  const adapter = new FakeDeploymentAdapter();
  adapter.current = candidate;
  const handoffs: string[] = [];
  const coordinator = new ViewerDeploymentCoordinator(
    afterRestart,
    adapter,
    { pid: 92, startIdentity: "92:new" },
    {
      ownerAlive: () => false,
      hostGeneration: () => ({ image: "agent-log-viewer:node22", revision: null }),
      onHostHandoff: (context) => { handoffs.push(context.deploymentId); },
    },
  );

  await coordinator.recover();
  const handedOff = await coordinator.waitForDeployment(receipt.deploymentId);
  if (!handedOff?.candidate) throw new Error("handoff candidate is missing");
  const status = await recoverHostHandoffAsSuccessor(
    afterRestart,
    adapter,
    receipt.deploymentId,
    handedOff.candidate,
    { pid: 93, startIdentity: "93:successor" },
  );

  expect(status).toMatchObject({
    phase: "succeeded",
    terminal: true,
    owner: { pid: 93, startIdentity: "93:successor" },
  });
  expect(adapter.calls.filter((call) => call.startsWith("build:"))).toEqual([]);
  expect(adapter.calls.filter((call) => call.startsWith("promote:"))).toEqual([]);
  expect(adapter.calls.filter((call) => call.startsWith("stage-host-successor:")))
    .toEqual([`stage-host-successor:${candidate.image}:${candidate.revision}`]);
  expect(handoffs).toEqual([receipt.deploymentId]);
  afterRestart.close();
});

/** A `promoting` row another runtime host left behind, and the successor that
    recovers it. */
function resumedPromotion(name: string) {
  const filename = journalFile(name);
  const seeded = new RuntimeJournal(filename, { now: () => 1_000 });
  const revision = "c".repeat(40);
  const receipt = seeded.admitViewerDeployment(
    { idempotencyKey: name, requestedRevision: "origin/main", revision }, { pid: 91, startIdentity: "91:old" });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  const previous = release("old", "old");
  const runtime = { source: "managed" as const, revision, releaseId: `deploy-${receipt.deploymentId.replaceAll("_", "-")}`,
    artifactDigest: "c".repeat(64), stagedAt: "2026-07-23T08:00:00.000Z" };
  const candidate = { ...release(revision, receipt.deploymentId), mcpRuntime: runtime };
  seeded.updateViewerDeployment(receipt.deploymentId, {
    phase: "promoting", previous, candidate, health: [healthy(candidate.endpoint)],
    mcpRuntime: { candidate: runtime, previous: { source: "legacy", revision: "8".repeat(40), releaseId: null, artifactDigest: "8".repeat(64), stagedAt: null }, publications: [], health: [] },
  });
  seeded.close();
  const adapter = new FakeDeploymentAdapter();
  adapter.current = previous;
  let pid = 92;
  const recover = async () => {
    const store = new RuntimeJournal(filename, { now: () => 2_000 });
    try {
      const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid, startIdentity: `${pid++}:new` }, { ownerAlive: () => false });
      await coordinator.recover();
      return await coordinator.waitForDeployment(receipt.deploymentId);
    } finally { store.close(); }
  };
  return { filename, deploymentId: receipt.deploymentId, previous, candidate, adapter, recover };
}
const COPY_REFUSAL = "No fresh local copy of the state databases could be made, so the release was not switched: 1 bytes are free";

test("a promotion resumed by a new host asks for the state copies before it promotes", async () => {
  const { adapter, candidate, recover } = resumedPromotion("resumed-copy");
  expect(await recover()).toMatchObject({ phase: "succeeded", terminal: true });
  expect(adapter.calls.filter((call) => /^(copy-state|promote)/.test(call)))
    .toEqual([`copy-state:${candidate.container}`, `promote:${candidate.container}`]);
});

test("a resumed promotion whose copies are refused ends with the reason and never touches the serving release", async () => {
  const { adapter, candidate, previous, recover } = resumedPromotion("resumed-copy-refused");
  adapter.copyFailure = new CandidateBuildRefusal(COPY_REFUSAL, { reason: "candidate-rehearsal", after: "2026-12-01T00:30:00.000Z" });
  expect(await recover()).toMatchObject({ phase: "failed", terminal: true, error: COPY_REFUSAL,
    retryReason: "candidate-rehearsal", retryAfter: "2026-12-01T00:30:00.000Z" });
  expect(adapter.current).toEqual(previous);
  expect(adapter.calls.filter((call) => /^(promote|rollback)/.test(call))).toEqual([]);
  expect(adapter.calls).toContain(`retire:${candidate.container}`);
});

test("a host that dies after recording the refused copy leaves only the cleanup to the next one", async () => {
  const { adapter, candidate, deploymentId, filename, recover } = resumedPromotion("resumed-copy-crash");
  const store = new RuntimeJournal(filename, { now: () => 1_500 });
  store.updateViewerDeployment(deploymentId, { error: COPY_REFUSAL });
  store.close();
  expect(await recover()).toMatchObject({ phase: "failed", terminal: true, error: COPY_REFUSAL });
  expect(adapter.calls.filter((call) => /^(copy-state|promote|rollback|stage-host-successor)/.test(call))).toEqual([]);
  expect(adapter.calls).toContain(`retire:${candidate.container}`);
});

test("a resumed promotion that cannot tell whether the old release is fenced goes through the rollback", async () => {
  const { adapter, candidate, previous, recover } = resumedPromotion("resumed-copy-unknown");
  adapter.copyFailure = new Error("current release target is unreadable");
  expect(await recover()).toMatchObject({ phase: "rolled-back", terminal: true, error: "current release target is unreadable" });
  expect(adapter.current).toEqual(previous);
  expect(adapter.calls.filter((call) => /^(promote|rollback)/.test(call))).toEqual([`rollback:${candidate.container}`]);
});

test("restart recovery finishes rollback from a journaled promotion phase", async () => {
  const filename = journalFile("promotion-recovery");
  const beforeRestart = new RuntimeJournal(filename, { now: () => 1_000 });
  const receipt = beforeRestart.admitViewerDeployment(
    { idempotencyKey: "recover-promotion", requestedRevision: "origin/main", revision: "c".repeat(40) },
    { pid: 91, startIdentity: "91:old" },
  );
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  const previous = release("old", "old");
  const candidate = {
    ...release("c".repeat(40), receipt.deploymentId),
    mcpRuntime: {
      source: "managed" as const,
      revision: "c".repeat(40),
      releaseId: `deploy-${receipt.deploymentId.replaceAll("_", "-")}`,
      artifactDigest: "c".repeat(64),
      stagedAt: "2026-07-23T08:00:00.000Z",
    },
  };
  const previousMcpRuntime = {
    source: "legacy" as const,
    revision: "8".repeat(40),
    releaseId: null,
    artifactDigest: "8".repeat(64),
    stagedAt: null,
  };
  beforeRestart.updateViewerDeployment(receipt.deploymentId, {
    phase: "promoting",
    previous,
    candidate,
    health: [healthy(candidate.endpoint)],
    mcpRuntime: { candidate: candidate.mcpRuntime, previous: previousMcpRuntime, publications: [], health: [] },
  });
  beforeRestart.close();

  const afterRestart = new RuntimeJournal(filename, { now: () => 2_000 });
  const adapter = new FakeDeploymentAdapter();
  adapter.current = previous;
  adapter.promotedHealth = { ...healthy("http://127.0.0.1:8898"), ok: false, detail: "restart probe failed" };
  const coordinator = new ViewerDeploymentCoordinator(
    afterRestart,
    adapter,
    { pid: 92, startIdentity: "92:new" },
    { ownerAlive: () => false },
  );
  await coordinator.recover();
  const status = await coordinator.waitForDeployment(receipt.deploymentId);

  expect(status).toMatchObject({ phase: "rolled-back", terminal: true });
  expect(adapter.current).toEqual(previous);
  expect(adapter.currentMcp).toEqual(previousMcpRuntime);
  expect(status?.mcpRuntime.publications).toMatchObject([
    { action: "activate", source: "managed", revision: candidate.revision, durable: true },
    { action: "restore", ...previousMcpRuntime, durable: true },
  ]);
  expect(adapter.calls).toContain(`promote:${candidate.container}`);
  expect(adapter.calls).toContain(`rollback:${candidate.container}`);
  afterRestart.close();
});

test("staged end-to-end build survives a host restart and a later release rolls back", async () => {
  const filename = journalFile("staged-e2e");
  const firstJournal = new RuntimeJournal(filename, { now: () => 1_000 });
  const adapter = new FakeDeploymentAdapter();
  const firstCoordinator = new ViewerDeploymentCoordinator(firstJournal, adapter, { pid: 71, startIdentity: "71:first" });
  const first = await firstCoordinator.requestViewerDeployment({ idempotencyKey: "staged-first" });
  if (first.state !== "accepted") throw new Error("deployment was not accepted");
  expect((await firstCoordinator.waitForDeployment(first.deploymentId))?.phase).toBe("succeeded");
  const firstRelease = adapter.current;
  firstJournal.close();

  const restartedJournal = new RuntimeJournal(filename, { now: () => 2_000 });
  adapter.promotedHealth = { ...healthy(stableEndpointForTest()), ok: false, detail: "staged post-promotion failure" };
  const restartedCoordinator = new ViewerDeploymentCoordinator(restartedJournal, adapter, { pid: 72, startIdentity: "72:restarted" });
  expect(await restartedCoordinator.recover()).toBeNull();
  const second = await restartedCoordinator.requestViewerDeployment({ idempotencyKey: "staged-second", revision: "d".repeat(40) });
  if (second.state !== "accepted") throw new Error("deployment was not accepted");
  const secondStatus = await restartedCoordinator.waitForDeployment(second.deploymentId);

  expect(secondStatus?.phase).toBe("rolled-back");
  expect(adapter.current).toEqual(firstRelease);
  expect(secondStatus?.health.flatMap((item) => item.assets).every((asset) => asset.status === 200)).toBe(true);
  restartedJournal.close();
});

test("newly promoted Viewer environment requests the next deployment through runtime-host", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-deploy-socket-"));
  sandboxes.push(dir);
  const store = new RuntimeJournal(path.join(dir, "runtime.sqlite"), { now: () => 1_000 });
  const coordinator = new ViewerDeploymentCoordinator(store, new FakeDeploymentAdapter(), { pid: 10, startIdentity: "10:1" });
  const socketPath = path.join(dir, "runtime.sock");
  const server = serveRuntimeHost(socketPath, new RuntimeHost(store, undefined, coordinator));
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const composeService = viewerComposeServiceFromConfig(JSON.stringify({ services: { viewer: {
    build: {}, command: null, entrypoint: null, environment: {}, image: "viewer:compose", network_mode: "host",
    pid: "host", privileged: true, restart: "unless-stopped", user: "1000:1000", volumes: [], working_dir: "/app",
  } } }));
  const args = viewerCandidateDockerArgs(release("current", "current"), composeService, {
    runtimeSocket: socketPath,
  });
  const environment = {} as NodeJS.ProcessEnv;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== "-e") continue;
    const [key, ...value] = args[index + 1]!.split("=");
    environment[key!] = value.join("=");
  }
  const client = runtimeHostClient(environment);
  if (!client) throw new Error("promoted Viewer runtime client is unavailable");

  const receipt = await client.requestViewerDeployment({ idempotencyKey: "socket-deploy" });
  if (receipt.state !== "accepted") throw new Error("deployment was not accepted");
  await coordinator.waitForDeployment(receipt.deploymentId);
  const status = await client.readViewerDeployment(receipt.deploymentId);

  expect(status).toMatchObject({ deploymentId: receipt.deploymentId, phase: "succeeded", terminal: true });
  expect((await client.snapshot()).deployments).toHaveLength(1);
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  store.close();
});

test("Viewer socket admission outlives the ordinary client timeout during delayed revision resolution", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-deploy-socket-timeout-"));
  sandboxes.push(dir);
  const store = new RuntimeJournal(path.join(dir, "runtime.sqlite"), { now: () => 1_000 });
  const adapter = new FakeDeploymentAdapter();
  adapter.resolveGate = new Promise<void>((resolve) => setTimeout(resolve, 30));
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });
  const server = serveRuntimeHost(
    path.join(dir, "runtime.sock"),
    new RuntimeHost(store, undefined, coordinator),
    { defaultTimeoutMs: 10, deploymentTimeoutMs: 100 },
  );
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const client = new UnixRuntimeHostClient(path.join(dir, "runtime.sock"), 10, 100);

  try {
    const receipt = await client.requestViewerDeployment({ idempotencyKey: "delayed-socket-deploy" });
    expect(receipt).toMatchObject({ state: "accepted", replayed: false });
    if (receipt.state === "accepted") await coordinator.waitForDeployment(receipt.deploymentId);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    store.close();
  }
});

test("runtime socket reconciliation bypasses held resolution and reports the durable refusal code", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-deploy-socket-fence-"));
  sandboxes.push(dir);
  const store = new RuntimeJournal(path.join(dir, "runtime.sqlite"));
  const adapter = new FakeDeploymentAdapter();
  const entered = Promise.withResolvers<void>(), held = Promise.withResolvers<void>();
  const resolve = adapter.resolveRevision.bind(adapter);
  adapter.resolveRevision = async value => { entered.resolve(); await held.promise; return resolve(value); };
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });
  const socket = testEndpoint(dir, "runtime");
  const server = serveRuntimeHost(socket, new RuntimeHost(store, undefined, coordinator));
  await new Promise<void>(resolve => server.once("listening", resolve));
  const client = new UnixRuntimeHostClient(socket);
  const request = { revision: "a".repeat(40), idempotencyKey: "socket-fenced-key" };
  const original = client.requestViewerDeployment(request).catch(error => error);
  try {
    await entered.promise;
    await expect(client.requestViewerDeployment({ ...request, reconcileOnly: true })).rejects.toMatchObject({ code: "deploy_not_admitted" });
    held.resolve();
    expect(await original).toMatchObject({ code: "deploy_not_admitted" });
    expect(store.viewerDeploymentByIdempotencyKey(request.idempotencyKey)).toBeNull();
    expect(adapter.calls.some(call => call.startsWith("build:"))).toBe(false);
  } finally {
    held.resolve(); await original;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
});

test("an older runtime protocol rejects reconciliation without receiving a deployment request", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-deploy-old-protocol-"));
  sandboxes.push(dir);
  const store = new RuntimeJournal(path.join(dir, "runtime.sqlite"));
  const adapter = new FakeDeploymentAdapter();
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });
  const host = new RuntimeHost(store, undefined, coordinator), handle = host.handle.bind(host);
  let admissions = 0;
  host.handle = (request, options) => {
    // Replay the earlier receiver: its method switch rejects unknown names,
    // and its deployment parser only forwards the three original fields.
    if (request.method === "viewer-deployment-reconcile") return handle({ ...request, method: "older-unsupported-method" as never }, options);
    if (request.method === "viewer-deployment-request") {
      admissions++;
      return handle({ ...request, params: { revision: request.params?.revision, ref: request.params?.ref, idempotencyKey: request.params?.idempotencyKey } }, options);
    }
    return handle(request, options);
  };
  const socket = testEndpoint(dir, "older-runtime");
  const server = serveRuntimeHost(socket, host);
  await new Promise<void>(resolve => server.once("listening", resolve));
  const client = new UnixRuntimeHostClient(socket);
  const request = { revision: "a".repeat(40), idempotencyKey: "older-runtime-key" };
  try {
    await expect(client.requestViewerDeployment({ ...request, reconcileOnly: true })).rejects.toThrow("unsupported");
    expect(admissions).toBe(0);
    expect(store.viewerDeploymentByIdempotencyKey(request.idempotencyKey)).toBeNull();
    const admitted = await client.requestViewerDeployment(request);
    expect(admitted.state).toBe("accepted");
    await coordinator.waitForDeployment(admitted.deploymentId);
    expect(admissions).toBe(1);
    expect(adapter.calls.filter(call => call.startsWith("build:"))).toHaveLength(1);
  } finally {
    const admitted = store.viewerDeploymentByIdempotencyKey(request.idempotencyKey);
    if (admitted) await coordinator.waitForDeployment(admitted.deploymentId);
    await new Promise<void>(resolve => server.close(() => resolve())); store.close();
  }
});

test("a disconnected deployment remains visible to a read-only key lookup after late admission", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-deploy-late-admission-"));
  sandboxes.push(dir);
  const store = new RuntimeJournal(path.join(dir, "runtime.sqlite"), { now: () => 1_000 });
  const adapter = new FakeDeploymentAdapter();
  let releaseResolution!: () => void;
  adapter.resolveGate = new Promise<void>((resolve) => { releaseResolution = resolve; });
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });
  const socketPath = path.join(dir, "runtime.sock");
  const server = serveRuntimeHost(socketPath, new RuntimeHost(store, undefined, coordinator));
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const client = new UnixRuntimeHostClient(socketPath);
  try {
    const disconnected = net.createConnection(socketPath);
    await new Promise<void>((resolve) => disconnected.once("connect", resolve));
    disconnected.write(JSON.stringify({ id: "lost-reply", method: "viewer-deployment-request", params: { idempotencyKey: "late-admission" } }) + "\n");
    while (!adapter.calls.includes("resolve:origin/main")) await Bun.sleep(1);
    disconnected.destroy();
    const lookup = client.findViewerDeploymentByIdempotencyKey("late-admission");
    let settled = false;
    void lookup.then(() => { settled = true; });
    await Bun.sleep(5);
    expect(settled).toBe(false);
    releaseResolution();
    const accepted = await lookup;
    expect(accepted).toMatchObject({ idempotencyKey: "late-admission" });
    if (accepted) await coordinator.waitForDeployment(accepted.deploymentId);
    expect(await client.findViewerDeploymentByIdempotencyKey("unknown-key")).toBeNull();
    expect(store.listViewerDeployments().deployments).toHaveLength(1);
  } finally {
    releaseResolution();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

test("managed auto retains a disconnected request through late admission and a newer main", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "llv-managed-late-admission-"));
  sandboxes.push(dir);
  const store = new RuntimeJournal(path.join(dir, "runtime.sqlite"), { now: () => Date.now() });
  const adapter = new FakeDeploymentAdapter();
  let releaseResolution!: () => void;
  adapter.resolveGate = new Promise<void>((resolve) => { releaseResolution = resolve; });
  adapter.buildCandidate = async () => { throw new Error("late build failed"); };
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: 10, startIdentity: "10:1" });
  const socketPath = path.join(dir, "runtime.sock");
  const server = serveRuntimeHost(socketPath, new RuntimeHost(store, undefined, coordinator));
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const oldSocket = process.env.LLV_RUNTIME_HOST_SOCKET;
  const oldState = process.env.LLV_STATE_DIR;
  process.env.LLV_RUNTIME_HOST_SOCKET = socketPath;
  process.env.LLV_STATE_DIR = path.join(dir, "state");
  let service: SelfUpdateService | null = null;
  try {
    const a = "a".repeat(40);
    const b = "b".repeat(40);
    const revision = (sha: string): Revision => ({ sha, short: sha.slice(0, 7), version: "1", date: "" });
    const clientKey = "lost-request";
    const key = managedIdempotencyKey(a, clientKey);
    const production = productionDeps();
    fs.mkdirSync(production.dir, { recursive: true });
    writeAuto(path.join(production.dir, "auto.json"), { ...initialAuto(), enabled: true,
      managedPending: { target: revision(a), clientKey, at: new Date().toISOString() } });
    fs.writeFileSync(path.join(production.dir, "state.json"), JSON.stringify({ slice: {
      ...initialCheck(), installed: revision("c".repeat(40)), available: revision(b),
      check: { ...idleCheck(), state: "update-available", relation: "behind", at: new Date().toISOString() },
    }, update: null }));

    const disconnected = net.createConnection(socketPath);
    await new Promise<void>((resolve) => disconnected.once("connect", resolve));
    disconnected.write(JSON.stringify({ id: "lost-reply", method: "viewer-deployment-request",
      params: { revision: a, idempotencyKey: key } }) + "\n");
    while (!adapter.calls.includes(`resolve:${a}`)) await Bun.sleep(1);
    disconnected.destroy();

    let lookupStarted!: () => void;
    const lookupEntered = new Promise<void>((resolve) => { lookupStarted = resolve; });
    const deps = { ...production,
      findDeploymentByIdempotencyKey: (idempotencyKey: string) => {
        lookupStarted();
        return production.findDeploymentByIdempotencyKey(idempotencyKey);
      },
      mode: async () => ({ mode: "managed" as const, reason: null, record: null }),
      releaseTarget: () => ({ revision: "c".repeat(40) }),
      hostHealth: async () => null,
      prepareCheckRepo: async () => dir,
      green: { read: async () => ({ state: "red" as const }) },
      quiet: { runtimeSnapshot: async () => ({ sessions: [] }), pipelines: () => [], presence: () => [], memoryAvailableMb: () => 8_192 },
    } as unknown as ServiceDeps;
    service = new SelfUpdateService(deps);
    const tick = service.autoTick();
    await lookupEntered;
    expect(await Promise.race([tick.then(() => true), Bun.sleep(10).then(() => false)])).toBe(false);
    expect(readAuto(path.join(production.dir, "auto.json")).managedPending?.clientKey).toBe(clientKey);
    expect(store.viewerDeploymentByIdempotencyKey(key)).toBeNull();

    releaseResolution();
    await tick;
    const accepted = store.viewerDeploymentByIdempotencyKey(key);
    expect(accepted).not.toBeNull();
    await coordinator.waitForDeployment(accepted!.deploymentId);
    await service.refreshManaged();
    expect(readAuto(path.join(production.dir, "auto.json"))).toMatchObject({ enabled: false, managedPending: null,
      off: { target: a, reason: "late build failed" } });
    expect(readManagedRecord(path.join(production.dir, "managed.json"))).toMatchObject({ idempotencyKey: key, phase: "failed" });
    expect(store.listViewerDeployments().deployments).toHaveLength(1);
  } finally {
    service?.stop();
    releaseResolution();
    if (oldSocket === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET;
    else process.env.LLV_RUNTIME_HOST_SOCKET = oldSocket;
    if (oldState === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = oldState;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

function stableEndpointForTest(): string {
  return "http://127.0.0.1:8898";
}


test("explicit serving cancellation stays pending until the verifier settles, then rolls back", async () => {
  const filename = journalFile("serving-cancel");
  const store = new RuntimeJournal(filename);
  const adapter = new FakeDeploymentAdapter();
  let releaseProbe!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const joined = new Promise<void>((resolve) => { releaseProbe = resolve; });
  adapter.verifyPromoted = async (_candidate, signal) => {
    entered();
    await joined;
    signal?.throwIfAborted();
    return adapter.promotedHealth;
  };
  const coordinator = new ViewerDeploymentCoordinator(store, adapter, { pid: process.pid, startIdentity: "test" });
  const receipt = await coordinator.requestViewerDeployment({ revision: "a".repeat(40), idempotencyKey: "cancel-serving" });
  await started;
  expect(coordinator.readViewerDeployment(receipt.deploymentId)?.servingProgress).toContain("HTTP rejection pending");
  const socketPath = path.join(path.dirname(filename), "cancel.sock");
  const server = serveRuntimeHost(socketPath, new RuntimeHost(store, undefined, coordinator));
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const previousSocket = process.env.LLV_RUNTIME_HOST_SOCKET;
  process.env.LLV_RUNTIME_HOST_SOCKET = socketPath;
  try {
    const context = { params: Promise.resolve({ deploymentId: receipt.deploymentId }) };
    const denied = await cancelDeploymentRoute(new NextRequest("http://127.0.0.1/api/runtime/deployments/test", { method: "DELETE", headers: { host: "127.0.0.1", origin: "https://example.invalid" } }), context);
    expect(denied.status).toBe(403);
    expect(coordinator.readViewerDeployment(receipt.deploymentId)?.error).toBeNull();
    const response = await cancelDeploymentRoute(new NextRequest("http://127.0.0.1/api/runtime/deployments/test", { method: "DELETE", headers: { host: "127.0.0.1" } }), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ phase: "post-promotion-health", terminal: false, error: "serving verification cancelled by operator" });
  } finally {
    if (previousSocket === undefined) delete process.env.LLV_RUNTIME_HOST_SOCKET;
    else process.env.LLV_RUNTIME_HOST_SOCKET = previousSocket;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  expect(coordinator.cancelViewerDeployment(receipt.deploymentId)?.terminal).toBe(false);
  expect(adapter.calls.some((call) => call.startsWith("rollback:"))).toBe(false);
  releaseProbe();
  const terminal = await coordinator.waitForDeployment(receipt.deploymentId);
  expect(terminal).toMatchObject({ phase: "rolled-back", terminal: true, error: "serving verification cancelled by operator" });
  expect(coordinator.cancelViewerDeployment(receipt.deploymentId)).toEqual(terminal);
  store.close();
});
