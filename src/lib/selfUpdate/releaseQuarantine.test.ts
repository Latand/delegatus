import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quarantineRelease, releaseHolder, releaseQuarantineDir } from "./releaseQuarantine";
import { retentionProcessScan, type RetentionScan } from "./retentionInspection";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const NOW = () => Date.parse("2026-01-01T00:00:00Z");
const empty = async (): Promise<RetentionScan> => ({ ownNamespace: "mnt:[1]", processes: [], complete: true });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "release-quarantine-")); roots.push(root);
  const checkout = join(root, "checkout"), releases = join(root, "releases"), release = join(releases, "a1b2c3d4e5f6");
  mkdirSync(checkout); mkdirSync(releases);
  const git = (args: string[], cwd = checkout) => {
    const result = spawnSync("git", ["-c", "user.name=Fixture", "-c", "user.email=noreply@example.invalid", ...args], { cwd, encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" } });
    expect(result.status).toBe(0); return result.stdout.trim();
  };
  git(["init", "-q", "-b", "main"]);
  writeFileSync(join(checkout, "source.txt"), "fixture\n"); git(["add", "."]); git(["commit", "-qm", "fixture"]);
  const quarantined = () => existsSync(releaseQuarantineDir(releases)) ? readdirSync(releaseQuarantineDir(releases)) : [];
  return { root, checkout, releases, release, git, quarantined };
}

test("the quarantine sits beside releases, outside the tree release retention scans", () => {
  expect(releaseQuarantineDir("/srv/install/releases")).toBe("/srv/install/quarantine");
  expect(releaseQuarantineDir("/srv/install/releases/")).toBe("/srv/install/quarantine");
});

test("a registered worktree moves with Git and keeps its registration and contents", async () => {
  const h = fixture();
  h.git(["worktree", "add", "--detach", h.release, "HEAD"]);
  writeFileSync(join(h.release, "built.txt"), "kept");
  const result = await quarantineRelease(h.release, { checkout: h.checkout }, { scan: empty, now: NOW });
  expect("moved" in result).toBe(true);
  const moved = (result as { moved: string }).moved;
  expect(moved.startsWith(join(h.root, "quarantine", "a1b2c3d4e5f6-20260101T000000Z-"))).toBe(true);
  expect(existsSync(h.release)).toBe(false);
  expect(readFileSync(join(moved, "built.txt"), "utf8")).toBe("kept");
  expect(h.git(["worktree", "list", "--porcelain"])).toContain(`worktree ${moved}\n`);
  // The target's path is free for a fresh registration.
  h.git(["worktree", "add", "--detach", h.release, "HEAD"]);
  expect(h.git(["rev-parse", "HEAD"], h.release)).toBe(h.git(["rev-parse", "HEAD"]));
});

test("each failure keeps the directory in place with its reason", async () => {
  const cases: Array<[string, (h: ReturnType<typeof fixture>) => Parameters<typeof quarantineRelease>, RegExp]> = [
    ["the inventory fails", h => [h.release, { checkout: h.checkout }, { scan: async () => { throw new Error("helper deadline"); } }],
      /processes that may use it could not be inspected \(helper deadline\)/],
    ["a process could not be read", h => [h.release, { checkout: h.checkout }, { scan: async () => ({ ...(await empty()),
      uncertain: [{ pid: 4242, reason: "EACCES", roots: [h.releases] }] }) }], /process 4242 could not be inspected \(EACCES\)/],
    ["a process names it on its command line", h => [h.release, { checkout: h.checkout }, { scan: async () => ({ ...(await empty()),
      processes: [{ pid: 4343, namespace: "mnt:[1]", stamped: false, paths: [], references: [`${h.release}/scripts/gate-slot.sh`] }] }) }],
    /process 4343 uses it/],
    ["the pointer names it", h => {
      const pointer = join(h.root, "release.json");
      writeFileSync(pointer, JSON.stringify({ sha: "a".repeat(40), dir: h.release }));
      return [h.release, { checkout: h.checkout, releasePointer: pointer }, { scan: empty }];
    }, /it is the published release/],
    ["the pointer is damaged", h => {
      const pointer = join(h.root, "release.json");
      writeFileSync(pointer, "{");
      return [h.release, { checkout: h.checkout, releasePointer: pointer }, { scan: empty }];
    }, /the release pointer cannot be read/],
    ["it is replaced while the inventory runs", h => [h.release, { checkout: h.checkout }, { scan: async () => {
      renameSync(h.release, `${h.release}.replaced`); mkdirSync(h.release);
      writeFileSync(join(h.release, "built.txt"), "replacement");
      return empty();
    } }], /it changed while it was inspected/],
    ["the checkout cannot list its worktrees", h => [h.release, { checkout: join(h.root, "missing") }, { scan: empty }],
      /the checkout's worktrees cannot be listed/],
  ];
  for (const [name, setup, reason] of cases) {
    const h = fixture();
    mkdirSync(h.release);
    writeFileSync(join(h.release, "built.txt"), "foreign");
    const result = await quarantineRelease(...setup(h));
    expect({ name, result }).toMatchObject({ name, result: { kept: expect.stringMatching(reason) } });
    expect(existsSync(join(h.release, "built.txt"))).toBe(true);
    expect(h.quarantined()).toEqual([]);
  }
});

test("a symlink at the target's path is never followed or moved", async () => {
  const h = fixture();
  const elsewhere = join(h.root, "elsewhere"); mkdirSync(elsewhere);
  symlinkSync(elsewhere, h.release);
  expect(await quarantineRelease(h.release, { checkout: h.checkout }, { scan: empty })).toEqual({ kept: "it is not a directory" });
  expect(existsSync(elsewhere)).toBe(true);
});

test("the published pointer names another release: the refused directory moves", async () => {
  const h = fixture();
  mkdirSync(h.release);
  const pointer = join(h.root, "release.json");
  writeFileSync(pointer, JSON.stringify({ sha: "b".repeat(40), dir: join(h.releases, "bbbbbbbbbbbb") }));
  const result = await quarantineRelease(h.release, { checkout: h.checkout, releasePointer: pointer }, { scan: empty, now: NOW });
  expect("moved" in result).toBe(true);
  expect(existsSync(h.release)).toBe(false);
});

test.skipIf(process.platform !== "linux")("the real inventory finds a process working inside it", async () => {
  const h = fixture();
  mkdirSync(join(h.release, "nested"), { recursive: true });
  const holder = Bun.spawn(["sleep", "60"], { cwd: join(h.release, "nested"), stdout: "ignore", stderr: "ignore" });
  try {
    const scan = retentionProcessScan(h.release);
    expect(releaseHolder(scan, h.release)).toBe(`process ${holder.pid} uses it`);
    const result = await quarantineRelease(h.release, { checkout: h.checkout }, { scan: async directory => retentionProcessScan(directory) });
    expect(result).toEqual({ kept: `process ${holder.pid} uses it` });
    expect(existsSync(join(h.release, "nested"))).toBe(true);
  } finally { holder.kill("SIGKILL"); await holder.exited; }
  expect(releaseHolder(retentionProcessScan(h.release), h.release)).toBeNull();
});
