import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { SecretCallerWorld } from "./caller";
import { deliverSecretOutcome, kickSecretOutcome, secretOutcomeText, sweepSecretRequests, type SecretOutcomePorts, type SecretOutcomeSend } from "./outcome";
import { createSecretRequest, findSecretRequestRecord, updateSecretRequest } from "./store";
import type { SecretRequester, SecretRequestRecord } from "./types";
import { declineSecretRequest, withdrawSecretRequest, writeSecretRequest } from "./write";

/* docs/design/secure-secret-input.md §4.4 and §7.1: the outcome message and
   the hourly sweep. Clocks and ids are fixed; sends go to a recording port. */

const NOW = Date.UTC(2026, 10, 26, 10);
const envKeys = ["LLV_STATE_DIR", "LLV_SECRET_ROOTS", "LLV_STAGING"] as const;
let restore: (string | undefined)[];
let restoreClock: () => void;
let root: string;
let project: string;
let now = NOW;

const seatRequester: SecretRequester = { conversationId: "seat", role: "orchestrator", title: "Seat", engine: "codex", model: null, seat: { conversationId: "seat", title: "Seat" } };
const stageRequester: SecretRequester = { ...seatRequester, conversationId: "stage", role: "stage", title: "Stage",
  stage: { pipelineId: "pipeline", stageId: "build", taskId: null } };
let liveStage = true;
const world: SecretCallerWorld = {
  conversation: id => ["seat", "stage", "worker"].includes(id) ? { project: "project", role: null, title: id, engine: "codex", model: null } : null,
  stages: id => id === "stage" && liveStage ? [{ pipelineId: "pipeline", stageId: "build", taskId: null, source: "seat", project: "project" }] : [],
  seat: key => key === "project" ? "seat" : null,
  canonical: key => key,
};

function recordingPorts(answers: Partial<Record<string, SecretOutcomeSend["state"]>> = {}) {
  const sent: { conversationId: string; clientMessageId: string; text: string }[] = [];
  const recovered: string[] = [];
  let recovery: SecretOutcomeSend | { state: "absent" } = { state: "absent" };
  const ports: SecretOutcomePorts = {
    now: () => now,
    world: () => world,
    async send(message) {
      sent.push(message);
      return { state: answers[message.conversationId] ?? "sent", operationId: `op-${sent.length}` };
    },
    async recover({ clientMessageId }) { recovered.push(clientMessageId); return recovery; },
  };
  return { ports, sent, recovered, recoverAs: (value: typeof recovery) => { recovery = value; } };
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "secret-outcome-")));
  project = path.join(root, "project");
  fs.mkdirSync(project);
  restore = envKeys.map(key => process.env[key]);
  process.env.LLV_STATE_DIR = path.join(root, "state");
  process.env.LLV_SECRET_ROOTS = project;
  delete process.env.LLV_STAGING;
  now = NOW;
  liveStage = true;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  restoreClock = () => clock.mockRestore();
});

afterEach(() => {
  restoreClock();
  envKeys.forEach((key, index) => {
    if (restore[index] === undefined) delete process.env[key];
    else process.env[key] = restore[index];
  });
  fs.rmSync(root, { recursive: true, force: true });
});

const ask = (name: string, requester = seatRequester, extra: { purpose?: string; expiresInMinutes?: number; env?: string } = {}) =>
  createSecretRequest({ project: "project", requester }, {
    clientRequestId: name, purpose: extra.purpose ?? `Purpose ${name}`, expiresInMinutes: extra.expiresInMinutes ?? 60,
    destination: extra.env ? { kind: "env", path: path.join(project, ".env"), key: extra.env } : { kind: "file", path: path.join(project, name) },
  }, now);

