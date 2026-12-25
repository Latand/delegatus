import { expect, test } from "bun:test";

/* How the candidate harness reads the learned rules window, against a stub
   server. The five measured cases stay alone in candidatePerformanceRun.test.ts:
   their workflow counts them. */

test("a failed rules-window read names the read, its status and the server's error", async () => {
  const { readRulesWindow } = await import("./candidatePerformanceRun");
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: request => new URL(request.url).searchParams.get("panel") === "overview"
    ? Response.json({ scopes: [] }) : Response.json({ error: "unavailable", reason: "curation status read timed out" }, { status: 503 }) });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    expect(await readRulesWindow<{ scopes: unknown[] }>(base, "panel=overview")).toEqual({ scopes: [] });
    await expect(readRulesWindow(base, "panel=schedule")).rejects
      .toThrow(/^rules-window read panel=schedule failed after \d+ms: answered 503: .*curation status read timed out/);
  } finally { await server.stop(true); }
  await expect(readRulesWindow(base, "panel=schedule")).rejects.toThrow(/^rules-window read panel=schedule failed after \d+ms: /);
});

for (const outcome of ["answers late", "is refused"] as const) test(`the rules list time is logged on its own when the next pass ${outcome}`, async () => {
  const { readRulesWindowHistory } = await import("./candidatePerformanceRun");
  const log: string[] = [], asked: string[] = [];
  let atSchedule: string[] = [];
  const reached = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const scopes = Array.from({ length: 100 }, (_, index) => ({ scope: `role:fixture:${index}`, revision: 1 }));
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async request => {
    const params = new URL(request.url).searchParams;
    asked.push(params.get("target") ?? params.get("panel")!);
    if (params.get("panel") === "overview") return Response.json({ scopes, curation: { passes: Array.from({ length: 50 }, () => ({})) } });
    if (params.get("panel") === "active") return Response.json({ items: [], next: null });
    atSchedule = [...log];
    reached.resolve();
    await release.promise;
    return outcome === "answers late" ? Response.json({ nextAt: null }) : Response.json({ error: "unavailable", reason: "curation status read timed out" }, { status: 503 });
  } });
  try {
    const read = readRulesWindowHistory(`http://127.0.0.1:${server.port}`, line => log.push(line)).then(ms => ({ ms }), (error: Error) => ({ error: error.message }));
    await reached.promise;
    // Both list times are in the log while the next pass is still unanswered.
    expect(atSchedule).toEqual([expect.stringMatching(/^rules list appeared after \d+ms$/), expect.stringMatching(/^rules of all 100 levels read after \d+ms$/)]);
    release.resolve();
    const result = await read;
    expect(asked).toEqual(["overview", ...scopes.map(({ scope }) => scope), "schedule"]);
    expect(log.slice(0, 2)).toEqual(atSchedule);
    if (outcome === "answers late") {
      expect(result).toEqual({ ms: expect.any(Number) });
      expect(log.slice(2)).toEqual([expect.stringMatching(/^rules next-pass time read in \d+ms$/)]);
    } else {
      expect(result).toEqual({ error: expect.stringMatching(/^rules-window read panel=schedule failed after \d+ms: answered 503: .*timed out/) });
      expect(log).toHaveLength(2);
    }
  } finally { release.resolve(); await server.stop(true); }
});
