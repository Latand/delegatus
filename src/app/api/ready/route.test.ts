import { expect, test } from "bun:test";
import { markViewerHttpReady, markViewerWorkerFailed } from "@/lib/viewerReadiness";
import { GET } from "./route";

test("only a matching full revision can pass after essential startup", () => {
  const revision = "a".repeat(40);
  const request = (query: string) => new Request(`http://127.0.0.1/api/ready?${query}`);
  const matching = request(`revision=${revision}`);
  const viewer = process as typeof process & { __llvReadyRevision?: string };
  const previousReady = viewer.__llvReadyRevision;
  delete viewer.__llvReadyRevision;
  try {
    expect(GET(matching).status).toBe(503);
    // Runtime expectation input cannot change the identity compiled into the
    // serving build. Supply the build identity as the server's test seam.
    process.env.LLV_DIAGNOSTIC_REVISION = "b".repeat(40);
    markViewerHttpReady();
    expect(GET(matching).status).toBe(503);
    markViewerHttpReady(revision);
    const ready = GET(matching);
    expect(ready.status).toBe(200);
    expect(ready.headers.get("x-delegatus-viewer-revision")).toBe(revision);
    expect(ready.headers.get("cache-control")).toBe("no-store");
    expect(ready.body).toBeNull();
    const different = GET(request(`revision=${"b".repeat(40)}`));
    expect(different.status).toBe(409);
    expect(different.headers.get("x-delegatus-viewer-revision")).toBeNull();
    expect(GET(request("")).status).toBe(400);
    expect(GET(request("revision=aaaaaaa")).status).toBe(400);
    expect(GET(request(`revision=${revision}&revision=${revision}`)).status).toBe(400);
  } finally {
    delete process.env.LLV_DIAGNOSTIC_REVISION;
    if (previousReady === undefined) delete viewer.__llvReadyRevision;
    else viewer.__llvReadyRevision = previousReady;
  }
});

test("an MCP startup failure withdraws readiness and offers one repair", async () => {
  const viewer = process as typeof process & { __llvReadyRevision?: string; __llvWorkerFailed?: boolean };
  const previous = viewer.__llvReadyRevision;
  const revision = "c".repeat(40);
  try {
    markViewerHttpReady(revision);
    markViewerWorkerFailed();
    const response = GET(new Request(`http://127.0.0.1/api/ready?revision=${revision}`));
    expect(response.status).toBe(503);
    expect(response.headers.get("x-delegatus-startup-failure")).toBe("mcp-worker");
    expect(response.headers.has("x-delegatus-viewer-revision")).toBe(false);
    expect(await response.text()).toBe("The MCP task worker could not start. Reinstall Delegatus.");
  } finally {
    delete viewer.__llvWorkerFailed;
    if (previous !== undefined) viewer.__llvReadyRevision = previous;
  }
});
