import { expect, mock, test } from "bun:test";
import { NextRequest } from "next/server";

/* The route resolves its revision once, when it loads: the lookup has to fail
   before the route module is imported. */
mock.module("@/lib/selfUpdate/release", () => ({
  headOf: async () => { throw new Error("spawn refused"); },
}));
delete process.env.LLV_HOT_STATE_RELEASE_REVISION;
const { POST } = await import("./route");
const { resolveServingRevision } = await import("@/lib/view/servingRevision");

const payload = { schemaVersion: 1, viewSessionId: "view-lookup", deviceId: "device-1", device: { kind: "desktop", browser: "chrome" }, visibility: "visible", sequence: 1, inputSequence: 1,
  project: null, mode: "scheme", viewport: { width: 800, height: 600, dpr: 1 }, camera: null, focusedPath: null, selectedPaths: [], visiblePaths: [], board: { renderedRevision: 1, durableRevision: 1, sync: "current" } };

test("presence is accepted with no serving revision when the revision lookup fails", async () => {
  const request = new NextRequest("http://127.0.0.1:3000/api/view/presence", { method: "POST", headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000", "content-type": "application/json" }, body: JSON.stringify(payload) });
  const response = await POST(request);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ ok: true, accepted: true, viewSessionId: "view-lookup", serving: null });
});

test("the serving revision is null for a failing or malformed lookup and short for a full one", async () => {
  expect(await resolveServingRevision(async () => { throw new Error("spawn refused"); }, undefined)).toBeNull();
  expect(await resolveServingRevision(() => Promise.reject(new Error("timeout")), "")).toBeNull();
  expect(await resolveServingRevision(async () => "not-a-sha", undefined)).toBeNull();
  expect(await resolveServingRevision(async () => null, undefined)).toBeNull();
  const full = "0123456789abcdef0123456789abcdef01234567";
  expect(await resolveServingRevision(async () => full, undefined)).toBe("0123456");
  expect(await resolveServingRevision(async () => { throw new Error("unused"); }, full)).toBe("0123456");
});
