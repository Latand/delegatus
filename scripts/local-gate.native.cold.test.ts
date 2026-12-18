import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createPublicationFixtures } from "./publicationHook.fixture";
import { SUPPORTED_CODEX_VERSIONS } from "../src/lib/accounts/codexVersions";
import { publicationCheckBinding, readPublicationCheckReceipt } from "../src/lib/git/publicationCheckReceipt";

const root = path.resolve(import.meta.dir, "..");
const roots: string[] = [];
const nativeTest = test.skipIf(process.platform !== "linux" || !["x64", "arm64"].includes(process.arch));
afterEach(() => { for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const { nativeFixture, touchedChecks } = createPublicationFixtures(root, roots);

nativeTest.each(["Codex", "Bun and Codex"])("cold %s cache produces evidence once and warm preparation reuses it", tools => {
  const coldBun = tools === "Bun and Codex";
  const f = nativeFixture(coldBun);
  f.env.LLV_DOCKER_NSENTER_SHIMS = "1";
  expect(fs.existsSync(f.codex)).toBeFalse();
  if (coldBun) {
    // The pinned Bun's directory holds another npm, as /usr/local/bin does on
    // a machine whose Bun came with Node. Codex installs keep the caller's npm.
    const beside = f.writablePath(".git/cold-cache/delegatus-gate/bun-0.0.2/node_modules/.bin/npm");
    fs.mkdirSync(path.dirname(beside), { recursive: true });
    fs.writeFileSync(beside, `#!/bin/sh\nprintf '%s\\n' '{"args":["decoy-npm"],"names":[]}' >> "$HOOK_LOG"\nexit 1\n`, { mode: 0o755 });
  }
  const cold = f.run(true);
  expect(f.calls().filter(call => call.args[0] === "decoy-npm")).toEqual([]);
  expect(cold.status, cold.stderr).toBe(0);
  expect(readPublicationCheckReceipt(f.receipt, publicationCheckBinding(f.env)).inputs).toMatch(/^[a-f0-9]{64}$/);
  expect(touchedChecks(f)).toHaveLength(1);
  const installations = () => f.calls().filter(call => call.args[0] === "native-install").map(call => call.args[2]);
  const expected = [...(coldBun ? ["bun@0.0.2"] : []), ...SUPPORTED_CODEX_VERSIONS.map(version => `@openai/codex@${version}`)];
  expect(installations()).toEqual(expected);
  for (const call of f.calls().filter(call => call.args[0] === "native-install")) {
    expect(call.names).toContain("LLV_DOCKER_NSENTER_SHIMS");
    expect(call.home).toBeDefined();
    expect(path.isAbsolute(call.home ?? "")).toBeTrue();
    expect(call.home).not.toBe(f.env.HOME);
  }
  expect(f.run(false).status).toBe(0);
  f.env.LLV_GATE_PUBLICATION_ID = "warm-native-cache";
  const warm = f.run(true);
  expect(warm.status, warm.stderr).toBe(0);
  expect(touchedChecks(f)).toHaveLength(1);
  expect(installations()).toEqual(expected);
  const before = f.calls().length;
  expect(f.run(false).status).toBe(0);
  expect(f.calls().slice(before).map(call => call.args[0])).toEqual(["scripts/privacy-publication-gate.ts"]);
}, 120_000);
