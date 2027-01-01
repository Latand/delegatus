import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { childStopGraceMs } from "../../../bin/launcher-deadline.mjs";
import { VIEWER_EXIT_GRACE_MS } from "@/lib/viewerExitBound";
import { sampleRequest } from "./request.fixture";
import { startTestRelay } from "./testRelay";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-viewer-exit-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

/* Each case is a real process with a page's event stream open, stopped the way
   the launcher stops it: SIGTERM, then SIGKILL after the relay grace. */
for (const scenario of ["startup", "no open claim", "assigned claim"] as const)
test.concurrent(`an open page does not hold the Viewer's exit: ${scenario}`, async () => {
  const state = path.join(root, scenario.replaceAll(" ", "-"));
  fs.mkdirSync(path.join(state, "external-relay"), { recursive: true });
  const completions: { at: number; body: unknown }[] = [];
  const claimed = Promise.withResolvers<void>(), deliver = Promise.withResolvers<void>();
  const relay = await startTestRelay(async (req, body) => {
    if (req.url?.endsWith("/targets")) return { body: { targets: [{ target_id: "first", name: "First", answered_by: "install", fallback: "service" }] } };
    if (req.url?.endsWith("/requests/claim")) {
      claimed.resolve(); await deliver.promise;
      return { body: { request: { ...sampleRequest, request_id: "rq_exit", target_id: "first" } } };
    }
    if (req.url?.endsWith("/complete")) { completions.push({ at: performance.now(), body }); return { body: { status: "accepted", duplicate: false } }; }
    return { status: 404 };
  });
  const child = spawn(process.execPath, [path.join(import.meta.dir, "viewerExit.fixture.ts"), scenario === "startup" ? "startup" : "controllers",
    ...(scenario === "assigned claim" ? [relay.origin] : [])],
    { env: { ...process.env, LLV_STATE_DIR: state }, stdio: ["ignore", "pipe", "inherit"] });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>(resolve =>
    child.once("exit", (code, signal) => resolve({ code, signal, at: performance.now() })));
  let kill: ReturnType<typeof setTimeout> | undefined;
  try {
    const port = await new Promise<number>((resolve, reject) => {
      let output = "";
      child.stdout!.on("data", chunk => {
        output += chunk;
        const line = output.split("\n").find(value => value.startsWith('{"port"'));
        if (line) resolve(JSON.parse(line).port);
      });
      void exited.then(result => reject(new Error(`the Viewer fixture ended early: ${JSON.stringify(result)}`)));
    });
    await new Promise<void>((resolve, reject) => {
      http.get({ host: "127.0.0.1", port, path: "/api/streams", agent: false }, response => {
        response.on("error", () => {}); response.once("data", () => resolve());
      }).on("error", reject);
    });
    if (scenario === "assigned claim") await claimed.promise;
    const stopped = performance.now();
    kill = setTimeout(() => child.kill("SIGKILL"), childStopGraceMs(state));
    child.kill("SIGTERM");
    if (scenario === "assigned claim") {
      // The relay assigns the request only after the former bound has passed.
      await Bun.sleep(VIEWER_EXIT_GRACE_MS + 500);
      expect(child.exitCode).toBeNull();
      deliver.resolve();
    }
    const exit = await exited;
    expect(exit).toMatchObject({ code: 143, signal: null });
    expect(completions.map(row => row.body)).toEqual(scenario === "assigned claim"
      ? [expect.objectContaining({ lease_id: sampleRequest.lease_id, outcome: "declined", reason: "busy" })] : []);
    const waited = exit.at - (completions[0]?.at ?? stopped);
    expect(waited).toBeGreaterThan(VIEWER_EXIT_GRACE_MS - 200);
    expect(waited).toBeLessThan(VIEWER_EXIT_GRACE_MS + 2_000);
  } finally {
    clearTimeout(kill); deliver.resolve(); child.kill("SIGKILL"); await exited; await relay.close();
  }
}, 20_000);
