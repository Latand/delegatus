import { expect, spyOn, test } from "bun:test";
import { decideMemories, injectMemory } from "./injection";
const entry = { id: "m_fixture", title: "Widget", summary: "Widget sockets need bounded retries.", body: "Use three attempts.", engine: "claude", kind: "project_fact", scope: "project", writtenAt: "2026-10-01" };
const input = { prompt: "Fix widget sockets", origin: "operator", engine: "codex", project: "project-widget", conversation: "conversation-fixture", requestId: "turn-fixture", context: [] };
function ports() {
  const p = { enabled: () => true, ownsTraffic: () => true, candidates: () => [entry], reserve: () => true,
    decide: async () => ({ scores: { m_fixture: .8 }, cost: .001 }), settle: (_cost: number) => {}, record: (_entries: unknown) => {}, timeoutMs: 20 };
  return p;
}
test("injection records only selected entries; machine prompts and closed gates never call Jev", async () => {
  let calls = 0, offers = 0;
  const p = ports(); p.decide = async () => { calls++; return { scores: { m_fixture: .8 }, cost: .001 }; }; p.record = () => { offers++; };
  expect(await injectMemory({ ...input, origin: "agent" }, p)).toBe("");
  expect(await injectMemory(input, { ...p, enabled: () => false })).toBe("");
  expect(await injectMemory(input, { ...p, ownsTraffic: () => false })).toBe("");
  expect(calls).toBe(0);
  expect(await injectMemory(input, p)).toContain("m_fixture"); expect(offers).toBe(1);
});
test("cap, exceptions, hung Jev and switch closure fail open without an offer", async () => {
  const p = ports(); let records = 0; p.record = () => { records++; };
  expect(await injectMemory(input, { ...p, reserve: () => false })).toBe("");
  expect(await injectMemory(input, { ...p, decide: async () => { throw Error("offline"); } })).toBe("");
  expect(await injectMemory(input, { ...p, decide: () => new Promise(() => {}) })).toBe("");
  let enabled = true;
  expect(await injectMemory(input, { ...p, enabled: () => enabled, decide: async () => { enabled = false; return { scores: { m_fixture: .8 }, cost: .001 }; } })).toBe("");
  expect(records).toBe(0);
});
test("the deadline includes synchronous candidate work before Jev", async () => {
  let calls = 0;
  const p = ports();
  const result = await injectMemory(input, { ...p, candidates: () => {
    const until = performance.now() + 30;
    while (performance.now() < until) { /* model synchronous index work */ }
    return [entry];
  }, decide: async () => { calls++; return { scores: { m_fixture: .8 }, cost: .001 }; } });
  expect(result).toBe("");
  expect(calls).toBe(0);
});

test("asynchronous candidate work shares the turn deadline and cannot reserve after cancellation or gate closure", async () => {
  let reserves = 0, calls = 0, records = 0, reason = "";
  const p = { ...ports(), reserve: () => { reserves++; return true; }, decide: async () => { calls++; return { scores: { m_fixture: .8 }, cost: .001 }; }, record: () => { records++; }, reason: (value: string) => { reason = value; } };
  expect(await injectMemory(input, { ...p, candidates: () => new Promise(() => {}) })).toBe("");
  expect(reason).toBe("timeout");
  const cancel = new AbortController();
  expect(await injectMemory(input, { ...p, signal: cancel.signal, candidates: async () => { cancel.abort(); return [entry]; } })).toBe("");
  expect(reason).toBe("cancelled");
  let enabled = true;
  expect(await injectMemory(input, { ...p, enabled: () => enabled, candidates: async () => { enabled = false; return [entry]; } })).toBe("");
  expect(reason).toBe("projectOff");
  let owned = true;
  expect(await injectMemory(input, { ...p, ownsTraffic: () => owned, candidates: async () => { owned = false; return [entry]; } })).toBe("");
  expect(reason).toBe("notOwner");
  expect([reserves, calls, records]).toEqual([0, 0, 0]);
});

