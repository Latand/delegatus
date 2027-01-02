/** Direct Legatus interoperability, queue capacity and rollback with real peers. */
import { afterAll, afterEach, expect, test } from "bun:test";
import { createLegatusTestInstalls } from "./testInstalls";

const fixtures = createLegatusTestInstalls();
const { key, install, stopInstall, request, sync, createOn, taskOn, captured, oldSource, legatusPair, linkedDeliveries, receiptFor } = fixtures;
afterEach(fixtures.stopAll);
afterAll(fixtures.cleanup);

for (const old of ["client", "server"] as const) test("direct Legatus negotiates with a d4f39325 " + old, async () => {
  const { a, b, id, designate, send, first } = await legatusPair("version-" + old, old);
  const current = old === "client" ? b : a;
  await designate(current);
  const refused = await send(current, "old");
  expect(refused.body.error).toMatch(/update Delegatus/i);
  const tasks = [];
  for (const base of [a, b]) {
    await request(base, "/test/seat", "POST", { project: key });
    tasks.push(await createOn(base, "Shared " + tasks.length));
    expect((await request(base, "/test/seat-send", "POST", { project: key, machine: base === a ? id : first.installId,
      clientMessageId: "seat", text: "Shared seat message" })).status).toBe(200);
  }
  await sync(a, id);
  await sync(a, id);
  expect(await taskOn(a, tasks[1]!.id)).toMatchObject({ text: "Shared 1" });
  expect(await taskOn(b, tasks[0]!.id)).toMatchObject({ text: "Shared 0" });
  for (const base of [a, b]) expect(await linkedDeliveries(base)).toMatchObject([{ command: { origin: { linkedSeat: { project: key } } } }]);
}, 30_000);

for (const reverse of [false, true]) for (const escaped of [false, true]) {
  test(`retrying Legatus leaves room for project traffic, reply=${reverse}, byte limit=${escaped}`, async () => {
    const { a, b, id, first, second, designate, send } = await legatusPair(`pages-${reverse}-${escaped}`, "shared");
    const [sender, receiver] = reverse ? [b, a] : [a, b];
    for (const base of [a, b]) {
      await designate(base);
      await request(base, "/test/seat", "POST", { project: key });
    }
    await sync(a, id);
    await request(receiver, "/test/seat-delivery?mode=retry-legatus");
    const backlog = [];
    const count = escaped ? 4 : 10;
    for (let i = 0; i < count; i++) {
      const sent = await send(sender, "waiting-" + i, { text: (escaped ? "\u0001".repeat(7900) : "") + "Wait " + i });
      expect(sent.status).toBe(200);
      backlog.push(sent);
    }
    const project = await request(sender, "/test/seat-send", "POST", { project: key, machine: (reverse ? first : second).installId,
      clientMessageId: "independent", text: "Project traffic" });
    expect(project.status).toBe(200);
    const task = await createOn(sender, "Board progress");
    await captured(b);
    await sync(a, id);
    const calls = await captured(b);
    expect(calls.length).toBeLessThanOrEqual(5);
    const pages = calls.map(call => JSON.parse(reverse ? call.response : call.request).sm?.out as { id: string }[] | undefined)
      .filter(page => page !== undefined);
    expect(pages.map(page => page.length)).toEqual(escaped ? [3, 2] : [10, 1]);
    const expectedIds = [...backlog, project].map(({ body }) => {
      if (typeof body.operationId !== "string") throw new Error("Missing seat operation ID");
      return body.operationId;
    });
    expect(pages.flat().map(row => "seatmsg_" + row.id).sort()).toEqual(expectedIds.sort());
    expect(await taskOn(receiver, task.id)).toMatchObject({ text: "Board progress" });
    expect(await receiptFor(sender, project)).toMatchObject({ state: "accepted" });
    expect(await linkedDeliveries(receiver)).toMatchObject([{ command: { origin: { linkedSeat: { project: key } } } }]);
    for (const sent of backlog) expect((await receiptFor(sender, sent)).state).toBe("queued");
    await request(receiver, "/test/seat-delivery?mode=reset");
    await sync(a, id);
    await sync(a, id);
    for (const sent of backlog) expect((await receiptFor(sender, sent)).state).toBe("accepted");
    const deliveries = await linkedDeliveries(receiver);
    expect(deliveries).toHaveLength(count + 1);
    for (let i = 0; i < count; i++) expect(deliveries.filter(row => row.text.endsWith("Wait " + i))).toHaveLength(1);
  }, 60_000);
}

