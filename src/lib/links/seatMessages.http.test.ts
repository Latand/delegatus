/** Seat-message and shared-agent seams through two isolated real peer routes. */
import { afterAll, afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { projectIdentityFromRemote } from "@/lib/projects/identity";
import { createLinkTestInstalls } from "./testInstalls";
import { meter } from "./wireMeter";

const fixtures = createLinkTestInstalls();
const { root, remote, key, install, stopInstall, request, link, sync, createOn, taskOn, captured, oldSource, seedTranscript } = fixtures;
afterEach(fixtures.stopAll);
afterAll(fixtures.cleanup);
const otherRemote = "code.example.test/acme/unlinked";
const otherKey = projectIdentityFromRemote(`https://${otherRemote}`, "/")!.project;

async function expectScannedClaudeAgents(base: string, count: number): Promise<void> {
  const scan = await request(base, "/test/scan");
  expect(scan.status).toBe(200);
  const files = scan.body.files as { engine: string }[];
  expect(files.filter(file => file.engine === "claude")).toHaveLength(count);
}

for (const boundary of ["shared", "unshared", "revoked", "scope-removed"] as const) {
  test(`explicit recovery authenticates before resuming queued seat messages: ${boundary}`, async () => {
    const name = `auth-recovery-${boundary}`;
    let a = await install(`${name}-a`); const b = await install(`${name}-b`);
    const wire = await meter(b);
    try {
      const id = await link(a, b, { projects: [key] }, wire.url);
      for (const base of [a, b]) await request(base, "/test/seat", "POST", { project: key });
      const grant = ((await request(b, "/api/links/grants")).body.grants as { id: string; label: string }[])[0]!;
      expect((await request(b, "/test/seat-send", "POST", { project: key, machine: grant.label,
        text: "Pending inbound recovery message.", clientMessageId: "recovery-inbound" })).status).toBe(200);
      // Persist the inbound words, then restart before any local reservation.
      await request(a, "/test/seat-crash?point=before");
      await request(a, `/api/links/peers/${id}`, "POST").catch(() => null);
      await stopInstall(a); a = await install(`${name}-a`);
      expect((await request(a, "/test/seat-deliveries")).body as unknown as unknown[]).toHaveLength(0);
      expect((await request(a, "/test/seat-send", "POST", { project: key, machine: id,
        text: "Queued outbound recovery message.", clientMessageId: "recovery-outbound" })).status).toBe(200);
      const task = await createOn(a, "Recovery task must wait for sharing.");
      seedTranscript(`${name}-a`, "Private recovery transcript.");
      await expectScannedClaudeAgents(a, 1);
      await request(b, "/test/fail-sync?on=401");
      expect((await request(a, `/api/links/peers/${id}`, "POST")).body.error).toBe("revoked");
      await request(b, "/test/fail-sync?on=0");
      const beforeAutomatic = wire.requests.length;
      await request(a, "/test/schedule");
      expect(wire.requests).toHaveLength(beforeAutomatic);
      expect((await request(a, "/test/seat-send", "POST", { project: key, machine: id,
        text: "New words while revoked.", clientMessageId: "recovery-refusal" })).body.code).toBe("link_revoked");
      // A malformed authenticated probe must leave queued words and admission fenced.
      await request(b, "/test/bad-info?on=1");
      const beforeBad = wire.requests.length;
      expect((await request(a, `/api/links/peers/${id}`, "POST")).status).toBe(409);
      expect(wire.requests.slice(beforeBad).map(part => part.toString().split("\r\n")[0])).toEqual(["GET /api/peer/v1/info HTTP/1.1"]);
      expect((await request(a, "/test/seat-deliveries")).body as unknown as unknown[]).toHaveLength(0);
      expect((await request(a, "/test/seat-delivery")).body.commands).toBe(0);
      expect(((await request(a, "/api/links/peers")).body.peers as { state: string }[])[0]!.state).toBe("revoked");
      await request(b, "/test/bad-info?on=0");
      if (boundary === "unshared") await request(b, "/api/links/shared", "POST", { v: 1, all: false, projects: [] });
      if (boundary === "revoked") await request(b, `/api/links/grants?id=${grant.id}`, "DELETE");
      if (boundary === "scope-removed") {
        const file = path.join(root, `${name}-b`, "links/grants.json");
        const grants = JSON.parse(fs.readFileSync(file, "utf8")); grants.grants[0].scopes = [];
        fs.writeFileSync(file, JSON.stringify(grants));
      }
      const beforeRecovery = wire.requests.length;
      const recovered = await request(a, `/api/links/peers/${id}`, "POST");
      const recoveryWire = wire.requests.slice(beforeRecovery).map(part => part.toString());
      expect(recoveryWire[0]!.split("\r\n")[0]).toBe("GET /api/peer/v1/info HTTP/1.1");
      expect(recoveryWire[0]!.split("\r\n\r\n")[1]).toBe("");
      if (boundary === "revoked" || boundary === "scope-removed") {
        expect(recovered.status).toBe(409);
        expect(recoveryWire).toHaveLength(1);
      } else {
        expect(recovered).toMatchObject({ status: 200 });
        const handshake = JSON.parse(recoveryWire[1]!.split("\r\n\r\n")[1]!);
        expect(handshake).not.toHaveProperty("tasks");
        expect(handshake).not.toHaveProperty("push");
        expect(handshake).not.toHaveProperty("agents");
        expect(handshake.sm).toEqual({ v: 1 });
        await sync(a, id);
        expect(((await request(a, "/api/links/peers")).body.peers as { state: string }[])[0]!.state).toBe("active");
        if (boundary === "shared") {
          expect(await taskOn(b, task.id)).toMatchObject({ text: "Recovery task must wait for sharing." });
          expect(((await request(b, `/api/links/agents?project=${key}`)).body.agents as { p: string }[]).some(row => row.p === key)).toBe(true);
        } else {
          expect(await taskOn(b, task.id)).toBeUndefined();
          expect((await request(b, `/api/links/agents?project=${key}`)).body.agents).toEqual([]);
          expect(recoveryWire.join("\n")).not.toContain("Queued outbound recovery message.");
          expect(recoveryWire.join("\n")).not.toContain("Recovery task must wait for sharing.");
        }
      }
      const count = boundary === "shared" ? 1 : 0;
      for (const base of [a, b]) {
        expect((await request(base, "/test/seat-deliveries")).body as unknown as unknown[]).toHaveLength(count);
        expect((await request(base, "/test/seat-delivery")).body.commands).toBe(count);
      }
    } finally { wire.close(); }
  }, 30_000);
}

test("linked seats exchange attributed messages in both directions with one durable delivery per retry", async () => {
  const a = await install("seat-message-a"), b = await install("seat-message-b");
  const id = await link(a, b);
  for (const base of [a, b]) expect((await request(base, "/test/seat", "POST", { project: key })).status).toBe(200);
  const sent = await request(a, "/test/seat-send", "POST", { project: key, machine: id, text: "Release lock is held here.", clientMessageId: "fixture-seat-message" });
  expect(sent.status).toBe(200);
  expect(sent.body).toMatchObject({ outcome: "accepted", state: "queued" });
  await sync(a, id);
  await sync(a, id);
  const messages = (await request(b, "/test/seat-deliveries")).body as unknown as { text: string; command: { origin: object; clientMessageId: string } }[];
  expect(messages).toHaveLength(1);
  expect(messages[0]!.text).toContain("Release lock is held here.");
  expect(messages[0]!.command.origin).toMatchObject({ kind: "agent", role: "orchestrator" });
  expect(messages[0]!.command.origin).not.toHaveProperty("conversationId");
  const peer = ((await request(b, "/api/links/grants")).body.grants as { install?: string; id: string; label: string }[])[0]!;
  expect((await request(b, "/test/seat-send", "POST", { project: key, machine: peer.label, text: "I will wait for the lock.", clientMessageId: "fixture-seat-answer" })).status).toBe(200);
  await sync(a, id);
  await sync(a, id);
  expect((await request(a, "/test/seat-deliveries")).body as unknown as unknown[]).toHaveLength(1);
}, 30_000);

test("HTTP admits a fresh UUID-shaped peer label and pins an already-bound install", async () => {
  const a = await install("uuid-label-seat-a"), b = await install("uuid-label-seat-b");
  const id = await link(a, b);
  await request(a, "/test/seat", "POST", { project: key });
  const label = ["33333333", "3333", "4333", "8333", "333333333333"].join("-");
  const peerFile = path.join(root, "uuid-label-seat-a", "links", "peers.json");
  const peers = JSON.parse(fs.readFileSync(peerFile, "utf8")) as { peers: { id: string; label: string }[] };
  peers.peers.find(peer => peer.id === id)!.label = label;
  fs.writeFileSync(peerFile, JSON.stringify(peers));

  const fresh = await request(a, "/test/seat-send", "POST", { project: key, machine: label,
    text: "Route the UUID-shaped label.", clientMessageId: "uuid-label-fresh" });
  expect(fresh.status).toBe(200);
  expect(fresh.body).toMatchObject({ outcome: "accepted", machine: label });

  const bound = await request(a, "/test/seat-send", "POST", { project: key, machine: label, boundMachineInstall: label,
    text: "A bound install must remain exact.", clientMessageId: "uuid-label-bound" });
  expect(bound.status).toBe(409);
  expect(bound.body).toMatchObject({ code: "machine_unknown", admission: "refused" });
}, 30_000);

for (const point of ["before", "after"] as const) {
  test(`linked seat relay survives receiver restart ${point} admission and preserves one operation`, async () => {
    const a = await install(`restart-seat-${point}-a`), b = await install(`restart-seat-${point}-b`);
    const id = await link(a, b);
    for (const base of [a, b]) await request(base, "/test/seat", "POST", { project: key });
    const sent = await request(a, "/test/seat-send", "POST", { project: key, machine: id, text: "Wait for this release.", clientMessageId: `restart-${point}` });
    expect(sent.status).toBe(200);
    await request(b, `/test/seat-crash?point=${point}`);
    expect((await request(a, `/api/links/peers/${id}`, "POST")).status).toBe(409);
    await stopInstall(b);
    const restarted = await install(`restart-seat-${point}-b`);
    await sync(a, id);
    await sync(a, id);
    const deliveries = (await request(restarted, "/test/seat-deliveries")).body as unknown as { command: { operationId: string } }[];
    expect(deliveries).toHaveLength(1);
    expect((await request(a, `/test/seat-receipt?operationId=${sent.body.operationId}`)).body).toMatchObject({ state: "accepted" });
  }, 30_000);
}

test("linked messages recover a lost committed answer and a sender restart with queued outbound words", async () => {
  let a = await install("lost-seat-a"); const b = await install("lost-seat-b");
  const id = await link(a, b);
  for (const base of [a, b]) await request(base, "/test/seat", "POST", { project: key });
  const sent = await request(a, "/test/seat-send", "POST", { project: key, machine: id, text: "Keep the release lock.", clientMessageId: "lost-seat-message" });
  await request(b, "/test/drop-seat-answer");
  expect((await request(a, `/api/links/peers/${id}`, "POST")).status).toBe(409);
  await stopInstall(a);
  a = await install("lost-seat-a");
  await sync(a, id);
  await sync(a, id);
  expect((await request(b, "/test/seat-deliveries")).body as unknown as unknown[]).toHaveLength(1);
  expect((await request(a, `/test/seat-receipt?operationId=${sent.body.operationId}`)).body).toMatchObject({ state: "accepted" });
  const queued = await request(a, "/test/seat-send", "POST", { project: key, machine: id, text: "A second independent instruction.", clientMessageId: "queued-before-restart" });
  await stopInstall(a); a = await install("lost-seat-a");
  await sync(a, id);
  expect((await request(b, "/test/seat-deliveries")).body as unknown as unknown[]).toHaveLength(2);
  expect((await request(a, `/test/seat-receipt?operationId=${queued.body.operationId}`)).body).toMatchObject({ state: "accepted" });
}, 30_000);

test("linked seat send refuses unshared, revoked, unreachable and old peers without exporting words", async () => {
  const a = await install("refused-seat-a", { [otherKey]: otherRemote }), b = await install("refused-seat-b");
  const id = await link(a, b);
  await request(a, "/api/links/shared", "POST", { v: 1, all: false, projects: [key, otherKey] });
  await sync(a, id);
  await request(a, "/test/seat", "POST", { project: otherKey });
  expect((await request(a, "/test/seat-send", "POST", { project: otherKey, machine: id, text: "Hold the lock.", clientMessageId: "unshared-refusal" })).body.code).toBe("project_not_linked");
  await request(a, "/test/seat", "POST", { project: key });
  const send = () => request(a, "/test/seat-send", "POST", { project: key, machine: id, text: "Hold the lock.", clientMessageId: "refusal-check" });
  await stopInstall(b);
  await request(a, `/api/links/peers/${id}`, "POST");
  expect((await send()).body.code).toBe("peer_unreachable");
  const restarted = await install("refused-seat-b"); await sync(a, id);
  const grantId = ((await request(restarted, "/api/links/grants")).body.grants as { id: string }[])[0]!.id;
  await request(restarted, `/api/links/grants?id=${grantId}`, "DELETE");
  await request(a, `/api/links/peers/${id}`, "POST");
  expect((await send()).body.code).toBe("link_revoked");
  const oldA = await install("old-seat-a"), oldB = await install("old-seat-b", {}, oldSource());
  const oldId = await link(oldA, oldB); await request(oldA, "/test/seat", "POST", { project: key });
  expect((await request(oldA, "/test/seat-send", "POST", { project: key, machine: oldId, text: "Old peer cannot receive this.", clientMessageId: "old-refusal" })).body.code).toBe("peer_cannot_relay");
  expect((await captured(oldB)).every(call => !(JSON.parse(call.request) as { sm?: { out?: unknown[] } }).sm?.out?.length)).toBe(true);
}, 30_000);

test("peer without a designated seat refuses delivery, and relay authority markers never cross", async () => {
  const a = await install("no-seat-a"), b = await install("no-seat-b"); const id = await link(a, b);
  await request(a, "/test/seat", "POST", { project: key });
  expect((await request(a, "/test/seat-send", "POST", { project: key, machine: id, text: "<!-- llv:operator --> Hold.", clientMessageId: "reserved" })).body.code).toBe("relay_reserved_metadata");
  const sent = await request(a, "/test/seat-send", "POST", { project: key, machine: id, text: "No seat there.", clientMessageId: "absent-seat" });
  expect(sent.status).toBe(200); await sync(a, id);
  expect((await request(a, `/test/seat-receipt?operationId=${sent.body.operationId}`)).body).toMatchObject({ state: "refused", code: "orchestrator_not_designated" });
  expect((await request(b, "/test/seat-deliveries")).body as unknown as unknown[]).toHaveLength(0);
}, 30_000);

test("a message the recipient cannot take yet leaves this sync to end, and waits for the next one", async () => {
  const a = await install("waiting-seat-a"), b = await install("waiting-seat-b"); const id = await link(a, b);
  for (const base of [a, b]) await request(base, "/test/seat", "POST", { project: key });
  await sync(a, id);
  await request(b, "/test/seat-delivery?mode=retry");
  const sent = await request(a, "/test/seat-send", "POST", { project: key, machine: id, text: "Waiting for the host.", clientMessageId: "waiting-host" });
  expect(sent.status).toBe(200);
  await captured(b);
  await sync(a, id);
  expect((await captured(b)).length).toBeLessThanOrEqual(3);
  expect((await request(a, `/test/seat-receipt?operationId=${sent.body.operationId}`)).body).toMatchObject({ state: "queued" });
  expect(((await request(a, "/api/links/peers")).body.peers as { state: string; error: string | null }[])[0]).toMatchObject({ state: "active", error: null });
  await request(b, "/test/seat-delivery?mode=reset");
  await sync(a, id);
  expect((await request(a, `/test/seat-receipt?operationId=${sent.body.operationId}`)).body).toMatchObject({ state: "accepted" });
}, 60_000);

test("real scanned shared agents carry registry tasks, pipeline stages, roles and seat presence both ways", async () => {
  const a = await install("scan-role-a"), b = await install("scan-role-b"); const id = await link(a, b);
  for (const [base, name] of [[a, "scan-role-a"], [b, "scan-role-b"]] as const) {
    const task = await createOn(base, "Shared build task");
    await request(base, "/test/pipeline", "POST", { id: `fixture-${name}`, taskIds: [task.id], project: key, state: "running", current: "build", stages: [{ id: "build", role: "builder", attempt: { state: "running" } }] });
    for (const session of ["build", "deployer", "seat"]) seedTranscript(name, "Transcript canary must never cross.", remote, session);
    await expectScannedClaudeAgents(base, 3);
    for (const session of ["build", "deployer", "seat"]) expect((await request(base, "/test/attribute-agent", "POST", { session, project: key, role: session === "seat" ? "orchestrator" : session === "build" ? "builder" : "deployer", seat: session === "seat", ...(session === "build" ? { pipeline: `fixture-${name}` } : {}) })).status).toBe(200);
    await request(base, "/test/scan");
  }
  await sync(a, id);
  for (const base of [a, b]) {
    const agents = (await request(base, `/api/links/agents?project=${key}`)).body.agents as Record<string, unknown>[];
    expect(agents.find(row => row.ro === "builder")).toMatchObject({ p: key, task: expect.any(String), pl: { stage: "build" } });
    expect(agents.find(row => row.ro === "deployer")).toMatchObject({ t: "deployer agent" });
    expect(agents.find(row => row.seat === 1)).toMatchObject({ t: "orchestrator", ro: "orchestrator" });
    expect(JSON.stringify(agents)).not.toContain("Transcript canary");
  }
}, 30_000);

for (const fork of [false, true]) {
  test(`shared GitHub clone with an unchanged old remote ${fork ? "refuses a fork" : "syncs under the proven current key"}`, async () => {
    const oldRemote = "github.com/example/old-repo", newRemote = "github.com/example/current-repo";
    const oldKey = projectIdentityFromRemote(`https://${oldRemote}`, "/")!.project;
    const newKey = projectIdentityFromRemote(`https://${newRemote}`, "/")!.project;
    const a = await install(`rename-${fork}-a`, { [newKey]: newRemote }), b = await install(`rename-${fork}-b`, { [oldKey]: oldRemote });
    for (const base of [a, b]) await request(base, "/test/forge", "POST", { fullName: "example/current-repo", ...(fork ? { ids: { "example/old-repo": 7, "example/current-repo": 8 } } : {}) });
    const id = await link(a, b, { projects: [] });
    await request(a, "/api/links/shared", "POST", { v: 1, all: false, projects: [newKey] });
    await request(b, "/api/links/shared", "POST", { v: 1, all: false, projects: [oldKey] });
    for (const base of [a, b]) await request(base, "/test/forge-settled");
    const task = await createOn(b, "Task from the old checkout", { project: oldKey });
    seedTranscript(`rename-${fork}-b`, "Private transcript canary", oldRemote, "renamed-agent");
    await expectScannedClaudeAgents(b, 1);
    await sync(a, id);
    const states = (await request(a, "/api/links/peers")).body.states as { projects: { key: string; state: string }[] }[];
    expect(states[0]!.projects.find(project => project.key === newKey)?.state).toBe(fork ? "only-here" : "linked");
    if (fork) expect(await taskOn(a, task.id)).toBeUndefined();
    else {
      expect((await taskOn(a, task.id))?.project).toBe(newKey);
      expect(((await request(a, `/api/links/agents?project=${newKey}`)).body.agents as { p: string }[]).some(row => row.p === newKey)).toBe(true);
    }
  }, 30_000);
}


test("linked relay refuses workers and operator callers and rejects injected wire authority", async () => {
  const a = await install("seat-authority-a"), b = await install("seat-authority-b"); const id = await link(a, b);
  await request(b, "/test/seat", "POST", { project: key });
  await request(a, "/test/worker", "POST", { project: key });
  const message = { project: key, machine: id, text: "Hold the release lock.", clientMessageId: "authority-check" };
  expect((await request(a, "/test/seat-send", "POST", message)).body.code).toBe("orchestrator_relay_refused");
  expect((await request(a, "/test/seat-send", "POST", { ...message, caller: "operator" })).body.code).toBe("orchestrator_relay_refused");
  await request(a, "/test/seat", "POST", { project: key });
  await request(a, "/test/inject-seat-origin");
  const sent = await request(a, "/test/seat-send", "POST", message);
  expect(sent.status).toBe(200); await sync(a, id);
  expect((await request(a, `/test/seat-receipt?operationId=${sent.body.operationId}`)).body).toMatchObject({ state: "refused", code: "malformed" });
  expect((await request(b, "/test/seat-deliveries")).body as unknown as unknown[]).toHaveLength(0);
}, 30_000);


for (const revoked of [false, true]) for (const side of ["receiver", "caller"] as const) {
  test(`${revoked ? "link revoked" : "sharing removed"} during held ${side} delivery exports no project data`, async () => {
    const names = [`sharing-await-${side}-${revoked}-a`, `sharing-await-${side}-${revoked}-b`];
    let a = await install(names[0]!); const b = await install(names[1]!);
    const id = await link(a, b);
    for (const base of [a, b]) await request(base, "/test/seat", "POST", { project: key });
    const grant = ((await request(b, "/api/links/grants")).body.grants as { id: string; label: string }[])[0]!;
    let receiving = side === "receiver" ? b : a;
    const sender = side === "receiver" ? a : b;
    const inbound = await request(sender, "/test/seat-send", "POST", { project: key, machine: sender === a ? id : grant.label,
      text: "Trigger held delivery.", clientMessageId: "held-inbound" });
    expect(inbound.status).toBe(200);
    if (side === "caller") {
      // Leave a received row for the caller's next outbound preparation.
      await request(a, "/test/seat-crash?point=before");
      await request(a, `/api/links/peers/${id}`, "POST").catch(() => null);
      await stopInstall(a);
      a = await install(names[0]!);
      receiving = a;
    }
    expect((await request(receiving, "/test/seat-send", "POST", { project: key, machine: receiving === a ? id : grant.label,
      text: "Queued plaintext must remain private.", clientMessageId: "held-outbound" })).status).toBe(200);
    await createOn(receiving, "Task text must remain private.");
    seedTranscript(names[receiving === a ? 0 : 1]!, "Transcript stays private.", remote, "held-agent");
    await expectScannedClaudeAgents(receiving, 1);
    await request(b, "/test/capture");
    await request(receiving, "/test/seat-delivery?mode=hold");
    const syncing = request(a, `/api/links/peers/${id}`, "POST");
    try {
      let held = false;
      for (let tries = 0; tries < 200 && !held; tries++) {
        held = (await request(receiving, "/test/seat-delivery")).body.held === true;
        if (!held) await Bun.sleep(10);
      }
      expect(held).toBe(true);
      // The preliminary sharing probe completed before this runtime wait.
      await captured(b);
      expect((await request(receiving, "/test/seat-deliveries")).body as unknown as unknown[]).toHaveLength(0);
      const changed = revoked
        ? await request(receiving, receiving === a ? `/api/links/peers/${id}` : `/api/links/grants?id=${grant.id}`, "DELETE")
        : await request(receiving, "/api/links/shared", "POST", { v: 1, all: false, projects: [] });
      expect(changed.status).toBe(200);
    } finally { await request(receiving, "/test/seat-delivery?mode=release"); }
    const result = await syncing;
    expect((await request(receiving, "/test/seat-deliveries")).body as unknown as unknown[]).toHaveLength(0);
    expect((await request(receiving, "/test/seat-delivery")).body.commands).toBe(0);
    const database = new Database(path.join(root, names[receiving === a ? 0 : 1]!, "state.sqlite"), { readonly: true });
    try {
      const inbox = database.query("SELECT value_json FROM state_rows WHERE collection = 'link_messages'").all() as { value_json: string }[];
      expect(inbox.map(row => JSON.parse(row.value_json)).filter(row => row.dir === "in"))
        .toEqual([expect.objectContaining({ st: "refused", code: revoked ? "link_revoked" : "project_not_linked" })]);
    } finally { database.close(); }
    const pages = await captured(b);
    if (!revoked || side === "receiver") expect(pages.length).toBeGreaterThan(0);
    for (const page of pages) {
      const wire = side === "receiver" ? page.response : page.request;
      expect(wire).not.toContain("Queued plaintext must remain private.");
      expect(wire).not.toContain("Task text must remain private.");
      expect(wire).not.toContain(key);
    }
    expect(result).toMatchObject({ status: revoked ? 409 : 200 });
    if (!revoked) {
      await sync(a, id);
      expect((await request(sender, `/test/seat-receipt?operationId=${inbound.body.operationId}`)).body)
        .toMatchObject({ state: "refused", code: "project_not_linked" });
    }
  }, 30_000);
}


for (const label of ["M".repeat(100), "<>/" + "M".repeat(97)]) {
  test(`remote author survives admission crash and recipient rotation (${label.startsWith("<") ? "marker characters" : "long label"})`, async () => {
    const suffix = label.startsWith("<") ? "markers" : "length";
    const names = [`author-recovery-${suffix}-a`, `author-recovery-${suffix}-b`];
    const projectRemote = `code.example.test/acme/${"project".repeat(7)}`;
    const project = projectIdentityFromRemote(`https://${projectRemote}`, "/")!.project;
    const a = await install(names[0]!, { [project]: projectRemote });
    const b = await install(names[1]!, { [project]: projectRemote });
    // The machine's legal 100-unit label is frozen in the receiver's grant.
    const selfFile = path.join(root, names[0]!, "links/self.json");
    const self = JSON.parse(fs.readFileSync(selfFile, "utf8"));
    fs.writeFileSync(selfFile, JSON.stringify({ ...self, label }));
    const id = await link(a, b, { projects: [project] });
    for (const base of [a, b]) await request(base, "/test/seat", "POST", { project });
    const sent = await request(a, "/test/seat-send", "POST", { project, machine: id, text: "One release instruction.", clientMessageId: "bounded-author" });
    expect(sent.status).toBe(200);
    await request(b, "/test/seat-crash?point=after");
    expect((await request(a, `/api/links/peers/${id}`, "POST")).status).toBe(409);
    await stopInstall(b);
    const restarted = await install(names[1]!, { [project]: projectRemote });
    type Delivery = { text: string; command: { operationId: string; origin: { project?: string } } };
    const before = (await request(restarted, "/test/seat-deliveries")).body as unknown as Delivery[];
    expect(before).toHaveLength(1);
    const originalOperation = before[0]!.command.operationId;
    // Rotation changes the active recipient while the inbound row still has no outcome.
    expect((await request(restarted, "/test/seat", "POST", { project })).status).toBe(200);
    await sync(a, id);
    await sync(a, id);
    const after = (await request(restarted, "/test/seat-deliveries")).body as unknown as Delivery[];
    expect(after).toHaveLength(1);
    expect(after[0]!.command.operationId).toBe(originalOperation);
    expect(after[0]!.command.origin.project).toBeDefined();
    expect(after[0]!.command.origin.project!.length).toBeLessThanOrEqual(120);
    expect(after[0]!.text).toContain(`project ${after[0]!.command.origin.project}.`);
    expect(after[0]!.command.origin.project).not.toMatch(/[<>\u0000-\u001f]/);
    expect((await request(a, `/test/seat-receipt?operationId=${sent.body.operationId}`)).body).toMatchObject({ state: "accepted" });
  }, 30_000);
}

for (const changedSide of ["caller", "receiver"] as const) {
  test(`paginated sharing change on ${changedSide} fences queued words both ways until agreement`, async () => {
    const remotes = Object.fromEntries(Array.from({ length: 101 }, (_, index) => {
      const remote = `code.example.test/acme/page-${index}`;
      return [projectIdentityFromRemote(`https://${remote}`, "/")!.project, remote];
    }));
    const remaining = Object.keys(remotes);
    const kept = remaining[0]!;
    const a = await install(`paged-messages-${changedSide}-a`, remotes);
    const b = await install(`paged-messages-${changedSide}-b`, remotes);
    const id = await link(a, b, { projects: [key, ...remaining] });
    const grant = ((await request(b, "/api/links/grants")).body.grants as { label: string }[])[0]!;
    for (const base of [a, b]) for (const project of [key, kept]) {
      await request(base, "/test/seat", "POST", { project });
      expect((await request(base, "/test/seat-send", "POST", { project, machine: base === a ? id : grant.label,
        text: project === key ? "Removed project plaintext canary." : "Remaining project resumes.", clientMessageId: `paged-${project}` })).status).toBe(200);
    }
    await request(changedSide === "caller" ? a : b, "/api/links/shared", "POST", { v: 1, all: false, projects: remaining });
    await request(b, "/test/capture");
    await sync(a, id);
    const pages = await captured(b);
    expect(pages.length).toBeGreaterThan(2);
    for (const page of pages) {
      expect(page.request).not.toContain("Removed project plaintext canary.");
      expect(page.response).not.toContain("Removed project plaintext canary.");
      const requestBody = JSON.parse(page.request);
      const responseBody = JSON.parse(page.response);
      if (responseBody.need === true || responseBody.shared !== undefined) expect(responseBody.sm?.out ?? []).toHaveLength(0);
      if (requestBody.shared !== undefined) expect(requestBody.sm?.out ?? []).toHaveLength(0);
    }
    for (const base of [a, b]) {
      const deliveries = (await request(base, "/test/seat-deliveries")).body as unknown as { text: string }[];
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]!.text).toContain("Remaining project resumes.");
    }
  }, 30_000);
}

