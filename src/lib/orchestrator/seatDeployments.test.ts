import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-seat-deployments-"));
const previous = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = sandbox;
afterAll(() => {
  if (previous === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const { recordSeatDeployment, SEAT_DEPLOYMENTS_LIMIT, seatDeploymentsFile, seatDeploymentsFor } = await import("./seatDeployments");
const { DEPLOYER_GRANT_TTL_MS } = await import("./deployerGrant");

const SEAT = "conversation_seat_a";
const OTHER = "conversation_seat_b";
async function atFixedTime<T>(iso: string, run: () => Promise<T>): Promise<T> {
  const originalNow = Date.now;
  Date.now = () => Date.parse(iso);
  try { return await run(); }
  finally { Date.now = originalNow; }
}
const row = (deploymentId: string, conversationId = SEAT) => ({
  deploymentId, conversationId, project: "viewer", revision: "a".repeat(40), requestedAt: "2026-09-23T06:00:00.000Z",
});

describe.serial("seat deployment attribution", () => {
test("seat writes yield under contention and recheck authority after admission", async () => {
  const { withFileTransaction } = await import("@/lib/state/fileTransaction");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const holding = withFileTransaction(seatDeploymentsFile(), "fixture lock", async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  let authorized = true;
  const writing = recordSeatDeployment(row("revoked-during-wait"), () => {
    if (!authorized) throw new Error("seat revoked while waiting");
  });
  queueMicrotask(() => { authorized = false; release.resolve(); });
  try { await expect(writing).rejects.toThrow("seat revoked while waiting"); }
  finally { release.resolve(); await holding; }
  expect(seatDeploymentsFor(SEAT).some(record => record.deploymentId === "revoked-during-wait")).toBe(false);
});

test("a seat's deployments are recorded once each and read back per seat (#2063)", async () => {
  await recordSeatDeployment(row("deploy-1"));
  /* A replayed deploy_exact_sha names the same deployment. */
  await recordSeatDeployment(row("deploy-1"));
  await recordSeatDeployment(row("deploy-2", OTHER));
  await recordSeatDeployment(row("deploy-3"));

  expect(seatDeploymentsFor(SEAT).map((record) => record.deploymentId)).toEqual(["deploy-1", "deploy-3"]);
  expect(seatDeploymentsFor(OTHER).map((record) => record.deploymentId)).toEqual(["deploy-2"]);
  expect(seatDeploymentsFor("conversation_nobody")).toEqual([]);
});

test("a joined deployment retains every request key for original-key replay", async () => {
  await recordSeatDeployment({ ...row("joined-deploy"), idempotencyKey: "first-key" });
  await recordSeatDeployment({ ...row("joined-deploy"), idempotencyKey: "joined-key" });

  expect(seatDeploymentsFor(SEAT).find(record => record.deploymentId === "joined-deploy"))
    .toMatchObject({ idempotencyKeys: ["first-key", "joined-key"] });
});

test("the record is bounded, oldest first out, and an unreadable file reads as none (#2063)", async () => {
  for (let index = 0; index < SEAT_DEPLOYMENTS_LIMIT + 5; index += 1) await recordSeatDeployment(row(`bulk-${index}`));
  const kept = seatDeploymentsFor(SEAT).map((record) => record.deploymentId);
  expect(kept).toHaveLength(SEAT_DEPLOYMENTS_LIMIT);
  expect(kept.at(-1)).toBe(`bulk-${SEAT_DEPLOYMENTS_LIMIT + 4}`);
  expect(kept).not.toContain("deploy-1");

  fs.writeFileSync(seatDeploymentsFile(), "{ torn");
  expect(seatDeploymentsFor(SEAT)).toEqual([]);
  await recordSeatDeployment(row("after-tear"));
  expect(seatDeploymentsFor(SEAT).map((record) => record.deploymentId)).toEqual(["after-tear"]);
});


test("a pending key stays bound to its authorized seat and revision until acceptance (#2346)", async () => {
  const { beginSeatDeployment, recoverSeatDeploymentRequests } = await import("./seatDeployments");
  const request = { conversationId: SEAT, project: "viewer", revision: "d".repeat(40),
    requestedAt: "2026-10-09T00:00:00Z", idempotencyKey: "pending-key" };
  await beginSeatDeployment(request);
  await beginSeatDeployment(request);
  await expect(beginSeatDeployment({ ...request, conversationId: OTHER })).rejects.toThrow("already attributed");
  await expect(beginSeatDeployment({ ...request, revision: "e".repeat(40) })).rejects.toThrow("already attributed");
  await recoverSeatDeploymentRequests(SEAT, async key => ({ idempotencyKey: key, requestedRevision: request.revision,
    revision: request.revision, deploymentId: "accepted-pending" }) as never);
  expect(seatDeploymentsFor(SEAT).filter(row => row.deploymentId === "accepted-pending")).toHaveLength(1);
  await expect(recordSeatDeployment({ ...row("accepted-pending", OTHER) })).rejects.toThrow("another seat");
  expect(seatDeploymentsFor(OTHER)).toEqual([]);
  await recoverSeatDeploymentRequests(SEAT, async () => { throw new Error("resolved requests need no lookup"); });
  expect(seatDeploymentsFor(SEAT).filter(row => row.deploymentId === "accepted-pending")).toHaveLength(1);
});

test("a retired deployer request cannot consume the seat pending limit", async () => {
  await atFixedTime("2026-11-28T12:00:00.000Z", async () => {
    const { beginSeatDeployment } = await import("./seatDeployments");
    fs.writeFileSync(seatDeploymentsFile(), JSON.stringify({ schemaVersion: 1, deployments: [], pending: [] }));
    const requestedAt = new Date(Date.now()).toISOString();
    const deployerRequest = {
      conversationId: "conversation_deployer", project: "viewer", revision: "f".repeat(40),
      requestedAt, idempotencyKey: "retired-deployer-key",
      launchId: "launch_retired", grantedBy: { kind: "seat", conversationId: SEAT } as const,
    };

    // The uncertain request survived the launch's retirement without a route
    // admission record. It remains durable, but is outside the seat's quota.
    await beginSeatDeployment(deployerRequest);
    for (let index = 0; index < SEAT_DEPLOYMENTS_LIMIT; index += 1) {
      await beginSeatDeployment({ conversationId: SEAT, project: "viewer", revision: "a".repeat(40),
        requestedAt, idempotencyKey: `seat-pending-${index}` });
    }

    const file = JSON.parse(fs.readFileSync(seatDeploymentsFile(), "utf8")) as {
      pending: { idempotencyKey: string; launchId?: string }[];
    };
    expect(file.pending).toHaveLength(SEAT_DEPLOYMENTS_LIMIT + 1);
    expect(file.pending.find(row => row.idempotencyKey === deployerRequest.idempotencyKey)?.launchId).toBe("launch_retired");
    await expect(beginSeatDeployment({ conversationId: SEAT, project: "viewer", revision: "a".repeat(40),
      requestedAt, idempotencyKey: "seat-pending-over-limit" }))
      .rejects.toThrow("pending seat deployment attribution is full");
  });
});

test("expired deployer pending rows are pruned and do not consume the seat limit", async () => {
  await atFixedTime("2026-11-28T12:00:00.000Z", async () => {
    const { beginSeatDeployment } = await import("./seatDeployments");
    const now = Date.now();
    const expired = { conversationId: "conversation_deployer", project: "viewer", revision: "f".repeat(40),
      requestedAt: new Date(now - DEPLOYER_GRANT_TTL_MS).toISOString(), idempotencyKey: "expired-deployer-key",
      launchId: "launch_expired", grantedBy: { kind: "seat", conversationId: SEAT } as const };
    fs.writeFileSync(seatDeploymentsFile(), JSON.stringify({ schemaVersion: 1, deployments: [], pending: [expired] }));

    for (let index = 0; index < SEAT_DEPLOYMENTS_LIMIT; index += 1) {
      await beginSeatDeployment({ conversationId: SEAT, project: "viewer", revision: "a".repeat(40),
        requestedAt: new Date(now).toISOString(), idempotencyKey: `seat-pending-${index}` });
    }
    const file = JSON.parse(fs.readFileSync(seatDeploymentsFile(), "utf8")) as {
      pending: { idempotencyKey: string; launchId?: string }[];
    };
    expect(file.pending).toHaveLength(SEAT_DEPLOYMENTS_LIMIT);
    expect(file.pending.some(row => row.idempotencyKey === expired.idempotencyKey)).toBe(false);
    await expect(beginSeatDeployment({ conversationId: SEAT, project: "viewer", revision: "a".repeat(40),
      requestedAt: new Date(now).toISOString(), idempotencyKey: "seat-pending-over-limit" }))
      .rejects.toThrow("pending seat deployment attribution is full");
  });
});

test("live deployer pending rows have an independent bound", async () => {
  await atFixedTime("2026-11-28T12:00:00.000Z", async () => {
    const { beginSeatDeployment } = await import("./seatDeployments");
    const now = new Date(Date.now()).toISOString();
    for (let index = 0; index < SEAT_DEPLOYMENTS_LIMIT; index += 1) {
      await beginSeatDeployment({ conversationId: "conversation_deployer", project: "viewer", revision: "f".repeat(40),
        requestedAt: now, idempotencyKey: `deployer-pending-${index}`, launchId: "launch_live",
        grantedBy: { kind: "seat", conversationId: SEAT } as const });
    }
    await expect(beginSeatDeployment({ conversationId: "conversation_deployer", project: "viewer", revision: "f".repeat(40),
      requestedAt: now, idempotencyKey: "deployer-pending-over-limit", launchId: "launch_live",
      grantedBy: { kind: "seat", conversationId: SEAT } as const }))
      .rejects.toThrow("pending deployer deployment attribution is full");
  });
});
});