test("a lost Legatus acknowledgement stays uncertain across a peer downgrade and restart", async () => {
  const { a, b, id, left, right, designate, send } = await legatusPair("lost-direct");
  await designate(a);
  await designate(b);
  const sent = await send(a, "lost-answer");
  await request(b, "/test/drop-seat-answer");
  expect((await request(a, "/api/links/peers/" + id, "POST")).status).toBe(409);
  const arrived = await linkedDeliveries(b);
  expect(arrived).toHaveLength(1);
  for (const source of [oldSource("d4f39325"), process.cwd()]) {
    await stopInstall(b);
    expect(await install(right, {}, source)).toBe(b);
    await sync(a, id);
    expect(await receiptFor(a, sent)).toMatchObject({ state: "unknown", duplicateRisk: true, reason: expect.stringMatching(/verify delivery/i) });
    expect(await linkedDeliveries(b)).toHaveLength(1);
    expect((await captured(b)).every(page => !JSON.parse(page.request).sm?.out)).toBe(true);
    await stopInstall(a);
    expect(await install(left)).toBe(a);
    expect((await receiptFor(a, sent)).state).toBe("unknown");
  }
  expect(await linkedDeliveries(b)).toEqual(arrived);
}, 60_000);

for (const old of ["client", "server"] as const) test("a full direct outbox releases project capacity after rollback of the " + old, async () => {
  const { a, b, id, first, designate, send, left, right } = await legatusPair("rollback-" + old, "shared");
  for (const base of [a, b]) {
    await designate(base);
    await request(base, "/test/seat", "POST", { project: key });
  }
  const accepted = await send(b, "inbound");
  expect(accepted.status).toBe(200);
  await sync(a, id);
  expect((await receiptFor(b, accepted)).state).toBe("accepted");
  const pending = [];
  for (let i = 0; i < 20; i++) {
    const sent = await send(a, "pending-" + i);
    expect(sent.status).toBe(200);
    pending.push(sent);
  }
  const projectSend = (base: string) => request(base, "/test/seat-send", "POST", { project: key, machine: base === a ? id : first.installId,
    clientMessageId: "seat", text: "After rollback" });
  expect((await projectSend(a)).body.code).toBe("message_backlog");
  const [base, name] = old === "client" ? [a, left] : [b, right];
  await stopInstall(base);
  expect(await install(name, {}, oldSource("d4f39325"))).toBe(base);
  await sync(a, id);
  const refusal = { state: "refused", code: "peer_cannot_relay_legatus", duplicateRisk: false, reason: expect.stringMatching(/update Delegatus/i) };
  expect((await receiptFor(a, pending[0]!)).operationId).toBe(pending[0]!.body.operationId);
  if (old === "server") expect(await receiptFor(a, pending[0]!)).toMatchObject(refusal);
  const task = await createOn(a, "Across rollback");
  const forward = await projectSend(a), reverse = await projectSend(b);
  expect([forward.status, reverse.status]).toEqual([200, 200]);
  await sync(a, id);
  await sync(a, id);
  expect(await taskOn(b, task.id)).toMatchObject({ text: "Across rollback" });
  expect((await receiptFor(a, forward)).state).toBe("accepted");
  expect((await receiptFor(b, reverse)).state).toBe("accepted");
  expect(await linkedDeliveries(b)).toMatchObject([{ command: { origin: { linkedSeat: { project: key } } } }]);
  await stopInstall(a);
  await stopInstall(b);
  expect(await install(left)).toBe(a);
  expect(await install(right)).toBe(b);
  await sync(a, id);
  await sync(a, id);
  for (const sent of pending) expect(await receiptFor(a, sent)).toMatchObject(refusal);
  expect(await send(a, "pending-0")).toMatchObject({ body: { ...refusal, operationId: pending[0]!.body.operationId } });
  expect(await linkedDeliveries(a)).toHaveLength(2);
  expect(await linkedDeliveries(b)).toHaveLength(1);
  const fresh = await send(a, "after-upgrade", { text: "New instruction" });
  await sync(a, id);
  expect((await receiptFor(a, fresh)).state).toBe("accepted");
  expect(await linkedDeliveries(b)).toHaveLength(2);
}, 60_000);