test("each terminal state composes its fixed text from record fields; a withdrawal and open states owe none", async () => {
  const long = "p".repeat(90);
  const entered = await ask("entered", seatRequester, { purpose: long, env: "SERVICE_TOKEN" });
  const saved = await writeSecretRequest(entered.id, entered.destinationRevision, new TextEncoder().encode("fixture-value"));
  expect(secretOutcomeText(saved)).toBe(`Secret request #secret-${entered.id.slice(3, 11)} ("${"p".repeat(80)}…"): saved to ${path.join(project, ".env")} `
    + "(added SERVICE_TOKEN, mode 600), 13 characters. You were not shown the value; do not print, copy or commit the file.");
  const declined = await declineSecretRequest((await ask("declined")).id, "operator", () => {});
  expect(secretOutcomeText(declined)).toBe(`Secret request #secret-${declined.id.slice(3, 11)} ("Purpose declined"): declined by the operator; nothing was written.`);
  const withdrawn = await withdrawSecretRequest((await ask("withdrawn")).id, "seat");
  expect(secretOutcomeText(withdrawn)).toBeNull();
  const pending = await ask("pending", seatRequester, { expiresInMinutes: 5 });
  expect(secretOutcomeText(pending)).toBeNull();
  now = NOW + 5 * 60_000;
  const { ports, sent } = recordingPorts();
  expect((await sweepSecretRequests(ports)).expired).toEqual([pending.id]);
  expect(secretOutcomeText(findSecretRequestRecord(pending.id)!)).toBe(
    `Secret request #secret-${pending.id.slice(3, 11)} ("Purpose pending"): expired at 2026-11-26T10:05:00.000Z without an answer; nothing was written.`);
  /* The sweep sent the three owed messages, under deterministic keys, and nothing for the withdrawal. */
  expect(sent.map(item => item.clientMessageId).sort()).toEqual([
    `secret-request:${declined.id}:cancelled`, `secret-request:${entered.id}:entered`, `secret-request:${pending.id}:expired`,
  ].sort());
  expect(sent.every(item => !item.text.includes("fixture-value"))).toBe(true);
});

test("a send journaled before a stop is recovered from the ledger and never sent twice", async () => {
  const declined = await declineSecretRequest((await ask("journaled")).id, "operator", () => {});
  const key = `secret-request:${declined.id}:cancelled`;
  await updateSecretRequest(declined.id, row => ({ ...row, outcome: { key, conversationId: "seat", attempts: 1, state: "sending", at: NOW } }));
  const delivered = recordingPorts();
  delivered.recoverAs({ state: "sent", operationId: "op-original" });
  await deliverSecretOutcome(declined.id, delivered.ports);
  expect(delivered.sent).toEqual([]);
  expect(findSecretRequestRecord(declined.id)?.outcome).toMatchObject({ state: "sent", attempts: 1, operationId: "op-original" });

  /* Absent from the ledger: the journaled send never reached admission, so it is sent once. */
  const second = await declineSecretRequest((await ask("unsent")).id, "operator", () => {});
  await updateSecretRequest(second.id, row => ({ ...row, outcome: { key: `secret-request:${second.id}:cancelled`, conversationId: "seat", attempts: 1, state: "sending", at: NOW } }));
  const retried = recordingPorts();
  await deliverSecretOutcome(second.id, retried.ports);
  expect(retried.sent).toHaveLength(1);
  expect(findSecretRequestRecord(second.id)?.outcome).toMatchObject({ state: "sent", attempts: 2 });

  /* An admitted send whose ledger record is gone is uncertain and never resent. */
  const third = await declineSecretRequest((await ask("vanished")).id, "operator", () => {});
  await updateSecretRequest(third.id, row => ({ ...row, outcome: { key: `secret-request:${third.id}:cancelled`, conversationId: "seat", attempts: 1, state: "pending", at: NOW, operationId: "op-x" } }));
  const vanished = recordingPorts();
  await deliverSecretOutcome(third.id, vanished.ports);
  await deliverSecretOutcome(third.id, vanished.ports);
  expect(vanished.sent).toEqual([]);
  expect(findSecretRequestRecord(third.id)?.outcome).toMatchObject({ state: "uncertain" });
});

