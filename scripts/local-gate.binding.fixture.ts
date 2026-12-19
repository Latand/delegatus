import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { createPublicationFixtures } from "./publicationHook.fixture";

type PublicationFixture = ReturnType<typeof createPublicationFixtures>["fixture"];

/** Prepares an operation, changes one bound input, and requires the hook to
 * refuse that operation before any check runs. Two test files share the kinds
 * so each stays within half the comparator's file budget; a change here
 * selects both (scripts/gate-plan.ts). */
export function preparedOperationRefusesChanged(fixture: PublicationFixture, kind: string) {
  const f = fixture();
  if (kind === "environment") f.env.LANG = "en_US.UTF-8";
  if (kind === "privacy-path") {
    f.env.LLV_PRIVACY_KNOWN_VALUES_FILE = path.join(f.dir, ".git", "known.json");
    fs.writeFileSync(f.env.LLV_PRIVACY_KNOWN_VALUES_FILE, "[]");
  }
  const prepared = f.run(true); expect(prepared.status, prepared.stderr).toBe(0);
  const extra: Partial<NodeJS.ProcessEnv> = {};
  if (kind === "head") { f.git("-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", "moved head"); }
  if (kind === "base") f.git("update-ref", "refs/remotes/origin/main", f.head);
  if (kind === "source") fs.writeFileSync(path.join(f.dir, "example.ts"), "export const value = 3;\n");
  if (kind === "config") f.git("config", "delegatus.checks", "local");
  if (kind === "environment") extra.LANG = "C";
  if (kind === "tool") fs.appendFileSync(path.join(f.dir, "shims", "bunx"), "# changed executable\n");
  if (kind === "operation") extra.LLV_GATE_PUBLICATION_ID = "operation-two";
  if (kind === "epoch") extra.LLV_GATE_PUBLICATION_EPOCH = "2";
  if (kind === "authority") extra.LLV_GATE_PUBLICATION_FENCE = "custody-two";
  if (kind === "privacy") extra.LLV_PRIVACY_KNOWN_VALUES = "fixture-only private label";
  if (kind === "privacy-path") {
    extra.LLV_PRIVACY_KNOWN_VALUES_FILE = path.join(f.dir, ".git", "other-known.json");
    fs.writeFileSync(extra.LLV_PRIVACY_KNOWN_VALUES_FILE, "[]");
  }
  if (kind === "destination") extra.LLV_GATE_PUBLICATION_REF = "refs/heads/other";
  const before = f.calls().length;
  const refused = f.run(false, extra);
  expect(refused.status, refused.stderr).not.toBe(0);
  expect(f.calls().slice(before)).toHaveLength(0);
}