for (const status of [401, 429, 503]) test(`HTTP ${status} releases the shared spending reservation`, async () => {
  const original = globalThis.fetch;
  const settled: number[] = [];
  try {
    globalThis.fetch = (async () => new Response(null, { status })) as unknown as typeof fetch;
    expect(await injectMemory(input, { ...ports(), decide: (body, signal) => decideMemories(body, "fixture", signal), settle: cost => settled.push(cost) })).toBe("");
    expect(settled).toEqual([0]);
  } finally { globalThis.fetch = original; }
});
test("malformed billed decisions settle reported cost while uncertain failures retain the ceiling", async () => {
  const original = globalThis.fetch;
  try {
    for (const mode of ["billed", "network", "timeout"] as const) {
      const settled: number[] = []; let reserved = 0;
      globalThis.fetch = (async () => {
        if (mode === "network") throw Error("offline");
        if (mode === "timeout") return await new Promise<Response>(() => {});
        return Response.json({ answers: {}, usage: { cost: .002 } });
      }) as unknown as typeof fetch;
      expect(await injectMemory(input, { ...ports(), reserve: cost => { reserved = cost; return true; },
        decide: (body, signal) => decideMemories(body, "fixture", signal), settle: cost => settled.push(cost) })).toBe("");
      expect(settled).toEqual([mode === "billed" ? .002 : reserved]);
    }
  } finally { globalThis.fetch = original; }
});

test("each empty injection outcome has a numeric activity counter", async () => {
  const events: string[] = [];
  const p = { ...ports(), activity: (event: string) => { events.push(event); } };
  const cases = [
    { ports: { ...p, candidates: () => [] }, events: ["noCandidates"] },
    { ports: { ...p, reserve: () => false }, events: ["skipped"] },
    { ports: { ...p, decide: async () => ({ scores: { m_fixture: .1 }, cost: .001 }) }, events: ["decisions", "noMatches"] },
    { ports: { ...p, decide: async () => { throw Error("fixture-offline"); } }, events: ["failed"] },
    { ports: { ...p, enabled: () => false }, events: ["skipped"] },
    { ports: { ...p, deadline: 0 }, events: ["skipped"] },
  ];
  for (const row of cases) { events.length = 0; expect(await injectMemory(input, row.ports)).toBe(""); expect(events).toEqual(row.events); }
  events.length = 0;
  expect(await injectMemory(input, p)).toContain("m_fixture");
  expect(events).toEqual(["decisions", "prepared"]);
});

test("last-turn reasons distinguish every stop without exposing errors", async () => {
  const p = ports();
  const cases = [
    { ports: { ...p, enabled: () => false }, reason: "projectOff" },
    { ports: { ...p, ownsTraffic: () => false }, reason: "notOwner" },
    { ports: { ...p, deadline: 0 }, reason: "timeout" },
    { ports: { ...p, reserve: () => false }, reason: "capped" },
    { ports: { ...p, reserve: () => { throw Error("private failure"); } }, reason: "failed" },
    { ports: { ...p, candidates: () => [] }, reason: "noCandidates" },
    { ports: { ...p, decide: async () => ({ scores: { m_fixture: .1 }, cost: .001 }) }, reason: "noMatches" },
    { ports: { ...p, decide: () => new Promise<never>(() => {}) }, reason: "timeout" },
    { ports: { ...p, signal: AbortSignal.abort() }, reason: "cancelled" },
  ];
  for (const row of cases) {
    let reason = "";
    expect(await injectMemory(input, { ...row.ports, reason: value => { reason = value; } })).toBe("");
    expect(reason).toBe(row.reason);
  }
});

test.each(["candidates", "decision"] as const)("hook cancellation at the deadline records a timeout during %s", async step => {
  const clock = spyOn(performance, "now").mockReturnValue(0);
  const controller = new AbortController();
  const observations: string[] = [];
  const expire = () => { clock.mockReturnValue(1500); controller.abort(); };
  try {
    expect(await injectMemory(input, { ...ports(), timeoutMs: 1500, signal: controller.signal,
      candidates: () => { if (step === "candidates") expire(); return [entry]; },
      decide: async () => { expire(); return { scores: {}, cost: 0 }; },
      reason: (reason, phase) => observations.push(reason, phase),
    })).toBe("");
    expect(observations).toEqual(["timeout", step]);
  } finally { clock.mockRestore(); }
});
