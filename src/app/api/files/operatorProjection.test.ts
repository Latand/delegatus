import { expect, test } from "bun:test";
import { BoardHistory } from "@/lib/boardHistory";
import { cacheSizes } from "@/lib/cacheTelemetry";
import { PROJECTION_CACHE_BYTES, rememberProjection } from "./operatorProjection";

test("projection bodies evict oldest scopes and their deltas by encoded bytes and count", () => {
  const shared = globalThis as typeof globalThis & {
    __llvFilesProjectionCache?: Map<string, unknown>; __llvBoardHistory?: BoardHistory;
  };
  const previous = shared.__llvFilesProjectionCache, history = shared.__llvBoardHistory;
  delete shared.__llvFilesProjectionCache;
  const links = shared.__llvBoardHistory = new BoardHistory();
  const cache = () => shared.__llvFilesProjectionCache!;
  const put = (scope: string, body: string) => rememberProjection(scope, scope,
    { body, bytes: 1, contentType: "application/json", etag: scope, timing: "" });
  try {
    links.record("first", "a", "b", "{}", 0);
    put("first", "ї");
    put("second", "s".repeat(PROJECTION_CACHE_BYTES - 2));
    expect([...cache().keys()]).toEqual(["first", "second"]);
    put("third", "i");
    expect([...cache().keys()]).toEqual(["second", "third"]);
    expect(links.stats().scopes).toBe(0);
    put("second", "small");
    links.record("second", "b", "c", "{}", 1);
    // A body above the whole budget still stays as the newest entry.
    put("second", "o".repeat(PROJECTION_CACHE_BYTES + 1));
    expect([...cache().keys()]).toEqual(["second"]);
    expect(links.stats().scopes).toBe(1);
    put("fourth", "f");
    expect([...cache().keys()]).toEqual(["fourth"]);
    expect(links.stats().scopes).toBe(0);
    for (let i = 0; i < 32; i++) put(String(i), "x");
    expect(cache().size).toBe(32);
    expect(cache().has("fourth")).toBe(false);
    expect(cacheSizes().caches.find(row => row.owner === "files/operatorProjection" && row.name === "projections"))
      .toMatchObject({ bytes: 32, count: 32 });
  } finally {
    cache()?.clear();
    shared.__llvFilesProjectionCache = previous;
    shared.__llvBoardHistory = history;
  }
});
