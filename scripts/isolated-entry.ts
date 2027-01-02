import { requireIsolatedEntry } from "./isolated-environment";

const phase = requireIsolatedEntry();
if (phase === "initial" || phase === "test") {
  // Both are modules with one canonical path. Also load them here so a CLI
  // preload taking precedence over bunfig cannot skip fixture ownership.
  await import("./check-test-preload");
  await import("../test-preload");
}