test("a settled stage's outcome goes to the seat; a refused asker falls back to the seat; three failures end it", async () => {
  liveStage = false;
  const fromStage = await declineSecretRequest((await ask("stage", stageRequester)).id, "operator", () => {});
  const toSeat = recordingPorts();
  await deliverSecretOutcome(fromStage.id, toSeat.ports);
  expect(toSeat.sent.map(item => item.conversationId)).toEqual(["seat"]);

  liveStage = true;
  const refused = await declineSecretRequest((await ask("refused", { ...stageRequester, conversationId: "stage" })).id, "operator", () => {});
  const fallback = recordingPorts({ stage: "refused" });
  await deliverSecretOutcome(refused.id, fallback.ports);
  expect(fallback.sent.map(item => item.conversationId)).toEqual(["stage", "seat"]);
  expect(findSecretRequestRecord(refused.id)?.outcome).toMatchObject({ state: "sent", conversationId: "seat", attempts: 2 });

  const failing = await declineSecretRequest((await ask("failing")).id, "operator", () => {});
  const broken = recordingPorts({ seat: "failed" });
  for (let pass = 0; pass < 5; pass++) await deliverSecretOutcome(failing.id, broken.ports);
  expect(broken.sent).toHaveLength(3);
  expect(findSecretRequestRecord(failing.id)?.outcome).toMatchObject({ state: "failed", attempts: 3 });
});

test("the attempt budget is on the record: a fresh process neither resends a sent outcome nor exceeds three attempts", async () => {
  const sentOne = await declineSecretRequest((await ask("restart-sent")).id, "operator", () => {});
  await deliverSecretOutcome(sentOne.id, recordingPorts().ports);
  const spent = await declineSecretRequest((await ask("restart-spent")).id, "operator", () => {});
  await updateSecretRequest(spent.id, row => ({ ...row, outcome: { key: `secret-request:${spent.id}:cancelled`, conversationId: "seat", attempts: 3, state: "retry", at: NOW } }));
  const script = path.join(root, "restart.ts");
  const log = path.join(root, "sends.json");
  fs.writeFileSync(script, `
    const { deliverSecretOutcome } = await import(${JSON.stringify(path.join(import.meta.dir, "outcome.ts"))});
    const sent = [];
    const world = { conversation: () => ({ project: "project", role: null, title: null, engine: "codex", model: null }), stages: () => [], seat: () => "seat", canonical: key => key };
    const ports = { now: () => ${NOW}, world: () => world, send: async message => { sent.push(message.clientMessageId); return { state: "sent" }; }, recover: async () => ({ state: "absent" }) };
    for (const id of ${JSON.stringify([sentOne.id, spent.id])}) await deliverSecretOutcome(id, ports);
    await Bun.write(${JSON.stringify(log)}, JSON.stringify(sent));
  `);
  const child = Bun.spawnSync([process.execPath, script], { env: { ...process.env, LLV_STATE_DIR: process.env.LLV_STATE_DIR! }, stderr: "pipe" });
  expect(child.exitCode, child.stderr.toString()).toBe(0);
  expect(JSON.parse(fs.readFileSync(log, "utf8"))).toEqual([]);
  expect(findSecretRequestRecord(spent.id)?.outcome).toMatchObject({ state: "failed", attempts: 3 });
  expect(findSecretRequestRecord(sentOne.id)?.outcome).toMatchObject({ state: "sent", attempts: 1 });
});

test("a kick sends nothing in a process that did not start the sweep, and week-old outcomes are not owed", async () => {
  const declined = await declineSecretRequest((await ask("unstarted")).id, "operator", () => {});
  kickSecretOutcome(declined.id);
  await Promise.resolve();
  expect(findSecretRequestRecord(declined.id)?.outcome).toBeUndefined();
  now = NOW + 8 * 24 * 60 * 60_000;
  const { ports, sent } = recordingPorts();
  expect(await sweepSecretRequests(ports)).toEqual({ expired: [], delivered: [] });
  expect(sent).toEqual([]);
  expect((findSecretRequestRecord(declined.id) as SecretRequestRecord).state).toBe("cancelled");
});
