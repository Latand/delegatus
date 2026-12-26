import { expect, test } from "bun:test";
import { addBuildTiming, timedFiles } from "./filesTiming";
import { byteStream, gzipResponse, sizedJson } from "./http/gzipResponse";
import { createViewerLoopMonitor } from "./viewerLoopMonitor";

const request = (signal?: AbortSignal) => new Request("http://localhost/api/files?view=summary&project=private&path=private", {
  signal, headers: { cookie: "private", authorization: "private", "x-forwarded-for": "private" },
});
function capture() {
  const lines: string[] = [];
  return {
    sink: { enqueue: (line: string) => lines.push(line), dropped: () => 0 },
    lines,
    row: () => {
      expect(lines).toHaveLength(1);
      expect(Buffer.byteLength(lines[0]!)).toBeLessThan(600);
      expect(lines[0]).not.toMatch(/private|localhost|\/|cookie|project/);
      return JSON.parse(lines[0]!.slice("[files timing] ".length));
    },
  };
}

test("fresh build marks exclude totals and overlap only the late portion of a monitor poll", async () => {
  let at = 0;
  const now = () => at;
  const monitor = createViewerLoopMonitor(() => {}, now, undefined, undefined, () => ({
    ready: Promise.resolve(), heartbeat: () => BigInt(0), site() {}, latestRss: () => null,
    snapshot: () => ({ available: false, samples: [], stall: null }), stop: async () => {},
  }));
  try {
    monitor.start();
    for (const late of [false, true]) {
      const { sink, row } = capture();
      at += 20;
      const read = timedFiles(async (_, timing) => {
        timing!.caller = "owner";
        timing!.queueMs = 3;
        addBuildTiming(timing!, { storesMs: "2", assembleMs: "4", jsonMs: "6", gzipMs: "5" });
        at += late ? 600 : 20;
        monitor.tick();
        at += 5;
        return new Response(byteStream(() => new Uint8Array(12)));
      }, sink, now, monitor);
      const response = await read(request());
      at += 3;
      expect((await response.arrayBuffer()).byteLength).toBe(12);
      expect(row()).toMatchObject({ summary: true, caller: "owner", status: 200, bytes: 12, readyMs: late ? 605 : 25,
        queueMs: 3, storesMs: 2, assembleMs: 4, jsonMs: 6, gzipMs: 5, restMs: late ? 585 : 5,
        pauseOverlapMs: late ? 600 : 0, bodyMs: 3, bodyPauseMs: 0 });
    }
    for (const late of [false, true]) {
      at += 20;
      monitor.tick();
      at += 30;
      const { sink, lines, row } = capture();
      const reply = await timedFiles(async () => {
        at += 400;
        return new Response(null, { status: 304 });
      }, sink, now, monitor)(request());
      expect(reply.status).toBe(304);
      expect(lines).toHaveLength(0);
      at += late ? 200 : 1;
      monitor.tick();
      expect(row()).toMatchObject({ status: 304, readyMs: 400, elapsedMs: 400, pauseOverlapMs: late ? 400 : 0 });
    }
    at += 8;
    const { sink, row } = capture();
    const crossing = await timedFiles(async () => {
      at += 400;
      return new Response(byteStream(() => new Uint8Array(1)));
    }, sink, now, monitor)(request());
    at += 200;
    monitor.tick();
    await crossing.arrayBuffer();
    expect(row()).toMatchObject({ readyMs: 400, pauseOverlapMs: 398, bodyMs: 200, bodyPauseMs: 200 });
    at += 8;
    const beforeTick = monitor.pauseReader();
    at += 602;
    expect(beforeTick()).toBe(600);
    monitor.tick();
    expect(beforeTick()).toBe(600);

    // Independent handlers can share the poll. Every admitted line gets
    // the same verdict, even when the monitor stops before its next tick.
    for (const stop of [false, true]) {
      at += 20;
      const reads = [capture(), capture(), capture()];
      for (const { sink, lines } of reads) {
        await timedFiles(async () => {
          at += 10;
          return new Response(null, { status: 304 });
        }, sink, now, monitor)(request());
        expect(lines).toHaveLength(0);
      }
      if (stop) monitor.stop();
      else { at += 600; monitor.tick(); }
      for (const { row } of reads) expect(row()).toMatchObject({ elapsedMs: 10, pauseOverlapMs: stop ? 0 : 10 });
    }
  } finally { monitor.stop(); }
});

test("304 and refusal leave absent phases null and never echo validator or header data", async () => {
  for (const status of [304, 503]) {
    const { sink, row } = capture();
    const read = timedFiles(async (_, timing) => {
      timing!.saved = status === 304;
      timing!.caller = "agent";
      return sizedJson(new Response(status === 304 ? null : "{}", { status, headers: { etag: "private", "server-timing": "files-json;dur=343" } }), {});
    }, sink);
    const response = await read(request());
    expect(response.headers.get("etag")).toBe("private");
    expect(row()).toMatchObject({ status, caller: "agent", saved: status === 304, bytes: status === 304 ? 0 : 2,
      queueMs: null, storesMs: null, assembleMs: null, jsonMs: null, gzipMs: null, bodyMs: null });
  }
});

test("abort before ready, signal after ready and body cancellation each finish once", async () => {
  for (const when of ["before", "after", "cancel"]) {
    const { sink, row } = capture();
    const client = new AbortController();
    const read = timedFiles(async () => {
      if (when === "before") client.abort();
      return gzipResponse(new Uint8Array(2), () => new Uint8Array(4), {});
    }, sink, () => 1);
    const response = await read(request(client.signal));
    if (when === "after") client.abort();
    await response.body?.cancel();
    client.abort();
    expect(row()).toMatchObject({ status: "aborted", readyMs: when === "before" ? null : 0, bodyMs: when === "before" ? null : 0 });
  }
});

test("signal and cancellation agree on the first departure and bytes already sent", async () => {
  for (const signalFirst of [true, false]) {
    const { sink, row } = capture();
    let at = 0;
    const client = new AbortController();
    const piece = 1024 * 1024;
    const read = timedFiles(async () => new Response(byteStream(() => new Uint8Array(2 * piece))), sink, () => at);
    const reader = (await read(request(client.signal))).body!.getReader();
    expect((await reader.read()).value?.byteLength).toBe(piece);
    at = 25;
    if (signalFirst) client.abort();
    else await reader.cancel();
    at = 50;
    if (signalFirst) await reader.cancel();
    else client.abort();
    expect(row()).toMatchObject({ status: "aborted", bytes: piece, elapsedMs: 25, bodyMs: 25 });
  }
});

test("a fresh process reserves a slow burst, bounds a flood and reports omissions", async () => {
  for (let run = 0; run < 2; run++) {
    const child = Bun.spawn([process.execPath, "-e", `
      import { timedFiles } from "./src/lib/filesTiming";
      let at = 0;
      const read = timedFiles(async () => new Response(null, {status:304}), { enqueue: console.log, dropped: () => 0 }, () => at);
      const get = () => read(new Request("http://localhost/api/files"));
      const slow = Array.from({length: 9}, get);
      at = 1001;
      await Promise.all(slow);
      for (let i = 0; i < 100; i++) await get();
      at += 2001;
      await get();
    `], { stdout: "pipe", stderr: "inherit" });
    const output = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    const rows = output.trim().split("\n").map(line => JSON.parse(line.slice("[files timing] ".length)));
    expect(rows.map(row => [row.summary, row.readyMs, row.omitted])).toEqual([[false, 1001, 0], [false, 1001, 0], [false, 0, 107]]);
  }
});
