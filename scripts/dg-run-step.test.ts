import { afterEach, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { captureProcessIdentity, processIdentityMayRun, processIdentityStatus } from "../src/lib/processIdentity";
import { stopFixtureIdentity } from "../src/lib/testing/fixtureProcess";
import { removeAbandonedCopies, unreadBySourceCheck } from "./dg-run-step";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test("only the compiler and the linter go without evidence, prose and media; a test keeps every tracked file", () => {
  const files = ["evidence/run/a.json", "evidence/run/driver.ts", "docs/a.md", "docs/data.json", "docs/media/b.svg", "public/c.wav", "src/a.ts", "src/data.json", "bun.lock"];
  const left = ["evidence/run/a.json", "docs/a.md", "docs/media/b.svg", "public/c.wav"];
  expect([...unreadBySourceCheck(files, ["bunx", "tsc", "--noEmit"])]).toEqual(left);
  expect([...unreadBySourceCheck(files, ["bun", "scripts/eslint-changes.ts", "--base", "b", "src/a.ts"])]).toEqual(left);
  expect([...unreadBySourceCheck(files, ["bun", "scripts/local-gate-tests.ts", "--base", "b", "./src/a.test.ts"])]).toEqual([]);
});

/** A step whose dg-run holds the job until it is told to stop. */
function step(mode: "normal" | "detached" | "pipe" = "normal") {
  const root = mkdtempSync(path.join(tmpdir(), "dg-run-copy-")); roots.push(root);
  const repo = path.join(root, "repo"), scratch = path.join(root, "tmp"), dgRun = path.join(root, "dg-run"), launched = path.join(root, "launched"), entry = path.join(root, "entry.ts");
  mkdirSync(path.join(repo, "scripts/gate-runner"), { recursive: true }); mkdirSync(scratch);
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@invalid", ...args], { cwd: repo, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
  };
  git("init", "-q");
  writeFileSync(path.join(repo, "scripts/gate-slot.sh"), "#!/bin/bash\n"); writeFileSync(path.join(repo, "scripts/gate-runner/README"), "runner\n");
  git("add", "-A"); git("commit", "-qm", "base"); git("update-ref", "refs/remotes/origin/main", "HEAD");
  writeFileSync(dgRun, `#!/bin/bash
src=$PWD
for arg do
  [ "$previous" = -C ] && src=$arg
  case "$arg" in --list) exec git -C "$src" ls-files;; status) exit 0;; --) break;; esac
  previous=$arg
done
if [ "${mode}" != normal ]; then
  setsid bash -c 'trap "" INT TERM HUP; exec 8>"$1.slot"; flock 8; read -ra stat < /proc/$$/stat; echo "$$:\${stat[21]}" > "$1.tmp"; mv "$1.tmp" "$1"; exec sleep 60' transport "${launched}" &
  if [ "${mode}" = pipe ]; then exit 125; fi
  trap "" INT TERM
  wait
  exit 125
fi
trap 'exit 130' INT
touch ${JSON.stringify(launched)}
while [ -d ${JSON.stringify(root)} ] && [ -e ${JSON.stringify(launched)} ]; do sleep 0.05; done
`, { mode: 0o755 });
  writeFileSync(entry, `import { main } from ${JSON.stringify(path.join(import.meta.dir, "dg-run-step.ts"))};
process.exit(await main(process.argv.slice(2), process.env, process.cwd(), { privacy: async () => ({ ok: true }) }));`);
  const child = spawn(process.execPath, [entry, "--dg-run", dgRun, "--project", "p", "--report", path.join(root, "report.json"), "--", "true"],
    { cwd: repo, env: { ...process.env, TMPDIR: scratch }, stdio: "ignore" });
  const ended = new Promise<number | null>(resolve => child.once("exit", resolve));
  const copies = () => readdirSync(scratch).filter(name => name.startsWith("dg-run-step-"));
  const ready = async () => {
    const until = performance.now() + 20_000;
    while (!existsSync(launched) && child.exitCode === null && performance.now() < until) await Bun.sleep(10);
    expect(existsSync(launched)).toBe(true);
    expect(copies()).toHaveLength(1);
  };
  return { scratch, launched, child, ended, copies, ready };
}

test("a stopped step removes its copy before it exits", async () => {
  const f = step();
  await f.ready();
  // Its owner is alive, so another step starting beside it leaves it alone.
  removeAbandonedCopies(f.scratch);
  expect(f.copies()).toHaveLength(1);
  f.child.kill("SIGTERM");
  expect(await f.ended).toBe(143);
  expect(f.copies()).toEqual([]);
}, 30_000);

test("the next step removes the copy of one that was killed, and keeps a copy it cannot judge", async () => {
  const f = step();
  await f.ready();
  mkdirSync(path.join(f.scratch, "dg-run-step-abcdef"));
  f.child.kill("SIGKILL");
  await f.ended;
  rmSync(f.launched);
  expect(f.copies()).toHaveLength(2);
  removeAbandonedCopies(f.scratch);
  expect(f.copies()).toEqual(["dg-run-step-abcdef"]);
}, 30_000);

for (const mode of ["detached", "pipe"] as const) {
  test.if(process.platform === "linux")(`bounded cleanup drains the ${mode} transport even if it retains the client pipes`, async () => {
    const f = step(mode);
    await f.ready();
    // The transport records its own Linux start ticks before publishing readiness.
    const startIdentity = readFileSync(f.launched, "utf8").trim();
    const transport = captureProcessIdentity(Number(startIdentity.split(":")[0]), undefined, startIdentity);
    try {
      expect(processIdentityStatus(transport)).toBe("alive");
      expect(processIdentityMayRun(transport)).toBeTrue();
      expect(spawnSync("flock", ["-n", f.launched + ".slot", "true"]).status).toBe(1);
      if (mode === "detached") f.child.kill("SIGTERM");
      expect(await f.ended).toBe(mode === "detached" ? 143 : 75);
      expect(spawnSync("flock", ["-n", f.launched + ".slot", "true"]).status).toBe(0);
      expect(processIdentityMayRun(transport)).toBeFalse();
      expect(f.copies()).toEqual([]);
    } finally {
      await stopFixtureIdentity(transport);
    }
  }, 30_000);
}
