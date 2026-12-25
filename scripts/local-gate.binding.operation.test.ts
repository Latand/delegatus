import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createPublicationFixtures } from "./publicationHook.fixture";
import { preparedOperationRefusesChanged } from "./local-gate.binding.fixture";

const root = path.resolve(import.meta.dir, "..");
const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const { fixture } = createPublicationFixtures(root, roots);

// The checked content (head, base, source, configuration, environment and
// tools) is covered in local-gate.binding.test.ts.
test.each(["operation", "epoch", "authority", "privacy", "privacy-path", "destination"])("a changed %s refuses a prepared operation", kind => {
  preparedOperationRefusesChanged(fixture, kind);
}, 60_000);

test("transport input validation retains a named deadline refusal", () => {
  const f = fixture();
  const prepared = f.run(true);
  expect(prepared.status, prepared.stderr).toBe(0);
  const result = f.run(false, { LLV_GATE_PUSH_DEADLINE: String(Date.now() - 1) });
  expect(result.status).toBe(75);
  expect(result.stderr).toContain('no verdict within the push budget');
  expect(result.stderr).toContain('"publication input validation"');
}, 60_000);
