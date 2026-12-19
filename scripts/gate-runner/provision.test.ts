// scripts/gate-runner/provision.sh, run without root against a scratch home:
// the settings it derives (T22) and step 4, the mirror, the warm checkout and
// the refresh timer that once collided with provisioning's own checkout.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { processIdentityStatus, systemBootEpoch, type ProcessIdentity } from "../../src/lib/processIdentity";

const SCRIPT = path.join(import.meta.dir, "provision.sh");
const REAL_GIT = Bun.which("git")!;
const IDENTITY = { GIT_AUTHOR_NAME: "gate-test", GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_NAME: "gate-test", GIT_COMMITTER_EMAIL: "noreply@example.invalid" };
const FIXED_DATE = "2026-01-01T00:00:00Z";
// A step-4 case provisions up to twice and may hold a checkout for 3 s.
const STEP4_TIMEOUT_MS = 60_000;

const made: string[] = [];
const started: ProcessIdentity[] = [];
afterEach(() => {
  // Only the stand-in timer runs this test started, each by its recorded group
  // and only while that group's leader is still the process the stand-in recorded.
  for (const leader of started.splice(0)) {
    if (processIdentityStatus(leader) === "alive") { try { process.kill(-leader.pid, "SIGKILL"); } catch { /* already gone */ } }
  }
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function scratch(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gate-runner-provision-")));
  made.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync(REAL_GIT, args, {
    cwd, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE, ...IDENTITY } as unknown as NodeJS.ProcessEnv,
  });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

// T22
test("provision.sh derives slots from the smaller of the CPU and memory bounds", () => {
  const settings = (cpus: number, kb: number) => spawnSync("/bin/bash", [SCRIPT, "--print-settings"], {
    env: { PATH: process.env.PATH, LLV_PROVISION_CPUS: String(cpus), LLV_PROVISION_MEMTOTAL_KB: String(kb) } as unknown as NodeJS.ProcessEnv, encoding: "utf8",
  }).stdout;
  expect(settings(16, 32_083_512)).toBe(`LLV_GATE_SLOTS=2\nMemoryHigh=${32_083_512 - 4 * 1024 * 1024}K\n`);
  expect(settings(32, 128 * 1024 * 1024)).toBe(`LLV_GATE_SLOTS=4\nMemoryHigh=${124 * 1024 * 1024}K\n`);
  // Memory binds when it is the smaller bound: 12 GiB per slot.
  expect(settings(64, 32_083_512)).toBe(`LLV_GATE_SLOTS=2\nMemoryHigh=${32_083_512 - 4 * 1024 * 1024}K\n`);
  expect(settings(64, 24 * 1024 * 1024)).toBe(`LLV_GATE_SLOTS=1\nMemoryHigh=${20 * 1024 * 1024}K\n`);
  expect(settings(4, 8 * 1024 * 1024)).toBe(`LLV_GATE_SLOTS=1\nMemoryHigh=${4 * 1024 * 1024}K\n`);
});

/**
 * A runner home with stand-ins for what step 4 calls:
 * - `git` passes through, except that a checkout takes an exclusive marker the
 *   way git takes `.git/index.lock`, and a second checkout meanwhile fails with
 *   git's own message and records the overlap;
 * - `systemctl` records its calls, and starting the timer while it is stopped
 *   starts the refresh service at once, detached, as systemd does on a host
 *   that booted more than `OnBootSec` ago; it also notes what `~/warm` held at
 *   that moment;
 * - `~/.bun/bin/bun install` creates `node_modules`, or fails while
 *   `marks/bun-fails` exists.
 * With FIRE_TIMER_DURING_CHECKOUT, the first checkout also starts the service
 * and holds its marker until that refresh reaches its own checkout or 3 s pass.
 */
function runnerHost() {
  const dir = scratch();
  const home = path.join(dir, "home"), bin = path.join(dir, "bin"), marks = path.join(dir, "marks"), source = path.join(dir, "source");
  for (const sub of [home, bin, marks, source, path.join(home, ".bun", "bin"), path.join(dir, "tmp"), path.join(dir, "run")]) fs.mkdirSync(sub, { recursive: true });
  git(source, "init", "--quiet", "-b", "main");
  fs.writeFileSync(path.join(source, "bun.lock"), "{}\n");
  fs.writeFileSync(path.join(source, "README.md"), "one\n");
  git(source, "add", "-A");
  git(source, "commit", "--quiet", "--no-verify", "-m", "one");

  // systemd starts the service with no descriptor of its starter's: close
  // every one above standard error, or the service would share a lock its
  // starter holds.
  fs.writeFileSync(path.join(bin, "fire-timer"), `#!/bin/bash
for fd in /proc/$$/fd/*; do fd=\${fd##*/}; if (( fd > 2 )); then eval "exec $fd>&-"; fi; done
n=$(find "$MARKS" -maxdepth 1 -name 'timer-*.started' | wc -l)
: > "$MARKS/timer-$n.started"
setsid env -u FIRE_TIMER_DURING_CHECKOUT bash -c '"$HOME/bin/refresh-mirror" > "$MARKS/timer-'$n'.log" 2>&1; echo $? > "$MARKS/timer-'$n'.exit"' < /dev/null > /dev/null 2>&1 &
echo $! > "$MARKS/timer-$n.pid"
sed -E 's/^.*\) //' /proc/$!/stat 2>/dev/null | cut -d' ' -f20 > "$MARKS/timer-$n.start"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/bash
if [[ $1 == checkout ]]; then
  if ! mkdir "$MARKS/checkout" 2>/dev/null; then
    echo overlap >> "$MARKS/overlaps"
    echo "fatal: Unable to create '$PWD/.git/index.lock': File exists." >&2
    exit 128
  fi
  if [[ -n \${FIRE_TIMER_DURING_CHECKOUT:-} && ! -e $MARKS/fired-during-checkout ]]; then
    : > "$MARKS/fired-during-checkout"
    fire-timer
    for _ in $(seq 30); do [[ -e $MARKS/overlaps ]] && break; sleep 0.1; done
  fi
  "$REAL_GIT" "$@"; status=$?
  rmdir "$MARKS/checkout"
  exit $status
fi
exec "$REAL_GIT" "$@"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "systemctl"), `#!/bin/bash
echo "$*" >> "$MARKS/systemctl"
if [[ "$*" == "--user enable --now refresh-mirror.timer" && ! -e $MARKS/timer-active ]]; then
  : > "$MARKS/timer-active"
  { "$REAL_GIT" -C "$HOME/warm" rev-parse HEAD origin/main; [[ -d $HOME/warm/node_modules ]] && echo installed || echo not-installed; } > "$MARKS/at-enable" 2>&1
  fire-timer
fi
`, { mode: 0o755 });
  fs.writeFileSync(path.join(home, ".bun", "bin", "bun"), `#!/bin/bash
[[ $1 == install ]] || exit 2
[[ -e $MARKS/bun-fails ]] && { echo "bun: install failed" >&2; exit 1; }
echo "$PWD" >> "$MARKS/installs"
mkdir -p node_modules
`, { mode: 0o755 });

  const env = (extra: Record<string, string> = {}) => ({
    PATH: `${bin}:/usr/bin:/bin`, HOME: home, MARKS: marks, REAL_GIT, TMPDIR: path.join(dir, "tmp"), XDG_RUNTIME_DIR: path.join(dir, "run"),
    LLV_STATE_DIR: path.join(dir, "state"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...IDENTITY, ...extra,
  }) as unknown as NodeJS.ProcessEnv;
  const provision = (extra: Record<string, string> = {}) => {
    const run = spawnSync("/bin/bash", [SCRIPT, "--warm", "--repository", source], { cwd: dir, env: env(extra), encoding: "utf8", timeout: 60_000 });
    for (const name of fs.readdirSync(marks)) {
      const match = /^timer-(\d+)\.pid$/.exec(name);
      if (!match) continue;
      // The stand-in records its run's start ticks while it runs; a run that ended first records none and is never signalled.
      const pid = Number(fs.readFileSync(path.join(marks, name), "utf8"));
      const ticks = read(`timer-${match[1]}.start`)?.trim();
      if (!started.some(leader => leader.pid === pid)) started.push({ pid, startIdentity: ticks ? `${pid}:${ticks}` : null, bootEpoch: systemBootEpoch() });
    }
    return run;
  };
  const read = (name: string) => fs.existsSync(path.join(marks, name)) ? fs.readFileSync(path.join(marks, name), "utf8") : null;
  /** The exit status of every refresh the stand-in timer started, once all have ended. */
  const timerExits = async () => {
    const names = fs.readdirSync(marks).filter(name => /^timer-\d+\.started$/.test(name)).sort();
    const deadline = Date.now() + 30_000;
    while (names.some(name => read(name.replace(".started", ".exit")) === null) && Date.now() < deadline) await Bun.sleep(50);
    return names.map(name => {
      const exit = read(name.replace(".started", ".exit"));
      return exit === null ? `still running: ${read(name.replace(".started", ".log"))}` : `${exit.trim()}${exit.trim() === "0" ? "" : `: ${read(name.replace(".started", ".log"))}`}`;
    });
  };
  // The written files by inode, time and mode; the mirror, which every
  // refresh fetches into, by inode alone: it is never cloned again.
  const files = () => ({
    ...Object.fromEntries([
      path.join(home, "bin", "refresh-mirror"),
      path.join(home, ".config", "systemd", "user", "refresh-mirror.service"),
      path.join(home, ".config", "systemd", "user", "refresh-mirror.timer"),
    ].map(file => { const stat = fs.statSync(file); return [path.relative(home, file), `${stat.ino}:${stat.mtimeMs}:${stat.mode.toString(8)}`]; })),
    mirror: fs.statSync(path.join(home, "mirror", "delegatus.git")).ino,
  });
  return { home, marks, source, provision, read, timerExits, files };
}

test("on a fresh host the timer starts only after the first checkout and install, so its immediate refresh never meets provisioning's", async () => {
  const host = runnerHost();
  const main = git(host.source, "rev-parse", "HEAD");
  const run = host.provision();
  expect(run.stderr).toBe("");
  expect(run.status).toBe(0);
  // When the timer started, ~/warm was already at main and installed.
  expect(host.read("at-enable")).toBe(`${main}\n${main}\ninstalled\n`);
  expect(await host.timerExits()).toEqual(["0"]);
  expect(host.read("overlaps")).toBeNull();
  expect(git(path.join(host.home, "warm"), "rev-parse", "HEAD")).toBe(main);
  expect(host.read("systemctl")).toBe("--user daemon-reload\n--user enable --now refresh-mirror.timer\n");
  expect(fs.readFileSync(path.join(host.home, ".config", "systemd", "user", "refresh-mirror.timer"), "utf8")).toBe("[Timer]\nOnBootSec=1min\nOnUnitActiveSec=5min\n[Install]\nWantedBy=timers.target\n");
  expect(fs.readFileSync(path.join(host.home, ".config", "systemd", "user", "refresh-mirror.service"), "utf8")).toBe("[Service]\nType=oneshot\nExecStart=%h/bin/refresh-mirror\n");
}, STEP4_TIMEOUT_MS);

test("a second run while the timer is active waits for a refresh the timer starts during its checkout, and rewrites none of its files", async () => {
  const host = runnerHost();
  expect(host.provision().status).toBe(0);
  expect(await host.timerExits()).toEqual(["0"]);
  const before = host.files();
  fs.writeFileSync(path.join(host.source, "README.md"), "two\n");
  git(host.source, "commit", "--quiet", "--no-verify", "-am", "two");
  const main = git(host.source, "rev-parse", "HEAD");

  const run = host.provision({ FIRE_TIMER_DURING_CHECKOUT: "1" });
  expect(run.stderr).toBe("");
  expect(run.status).toBe(0);
  expect(host.read("fired-during-checkout")).toBe("");
  // The timer's refresh ran after provisioning's, not beside it.
  expect(await host.timerExits()).toEqual(["0", "0"]);
  expect(host.read("overlaps")).toBeNull();
  expect(git(path.join(host.home, "warm"), "rev-parse", "HEAD")).toBe(main);
  expect(host.files()).toEqual(before);
  // bun.lock did not change and node_modules exists: one install in all.
  expect(host.read("installs")).toBe(`${path.join(host.home, "warm")}\n`);
}, STEP4_TIMEOUT_MS);

test("a first install that fails leaves the timer stopped, and the next run starts it after a complete install", async () => {
  const host = runnerHost();
  fs.writeFileSync(path.join(host.marks, "bun-fails"), "");
  const failed = host.provision();
  expect(failed.status).not.toBe(0);
  expect(failed.stderr).toContain("bun: install failed");
  expect(host.read("systemctl")).toBeNull();
  expect(host.read("timer-active")).toBeNull();
  expect(fs.existsSync(path.join(host.home, "warm", "node_modules"))).toBeFalse();

  fs.rmSync(path.join(host.marks, "bun-fails"));
  const main = git(host.source, "rev-parse", "HEAD");
  const run = host.provision();
  expect(run.status).toBe(0);
  expect(host.read("at-enable")).toBe(`${main}\n${main}\ninstalled\n`);
  expect(await host.timerExits()).toEqual(["0"]);
  expect(host.read("overlaps")).toBeNull();
}, STEP4_TIMEOUT_MS);
