import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installFrozen, transientFailures } from "./ci-install.mjs";

const integrity = "error: Integrity check failed for tarball: @scope/package";
const download = "error: ConnectionClosed downloading tarball @scope/package@1.2.3";
const manifest = "error: ConnectionRefused downloading package manifest @scope/package";
const outage = "error: GET https://registry.npmjs.org/@scope/package/-/package-1.2.3.tgz - 503";
const frozen = "error: lockfile had changes, but lockfile is frozen";

// The stub records the cache each call used, proves a retry cache starts empty,
// and fails with the scripted diagnostic for that call.
const stubSource = `
  import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
  const [trace, messages, ...args] = process.argv.slice(2);
  const failures = JSON.parse(messages);
  const call = readFileSync(trace, "utf8").split("\\n").length - 1;
  const cache = process.env.BUN_INSTALL_CACHE_DIR;
  appendFileSync(trace, JSON.stringify({ args, cache, fresh: !existsSync(cache) }) + "\\n");
  mkdirSync(cache, { recursive: true });
  const failure = failures[Math.min(call, failures.length - 1)];
  if (failure === "hang") await new Promise(resolve => setTimeout(resolve, 60_000));
  else if (failure) {
    console.error(failure);
    process.exitCode = 42;
  }
`;

function run(errors: readonly string[], budgetMs?: number) {
  const root = mkdtempSync(join(tmpdir(), "ci-install-"));
  try {
    const originalCache = join(root, "original-cache");
    const scratchParent = join(root, "scratch");
    const trace = join(root, "calls");
    const stub = join(root, "installer.mjs");
    mkdirSync(originalCache);
    mkdirSync(scratchParent);
    writeFileSync(join(originalCache, "marker"), "original data");
    writeFileSync(trace, "");
    writeFileSync(stub, stubSource);
    const status = installFrozen({
      installer: [process.execPath, stub, trace, JSON.stringify(errors)],
      env: { ...process.env, BUN_INSTALL_CACHE_DIR: originalCache },
      scratchParent,
      ...(budgetMs === undefined ? {} : { budgetMs }),
    });
    const calls = readFileSync(trace, "utf8").trim().split("\n").filter(Boolean)
      .map(line => JSON.parse(line) as { args: string[]; cache: string; fresh: boolean });
    return {
      status, calls, originalCache, scratchParent,
      marker: readFileSync(join(originalCache, "marker"), "utf8"),
      scratchLeft: readdirSync(scratchParent),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test.each([
  { name: "a first-attempt success", errors: [""], status: 0, calls: 1 },
  { name: "a dropped tarball download", errors: [download, ""], status: 0, calls: 2 },
  { name: "a dropped manifest download", errors: [manifest, ""], status: 0, calls: 2 },
  { name: "a registry outage", errors: [outage, ""], status: 0, calls: 2 },
  { name: "an integrity failure", errors: [integrity, ""], status: 0, calls: 2 },
  { name: "two failures before a success", errors: [integrity, download, ""], status: 0, calls: 3 },
  { name: "a persistent integrity failure", errors: [integrity], status: 42, calls: 3 },
  { name: "a lockfile mismatch beside a download failure", errors: [integrity + "\n" + frozen], status: 42, calls: 1 },
  { name: "an unrelated install failure", errors: ["error: install script failed"], status: 42, calls: 1 },
  { name: "a client error from the registry", errors: ["error: GET https://registry.npmjs.org/missing - 404"], status: 42, calls: 1 },
])("frozen install handles $name", ({ errors, status, calls }) => {
  const result = run(errors);
  expect(result.status).toBe(status);
  expect(result.calls).toHaveLength(calls);
  for (const call of result.calls) expect(call.args).toEqual(["install", "--frozen-lockfile"]);
  // The first attempt uses the runner's cache; every retry gets its own empty one.
  expect(result.calls[0]!.cache).toBe(result.originalCache);
  const retries = result.calls.slice(1);
  for (const retry of retries) {
    expect(retry.cache.startsWith(result.scratchParent + "/")).toBe(true);
    expect(retry.fresh).toBe(true);
  }
  expect(new Set(retries.map(retry => retry.cache)).size).toBe(retries.length);
  expect(result.marker).toBe("original data");
  expect(result.scratchLeft).toEqual([]);
});

test("a stalled install ends at the budget without a retry", () => {
  const result = run(["hang"], 1_000);
  expect(result.status).toBe(1);
  expect(result.calls).toHaveLength(1);
  expect(result.scratchLeft).toEqual([]);
});

test("a missing installer fails without a retry", () => {
  const root = mkdtempSync(join(tmpdir(), "ci-install-missing-"));
  try {
    expect(installFrozen({ installer: [join(root, "absent")], scratchParent: root })).toBe(1);
    expect(readdirSync(root)).toEqual([]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("only download, outage and integrity diagnostics count as transient", () => {
  expect(transientFailures(`\u001b[31m${integrity}\u001b[0m`)).toEqual(["@scope/package"]);
  expect(transientFailures(`${download}\n${manifest}`)).toEqual(["@scope/package@1.2.3", "@scope/package"]);
  expect(transientFailures("error: GET https://registry.npmjs.org/a - 429\nerror: GET https://registry.npmjs.org/b - 408"))
    .toEqual(["https://registry.npmjs.org/a", "https://registry.npmjs.org/b"]);
  expect(transientFailures(`${frozen}\n${download}`)).toEqual([]);
  expect(transientFailures("error: frozen lockfile requires a lockfile")).toEqual([]);
  expect(transientFailures("error: GET https://registry.npmjs.org/a - 403")).toEqual([]);
  expect(transientFailures("warn: Integrity check failed for tarball: a")).toEqual([]);
});