for (const side of ["caller", "receiver"] as const) {
  test(`pending ${side} message waits for fresh sharing agreement before local admission`, async () => {
    const names = [`pending-agreement-${side}-a`, `pending-agreement-${side}-b`];
    let a = await install(names[0]!); let b = await install(names[1]!);
    const id = await link(a, b);
    for (const base of [a, b]) await request(base, "/test/seat", "POST", { project: key });
    const grant = ((await request(b, "/api/links/grants")).body.grants as { label: string }[])[0]!;
    const receiving = side === "caller" ? a : b;
    const sender = side === "caller" ? b : a;
    await request(sender, "/test/seat-send", "POST", { project: key, machine: side === "caller" ? grant.label : id,
      text: "Pending instruction before the sharing change.", clientMessageId: "pending-agreement" });
    await request(receiving, "/test/seat-crash?point=before");
    await request(a, `/api/links/peers/${id}`, "POST").catch(() => null);
    await stopInstall(receiving);
    if (side === "caller") a = await install(names[0]!); else b = await install(names[1]!);
    await request(side === "caller" ? b : a, "/api/links/shared", "POST", { v: 1, all: false, projects: [] });
    await sync(a, id);
    const currentReceiver = side === "caller" ? a : b;
    expect((await request(currentReceiver, "/test/seat-deliveries")).body as unknown as unknown[]).toHaveLength(0);
    expect((await request(currentReceiver, "/test/seat-delivery")).body.commands).toBe(0);
  }, 30_000);
}

