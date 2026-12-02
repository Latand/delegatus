import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installFrozen } from "./ci-install.mjs";

const version = "1.2.3";
const integrity = "error: Integrity check failed for tarball: @scope/package";
const download = `error: ConnectionClosed downloading tarball @scope/package@${version}`;
const frozen = "error: lockfile had changes, but lockfile is frozen";

test.each([
  { name: "retry a download", errors: [download, ""], status: 0, calls: 2 },
  { name: "retry a registry outage", errors: ["error: GET https://registry.npmjs.org/@scope/package/-/package-1.2.3.tgz - 503", ""], status: 0, calls: 2 },
  { name: "retry an integrity failure", errors: [integrity, ""], status: 0, calls: 2 },
  { name: "refuse a lockfile mismatch first", errors: [integrity + "\n" + frozen], status: 42, calls: 1 },
  { name: "stop retrying a persistent download failure", errors: [download], status: 42, calls: 3 },
])("$name", ({ errors, status, calls }) => {
  const root = mkdtempSync(join(tmpdir(), "ci-install-"));
  try {
    const cache = join(root, "cache");
    const entry = join(cache, "@scope", `package@${version}@@@1`);
    const sibling = join(cache, "@scope", `package-extra@${version}@@@1`);
    const trace = join(root, "calls");
    const stub = join(root, "installer.mjs");
    mkdirSync(entry, { recursive: true });
    mkdirSync(sibling, { recursive: true });
    writeFileSync(trace, "");
    writeFileSync(stub, `
      import { appendFileSync, existsSync, readFileSync } from "node:fs";
      const [trace, entry, messages, ...args] = process.argv.slice(2);
      const failures = JSON.parse(messages);
      const call = readFileSync(trace, "utf8").split("\\n").length - 1;
      appendFileSync(trace, JSON.stringify({ args, cached: existsSync(entry) }) + "\\n");
      const failure = failures[Math.min(call, failures.length - 1)];
      if (failure) {
        console.error(failure);
        process.exitCode = 42;
      }
    `);

    expect(installFrozen([process.execPath, stub, trace, entry, JSON.stringify(errors)], cache)).toBe(status);
    const observed = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(observed).toEqual(Array.from({ length: calls }, (_, index) => ({
      args: ["install", "--frozen-lockfile"], cached: index === 0,
    })));
    expect(existsSync(entry)).toBe(calls === 1);
    expect(existsSync(sibling)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
