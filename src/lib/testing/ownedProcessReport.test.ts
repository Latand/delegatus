import { expect, test } from "bun:test";
import path from "node:path";
import { OWNED_PROCESS_REPORT, ownedProcessCommand, ownedProcessReport, spawnOrigin } from "./ownedProcessReport";
import { ownedTestCleanupRefusal } from "../../../scripts/touched-test-output";

const root = path.resolve(import.meta.dir, "../../..");

test("a command is one bounded line without directories outside the checkout", () => {
  expect(ownedProcessCommand(["/opt/tools/bun", path.join(root, "bin/helper-lease.mjs"), "task-export", "--", "a\n b"]))
    .toBe("bun bin/helper-lease.mjs task-export -- a b");
  expect(ownedProcessCommand([])).toBe("command unavailable");
  expect(ownedProcessCommand(["sh", "x".repeat(1_000)]).length).toBeLessThan(220);
});

test("a spawn origin names the checkout's own frames, innermost first", () => {
  const stack = ["Error", `    at record (${root}/src/lib/testing/testChildren.ts:60:5)`, "    at spawn (node:child_process:1:1)",
    `    at start (${root}/src/lib/helperLease.ts:80:10)`, `    at ${root}/node_modules/x/index.js:1:1`,
    `    at async <anonymous> (${root}/src/lib/memory/example.test.ts:9:3)`].join("\n");
  expect(spawnOrigin(stack)).toBe("started at src/lib/helperLease.ts:80 < src/lib/memory/example.test.ts:9");
  expect(spawnOrigin(undefined)).toBe("origin unavailable");
});

test("naming a process is evidence beside a refusal and is no refusal itself", () => {
  const line = ownedProcessReport(process.pid, "recorded at its spawn");
  expect(line.startsWith(`${OWNED_PROCESS_REPORT}${process.pid}: `)).toBe(true);
  expect(line).toContain("bun");
  expect(ownedTestCleanupRefusal(line)).toBeUndefined();
});