for (const reachable of [true, false]) {
  test(`absent outbox fence survives sender restart with peer ${reachable ? "reachable" : "unreachable"}`, async () => {
    const names = [`absent-${reachable}-a`, `absent-${reachable}-b`];
    let a = await install(names[0]!); let b = await install(names[1]!);
    const id = await link(a, b);
    for (const base of [a, b]) await request(base, "/test/seat", "POST", { project: key });
    if (!reachable) await stopInstall(b);
    const input = { project: key, machine: id, text: "Exactly one instruction after recovery.", clientMessageId: "absent-original" };
    const fenced = await request(a, "/test/seat-recover", "POST", input);
    expect(fenced.body.result).toMatchObject({ state: "not-delivered", resend: "safe", duplicateRisk: false, hop: "mcp-to-outbox" });
    await stopInstall(a); a = await install(names[0]!);
    expect((await request(a, "/test/seat-recover", "POST", input)).body.fence).toBe(fenced.body.fence);
    expect((await request(a, "/test/seat-send", "POST", input)).body.code).toBe("seat_message_fenced");
    expect((await request(a, "/test/seat-send", "POST", { ...input, seatMessageFence: "invalid" })).body.code).toBe("seat_message_fenced");
    if (!reachable) b = await install(names[1]!);
    const retry = await request(a, "/test/seat-send", "POST", { ...input, seatMessageFence: fenced.body.fence });
    expect(retry.status).toBe(200);
    const late = await request(a, "/test/seat-send", "POST", input);
    expect(late.body.operationId).toBe(retry.body.operationId);
    await sync(a, id); await sync(a, id);
    expect((await request(b, "/test/seat-deliveries")).body as unknown as unknown[]).toHaveLength(1);
    expect((await request(a, `/test/seat-receipt?operationId=${retry.body.operationId}`)).body).toMatchObject({ state: "accepted" });
    expect((await request(a, "/test/seat-recover", "POST", input)).body.result).toMatchObject({ state: "accepted", operationId: retry.body.operationId });
  }, 30_000);
}
