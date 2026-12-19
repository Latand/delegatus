import { describe, expect, test } from "bun:test";
import { BUILD_HEAP_MB, buildEnv } from "./env";

const SCRATCH = "/var/tmp/self-update-scratch";

describe("buildEnv NODE_OPTIONS heap", () => {
  test("adds the build heap when NODE_OPTIONS is absent", () => {
    expect(BUILD_HEAP_MB).toBe(8192);
    expect(buildEnv(SCRATCH, { PATH: "/usr/bin" }).NODE_OPTIONS).toBe("--max-old-space-size=8192");
  });

  test("adds the build heap when NODE_OPTIONS is empty or blank", () => {
    expect(buildEnv(SCRATCH, { NODE_OPTIONS: "" }).NODE_OPTIONS).toBe("--max-old-space-size=8192");
    expect(buildEnv(SCRATCH, { NODE_OPTIONS: "   " }).NODE_OPTIONS).toBe("--max-old-space-size=8192");
  });

  test("keeps other inherited flags and appends the heap after them", () => {
    const env = buildEnv(SCRATCH, { NODE_OPTIONS: "--enable-source-maps --trace-warnings" });
    expect(env.NODE_OPTIONS).toBe("--enable-source-maps --trace-warnings --max-old-space-size=8192");
  });

  test("an explicit inherited heap stays untouched, in every spelling", () => {
    for (const options of [
      "--max-old-space-size=4096",
      "--enable-source-maps --max-old-space-size=16384",
      "--max_old_space_size=12000",
      "--max-old-space-size 6000",
      "\"--max-old-space-size=3000\" --trace-warnings",
      "--max-old-space-size-percentage=50",
    ]) {
      expect(buildEnv(SCRATCH, { NODE_OPTIONS: options }).NODE_OPTIONS).toBe(options);
    }
  });

  test("a flag that only contains the heap name is not taken for a heap", () => {
    const env = buildEnv(SCRATCH, { NODE_OPTIONS: "--no-max-old-space-size-hint" });
    expect(env.NODE_OPTIONS).toBe("--no-max-old-space-size-hint --max-old-space-size=8192");
  });

  test("leaves the caller's environment unchanged", () => {
    const base = { NODE_OPTIONS: "--enable-source-maps" };
    buildEnv(SCRATCH, base);
    expect(base).toEqual({ NODE_OPTIONS: "--enable-source-maps" });
  });
});
