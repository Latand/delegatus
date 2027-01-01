import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isolatedEnvironment } from "../../../scripts/local-gate";
import { DISK_CLEANER_COOLDOWN_MS, SCRATCH_YIELD_MS, diskCleanerFreeShare, diskCleanerThreshold, measureCleanerSpace, needsCleaning } from "./diskController";

const NOW = Date.UTC(2031, 10, 23, 18);
const PROJECT = "repo-cleaner-fixture";

test("the cleaner threshold is configurable in decimal GB", () => {
  expect(diskCleanerThreshold({})).toBe(150e9);
  expect(diskCleanerThreshold({ LLV_CLEANER_FREE_GB: "12.5" })).toBe(12.5e9);
  expect(diskCleanerThreshold({ LLV_CLEANER_FREE_GB: "-1" })).toBe(150e9);
});

test("a pass starts while a large disk still has a fifth free; the warning level stays the emergency tier", () => {
  const TB = 1e12, GB = 1e9;
  const volume = (freeBytes: number, level: "ok" | "warning" = "ok", totalBytes: number | null = 1.87 * TB) =>
    ({ at: new Date(NOW).toISOString(), episode: null, volumes: [{ volume: "root", roles: ["state"], freeBytes, totalBytes: totalBytes ?? undefined, level }],
      consumers: [], warningBytes: 100 * 1024 ** 3, criticalBytes: 10 * 1024 ** 3 });
  const threshold = diskCleanerThreshold({}), share = diskCleanerFreeShare({});
  expect(share).toBe(0.2);
  // 190 GB of 1.87 TB is above the absolute 150 GB and below a fifth of the disk.
  expect(needsCleaning(volume(190 * GB), threshold, [], share)).toBeTrue();
  expect(needsCleaning(volume(684 * GB), threshold, [], share)).toBeFalse();
  // A reading of the same volume is judged against the size pressure reported.
  expect(needsCleaning(volume(684 * GB), threshold, [{ volume: "root", roles: ["state"], freeBytes: 300 * GB }], share)).toBeTrue();
  // Without a known size only the absolute floor applies.
  expect(needsCleaning(volume(190 * GB, "ok", null), threshold, [], share)).toBeFalse();
  expect(needsCleaning(volume(140 * GB, "ok", null), threshold, [], share)).toBeTrue();
  // Turning the tier off keeps the absolute floor and the warning level.
  expect(diskCleanerFreeShare({ LLV_CLEANER_FREE_PERCENT: "0" })).toBe(0);
  expect(needsCleaning(volume(190 * GB), threshold, [], 0)).toBeFalse();
  expect(needsCleaning(volume(684 * GB, "warning"), threshold, [], 0)).toBeTrue();
  expect(diskCleanerFreeShare({ LLV_CLEANER_FREE_PERCENT: "120" })).toBe(0.2);
});

test("a pressure reading through a host-only view is retained before and becomes unknown when its view disappears", () => {
  const pressure = { at: new Date(NOW).toISOString(), episode: "host-view-episode",
    volumes: [{ volume: "host-only-volume", roles: ["temp"], freeBytes: 42, level: "warning" as const, views: ["mnt:[host]:fixture"] }],
    consumers: [], warningBytes: 100, criticalBytes: 10 };
  expect(measureCleanerSpace(pressure, true)).toContainEqual({ volume: "host-only-volume", roles: ["temp"], freeBytes: 42 });
  expect(measureCleanerSpace(pressure, false)).toContainEqual({ volume: "host-only-volume", roles: ["temp"], freeBytes: null });
});

test("unchanged zero-byte passes back off across restarts and wake on a retained root change or audit", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disk-cleaner-backoff-"));
  const env = isolatedEnvironment(root, process.env);
  env.LLV_STATE_DIR = path.join(env.TMPDIR!, "state");
  delete env.PORT;
  const kept = path.join(env.LLV_STATE_DIR, "scratch", "fixture");
  fs.mkdirSync(kept, { recursive: true });
  const run = async (beat: number) => {
    const command = `
      import { reconcileAutomaticDiskCleaner } from "./src/lib/cleaner/diskController";
      import { readDiskCleanerPass } from "./src/lib/cleaner/diskState";
      const [at, kept] = process.argv.slice(1);
      const pressure = { at: new Date(+at).toISOString(), episode: "fixture",
        volumes: [{ volume: "fixture", roles: ["temp"], freeBytes: 1, level: "warning" }],
        consumers: [], warningBytes: 10, criticalBytes: 1 };
      let walks = 0;
      await reconcileAutomaticDiskCleaner(pressure, {
        now: () => +at, active: () => true, project: async () => "fixture", card: async () => true,
        env: { LLV_CLEANER: "dry-run" },
        measure: () => [{ volume: "fixture", roles: ["temp"], freeBytes: 1 }],
        releases: async () => ({ kept: [], errors: 0 }),
        sweep: async request => ({ kept: request.class === "attempt-temp"
          ? (++walks, [{ path: kept, reason: "fixture hold", bytes: 4096 }]) : [], errors: 0, next: null, more: false }),
      });
      console.log(JSON.stringify({ walks, retry: readDiskCleanerPass()?.finished?.retained?.retryAt }));
    `;
    const child = Bun.spawn([process.execPath, "-e", command, String(NOW + beat * DISK_CLEANER_COOLDOWN_MS), kept], {
      env, stdout: "pipe", stderr: "pipe",
    });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, err).toBe(0);
    return JSON.parse(out.trim().split("\n").at(-1)!);
  };
  try {
    expect((await run(0)).walks).toBe(1);
    expect(await run(1)).toEqual({ walks: 1, retry: NOW + 5 * DISK_CLEANER_COOLDOWN_MS });
    expect((await run(2)).walks).toBe(0);
    fs.writeFileSync(path.join(kept, "changed"), "data");
    expect((await run(3)).walks).toBe(1);
    expect((await run(6)).walks).toBe(0);
    expect((await run(7)).walks).toBe(1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("a contended slice resumes the same cleaner pass and selection on the short retry", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disk-cleaner-resume-"));
  const env = isolatedEnvironment(root, process.env);
  env.LLV_STATE_DIR = path.join(env.TMPDIR!, "state"); delete env.PORT;
  const child = Bun.spawn([process.execPath, "-e", `
    import { reconcileAutomaticDiskCleaner } from "./src/lib/cleaner/diskController";
    import { readDiskCleanerPass } from "./src/lib/cleaner/diskState";
    import { SweepWalkDeferred } from "./src/lib/pipelines/sweepWalkAdmission";
    let at = 100000, evidence = 0, scratch = 0;
    const pressure = { at: new Date(at).toISOString(), episode: "fixture", volumes: [
      { volume: "fixture", roles: ["temp"], freeBytes: 1, level: "warning" }], consumers: [], warningBytes: 10, criticalBytes: 1 };
    const ports = { now: () => at, active: () => true, project: async () => "fixture", card: async () => true,
      env: { LLV_CLEANER: "dry-run" }, measure: () => [{ volume: "fixture", roles: ["temp"], freeBytes: 1 }],
      releases: async () => ({ kept: [], errors: 0 }), sweep: async request => {
        if (request.class === "evidence" && evidence++ === 0) throw new SweepWalkDeferred("busy");
        if (request.class === "attempt-temp") scratch++;
        return { kept: [], errors: 0, next: null, more: false };
      } };
    await reconcileAutomaticDiskCleaner(pressure, ports);
    const interrupted = readDiskCleanerPass();
    at += 30001; pressure.at = new Date(at).toISOString();
    await reconcileAutomaticDiskCleaner(pressure, ports);
    console.log(JSON.stringify({ interrupted, final: readDiskCleanerPass(), evidence, scratch }));
  `], { env, stdout: "pipe", stderr: "pipe" });
  try {
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, err).toBe(0);
    const result = JSON.parse(out.trim().split("\n").at(-1)!);
    expect(result.interrupted).toMatchObject({ id: expect.any(String), deferredAt: expect.any(Number), evidenceSlices: 0 });
    expect(result.final).toMatchObject({ id: result.interrupted.id, finished: { incomplete: false } });
    expect(result).toMatchObject({ evidence: 2, scratch: 1 });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("a late deferral resumes only the outstanding phase and keeps its accumulated result", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disk-cleaner-late-resume-"));
  const env = isolatedEnvironment(root, process.env);
  env.LLV_STATE_DIR = path.join(env.TMPDIR!, "state"); delete env.PORT;
  const child = Bun.spawn([process.execPath, "-e", `
    import { reconcileAutomaticDiskCleaner } from "./src/lib/cleaner/diskController";
    import { readDiskCleanerPass } from "./src/lib/cleaner/diskState";
    import { SweepWalkDeferred } from "./src/lib/pipelines/sweepWalkAdmission";
    let at = 100000, releases = 0, evidence = 0, scratch = 0;
    const pressure = { at: new Date(at).toISOString(), episode: "fixture", volumes: [
      { volume: "fixture", roles: ["temp"], freeBytes: 1, level: "warning" }], consumers: [], warningBytes: 10, criticalBytes: 1 };
    const ports = { now: () => at, active: () => true, project: async () => "fixture", card: async () => true,
      env: { LLV_CLEANER: "dry-run" }, measure: () => [{ volume: "fixture", roles: ["temp"], freeBytes: 1 }],
      releases: async () => { releases++; return { kept: [{ path: "/held", reason: "release hold", bytes: 4 }], errors: 2 }; },
      sweep: async request => {
        if (request.class === "owners") return { kept: [], errors: 0, next: null, more: false };
        if (request.class === "evidence") { evidence++; return { kept: [{ path: "/evidence", reason: "evidence hold", bytes: 5 }], errors: 3, next: null, more: false }; }
        scratch++;
        if (scratch === 1) throw new SweepWalkDeferred("busy");
        return { kept: [{ path: "/scratch", reason: "scratch hold", bytes: 6 }], errors: 4, next: null, more: false };
      } };
    await reconcileAutomaticDiskCleaner(pressure, ports);
    const held = readDiskCleanerPass(); at += 30001; pressure.at = new Date(at).toISOString();
    await reconcileAutomaticDiskCleaner(pressure, ports);
    console.log(JSON.stringify({ held, final: readDiskCleanerPass(), releases, evidence, scratch }));
  `], { env, stdout: "pipe", stderr: "pipe" });
  try {
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, err).toBe(0);
    const result = JSON.parse(out.trim().split("\n").at(-1)!);
    expect(result.held).toMatchObject({ phase: "scratch", errors: 5 });
    expect(result.held.kept.map((row: { path: string }) => row.path)).toEqual(expect.arrayContaining(["/evidence", "/held"]));
    expect(result).toMatchObject({ releases: 1, evidence: 1, scratch: 2, final: { finished: { errors: 9 } } });
    expect(result.final.finished.kept.map((row: { path: string }) => row.path)).toEqual(expect.arrayContaining(["/held", "/evidence", "/scratch"]));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

for (const [from, to] of [["on", "dry-run"], ["dry-run", "on"]] as const) test(`a switch from ${from} to ${to} interrupts the deferred pass and removes under ${to} only`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disk-cleaner-current-mode-"));
  const env = isolatedEnvironment(root, process.env);
  env.LLV_STATE_DIR = path.join(env.TMPDIR!, "state"); env.LLV_CLEANER = from; delete env.PORT;
  const child = Bun.spawn([process.execPath, "-e", `
    import { reconcileAutomaticDiskCleaner } from "./src/lib/cleaner/diskController";
    import { diskCleanerAllowed, readDiskCleanerPass } from "./src/lib/cleaner/diskState";
    import { SweepWalkDeferred } from "./src/lib/pipelines/sweepWalkAdmission";
    let at = 100000, attempts = 0;
    const pressure = { at: new Date(at).toISOString(), episode: "fixture", volumes: [
      { volume: "fixture", roles: ["temp"], freeBytes: 1, level: "warning" }], consumers: [], warningBytes: 10, criticalBytes: 1 };
    const settings = { LLV_CLEANER: ${JSON.stringify(from)} };
    process.env.LLV_CLEANER = settings.LLV_CLEANER;
    const guard = [];
    const ports = { now: () => at, active: () => true, project: async () => "fixture", card: async () => true,
      env: settings, measure: () => [{ volume: "fixture", roles: ["temp"], freeBytes: 1 }],
      releases: async () => ({ kept: [], errors: 0 }), sweep: async request => {
        // The guard every removal asks, for the slice the helper was just sent.
        guard.push([readDiskCleanerPass().mode, diskCleanerAllowed(request.id)]);
        if (request.class === "owners") return { kept: [], errors: 0, next: null, more: false };
        if (++attempts === 1) throw new SweepWalkDeferred("busy");
        return { kept: [], errors: 0, next: null, more: false };
      } };
    await reconcileAutomaticDiskCleaner(pressure, ports);
    const interrupted = readDiskCleanerPass(); at += 30001; pressure.at = new Date(at).toISOString();
    process.env.LLV_CLEANER = settings.LLV_CLEANER = ${JSON.stringify(to)};
    // A slice of the deferred pass that is still on its way may remove nothing.
    const stale = diskCleanerAllowed(interrupted.id);
    const first = guard.length;
    await reconcileAutomaticDiskCleaner(pressure, ports);
    console.log(JSON.stringify({ interrupted, final: readDiskCleanerPass(), attempts, stale, before: guard.slice(0, first), after: guard.slice(first) }));
  `], { env, stdout: "pipe", stderr: "pipe" });
  try {
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, err).toBe(0);
    const result = JSON.parse(out.trim().split("\n").at(-1)!);
    expect(result.interrupted).toMatchObject({ mode: from, deferredAt: expect.any(Number) });
    expect(result.stale).toBe(false);
    expect(result.before).toEqual([[from, true], [from, true]]);
    expect(result.after.length).toBeGreaterThan(0);
    expect((result.after as [string, boolean][]).every(([mode, allowed]) => mode === to && allowed)).toBe(true);
    expect(result.final).toMatchObject({ mode: to, finished: { incomplete: false } });
    expect(result.final.id).not.toBe(result.interrupted.id);
    expect(result.attempts).toBe(3);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("critical pressure wakes the cleaner during unchanged warning backoff", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disk-cleaner-critical-wake-"));
  const env = isolatedEnvironment(root, process.env);
  env.LLV_STATE_DIR = path.join(env.TMPDIR!, "state"); delete env.PORT;
  const run = async (minutes: number, free: number, level: "warning" | "critical" | "unknown", volume = "fixture") => {
    const child = Bun.spawn([process.execPath, "-e", `
      import { reconcileAutomaticDiskCleaner } from "./src/lib/cleaner/diskController";
      import { readDiskCleanerPass } from "./src/lib/cleaner/diskState";
      const at = ${NOW} + ${minutes} * 60000, free = ${free}, level = ${JSON.stringify(level)}, volume = ${JSON.stringify(volume)};
      const pressure = { at: new Date(at).toISOString(), episode: "same-episode",
        volumes: [{ volume, roles: ["temp"], freeBytes: free, level }], consumers: [], warningBytes: 10, criticalBytes: 1 };
      let releases = 0;
      await reconcileAutomaticDiskCleaner(pressure, { now: () => at, active: () => true, project: async () => "fixture", card: async () => true,
        env: { LLV_CLEANER: "dry-run" }, measure: () => [{ volume, roles: ["temp"], freeBytes: free }],
        releases: async () => { releases++; return { kept: [], errors: 0 }; },
        sweep: async () => ({ kept: [], errors: 0, next: null, more: false }) });
      const pass = readDiskCleanerPass();
      console.log(JSON.stringify({ releases, pass: pass?.id, pressureLevels: pass?.finished?.pressureLevels }));
    `], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, err).toBe(0);
    return JSON.parse(out.trim().split("\n").at(-1)!);
  };
  try {
    const first = await run(0, 2.25 * 1024 ** 3, "warning");
    const second = await run(15, 2.25 * 1024 ** 3, "warning");
    expect(first.releases).toBe(1);
    expect(second.releases).toBe(1);
    expect((await run(20, 2.25 * 1024 ** 3, "warning")).pass).toBe(second.pass);
    expect((await run(20, 1.75 * 1024 ** 3, "critical")).releases).toBe(1);
    expect((await run(21, 1.75 * 1024 ** 3, "warning")).releases).toBe(0);
    expect((await run(22, 1.75 * 1024 ** 3, "critical", "new-critical-volume")).releases).toBe(1);
    const unreadable = await run(30, 1.75 * 1024 ** 3, "unknown", "unknown-volume");
    expect(unreadable.releases).toBe(1);
    expect(unreadable.pressureLevels).toEqual({ "unknown-volume": "unknown" });
    expect((await run(45, 1.75 * 1024 ** 3, "critical", "unknown-volume")).releases).toBe(1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("pressure admission, cooldown, journal and seat report survive Viewer restarts", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "disk-cleaner-controller-"));
  const env = isolatedEnvironment(root, process.env);
  env.LLV_STATE_DIR = path.join(env.TMPDIR!, "state");
  delete env.LLV_CLEANER;
  delete env.LLV_CLEANER_FREE_GB;
  delete env.PORT;
  const run = async (at: number, free: number, level: string, volume = "pressure-mount") => {
    const child = Bun.spawn([process.execPath, "-e", `
      import { reconcileAutomaticDiskCleaner } from "./src/lib/cleaner/diskController";
      import { cleanerJournal } from "./src/lib/cleaner/diskJournal";
      import { diskCleanerReport, diskCleanerSignals } from "./src/lib/cleaner/diskReport";
      import { readDiskCleanerPass } from "./src/lib/cleaner/diskState";
      import { ensureSeatTickCard } from "./src/lib/monitor/seatTickController";
      import { loadTasksForList } from "./src/lib/tasks/store";
      const at = ${at}, free = ${free}, project = ${JSON.stringify(PROJECT)};
      const pressure = { at: new Date(at).toISOString(), episode: null,
        volumes: [{ volume: ${JSON.stringify(volume)}, roles: ["worktrees"], freeBytes: free, level: ${JSON.stringify(level)} }],
        consumers: [], warningBytes: 0, criticalBytes: 0 };
      let releases = 0, cards = 0;
      const ports = {
        now: () => at, active: () => true, project: async () => project,
        measure: observed => [
          { volume: "fixture", roles: ["state"], freeBytes: free + releases * 4096 },
          ...observed.volumes.map(volume => ({ volume: volume.volume!, roles: volume.roles, freeBytes: free + releases * 4096 })),
        ],
        card: async pass => {
          cards++;
          return ensureSeatTickCard(project, { ref: "seat-disk-pressure", kind: "disk-pressure",
            instance: pass.id, state: "resolved", detail: diskCleanerReport(pass), cleanupReport: "success" }, pressure.at);
        },
        releases: async id => {
          releases++;
          const journal = cleanerJournal(id, "release");
          journal("intent", "/fixture/release", 4096, "verified release");
          journal("removed", "/fixture/release", 4096, "verified release");
          await Bun.sleep(20);
          return { kept: [{ path: "/fixture/running", bytes: 8192, reason: "serving" }], errors: 0 };
        },
        sweep: async () => ({ kept: [], errors: 0, next: null, more: false }),
      };
      await Promise.all([reconcileAutomaticDiskCleaner(pressure, ports), reconcileAutomaticDiskCleaner(pressure, ports)]);
      const pass = readDiskCleanerPass();
      if (pass?.finished) ensureSeatTickCard(project, { ref: "seat-disk-pressure", kind: "disk-pressure",
        instance: pass.id, state: "open", detail: "A stale pressure observation" }, pressure.at);
      console.log(JSON.stringify({ releases, cards, pass: readDiskCleanerPass(),
        signals: await diskCleanerSignals(project), other: await diskCleanerSignals("repo-other"), tasks: loadTasksForList() }));
    `], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, err).toBe(0);
    return JSON.parse(out.trim().split("\n").at(-1)!);
  };
  try {
    expect((await run(NOW, 150e9, "ok")).releases).toBe(0);
    const first = await run(NOW + 1, 150e9 - 1, "ok");
    expect(first).toMatchObject({ releases: 1, cards: 1, other: [],
      pass: { finished: { removed: { release: 4096 }, uncertain: 0 } },
      tasks: [{ project: PROJECT, status: "done", board: "hidden" }] });
    expect(first.signals).toEqual([expect.objectContaining({
      id: `disk-cleaner:${first.pass.id}`, actionable: false, label: expect.stringContaining("running (0.00 GiB, serving)"),
    })]);
    expect(first.pass.before).toContainEqual({ volume: "pressure-mount", roles: ["worktrees"], freeBytes: 150e9 - 1 });
    expect(first.pass.finished.after).toContainEqual({ volume: "pressure-mount", roles: ["worktrees"], freeBytes: 150e9 - 1 + 4096 });
    expect(first.signals[0].label).toContain("worktrees 139.70 GiB → 139.70 GiB");
    expect(first.tasks[0].text).toContain("Прибирання диска завершено");
    const duringCooldown = await run(NOW + DISK_CLEANER_COOLDOWN_MS, 1e9, "critical");
    expect(duringCooldown.releases).toBe(1);
    expect(duringCooldown.pass.id).not.toBe(first.pass.id);
    const newlyCritical = await run(NOW + DISK_CLEANER_COOLDOWN_MS + 1, 1e9, "critical", "new-critical-volume");
    expect(newlyCritical.releases).toBe(1);
    expect(newlyCritical.pass.id).not.toBe(duringCooldown.pass.id);
    const later = await run(NOW + 1 + DISK_CLEANER_COOLDOWN_MS, 170e9, "warning", "new-critical-volume");
    expect(later.releases).toBe(0);
    expect(later.pass.id).toBe(newlyCritical.pass.id);
    expect(later.signals).toHaveLength(3);
    const rows = fs.readFileSync(path.join(env.LLV_STATE_DIR!, "disk-cleaner", `${first.pass.id}.ndjson`), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
    expect(rows).toEqual(["intent", "removed"].map(phase => expect.objectContaining({
      phase, class: "release", path: "/fixture/release", bytes: 4096, proof: "verified release",
    })));
    const interruptedId = createHash("sha256").update("interrupted cleaner fixture").digest("hex").slice(0, 36);
    const cleaner = path.join(env.LLV_STATE_DIR!, "disk-cleaner");
    fs.writeFileSync(path.join(cleaner, "latest.json"), JSON.stringify({
      id: interruptedId, project: PROJECT, episode: null, mode: "on", startedAt: NOW, before: [],
    }));
    fs.writeFileSync(path.join(cleaner, `${interruptedId}.ndjson`), JSON.stringify({
      phase: "intent", path: "/fixture/interrupted", class: "attempt-temp", bytes: 16384, proof: "verified scratch",
    }) + "\n");
    const interrupted = await run(NOW + 2 * DISK_CLEANER_COOLDOWN_MS, 1e9, "warning");
    expect(interrupted).toMatchObject({ releases: 0, cards: 1, pass: {
      id: interruptedId, finished: { incomplete: true, uncertain: 1, removed: { "attempt-temp": 0 } },
    } });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

/** One Viewer process per call: the cleaner state, its ledger and the operator's
 * switch must survive each restart. */
function restartedViewer(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const env = isolatedEnvironment(root, process.env);
  env.LLV_STATE_DIR = path.join(env.TMPDIR!, "state"); delete env.PORT; delete env.LLV_CLEANER;
  const run = async (script: string, at: number) => {
    const child = Bun.spawn([process.execPath, "-e", `
      import fs from "node:fs";
      import { reconcileAutomaticDiskCleaner } from "./src/lib/cleaner/diskController";
      import { diskCleanerAllowed, readDiskCleanerPass } from "./src/lib/cleaner/diskState";
      import { cleanerAuditPending, cleanerJournal, cleanerJournalFile, diskCleanerReportsFile, settleCleanerAudit } from "./src/lib/cleaner/diskJournal";
      import { diskCleanerSignals, reconcileDiskCleanerReport } from "./src/lib/cleaner/diskReport";
      import { clearBackoff, passState } from "./src/lib/maintenance/passLedger";
      import { seatTickSignalVersion } from "./src/lib/monitor/seatTick";
      import { updateOperatorSettings } from "./src/lib/operator/settings";
      let at = ${at};
      const calls = [];
      const empty = { kept: [], errors: 0, next: null, more: false };
      const pressure = (level = "warning", episode = "fixture") => ({ at: new Date(at).toISOString(), episode,
        volumes: [{ volume: "fixture", roles: ["temp"], freeBytes: 1, level }], consumers: [], warningBytes: 10, criticalBytes: 1 });
      const ports = overrides => ({ now: () => at, active: () => true, project: async () => "fixture", card: async () => true,
        measure: () => [{ volume: "fixture", roles: ["temp"], freeBytes: 1 }],
        releases: async () => { calls.push("releases"); return { kept: [], errors: 0 }; },
        sweep: async request => { calls.push(request.class); return empty; }, ...overrides });
      const output = value => console.log(JSON.stringify({ ...value, calls, pass: readDiskCleanerPass(), ledger: passState("disk-cleaner") }));
      const rows = id => fs.readFileSync(cleanerJournalFile(id), "utf8").trim().split("\\n").filter(Boolean).map(line => JSON.parse(line));
      ${script}
    `], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(code, err).toBe(0);
    return JSON.parse(out.trim().split("\n").at(-1)!);
  };
  return { root, run };
}

const HOUR = 60 * 60_000;

test("the pass journal explains each counted error, and the seat keeps distinct space readings and confirmed removals", async () => {
  const { root, run } = restartedViewer("disk-cleaner-error-journal-");
  try {
    const result = await run(`
      let after = false;
      await reconcileAutomaticDiskCleaner(pressure(), ports({
        measure: () => after ? [] : [1024 ** 3, 1024 ** 3, 2 * 1024 ** 3].map((freeBytes, index) => ({
          volume: "fixture-" + index, roles: ["temp"], freeBytes,
        })),
        releases: async id => {
          const audit = cleanerJournal(id, "release");
          audit("intent", "fixture/removed", 1024 ** 3, "validated fixture");
          audit("removed", "fixture/removed", 1024 ** 3, "validated fixture");
          audit("intent", "fixture/pending", 4096, "pending fixture");
          return { kept: [], errors: 2, errorDetails: [
            { path: "fixture/pending", reason: "release cleanup refused access" },
            { reason: "release registration update failed" },
          ] };
        },
        sweep: async request => {
          if (request.class === "evidence") throw new Error("evidence ledger read failed");
          if (request.class !== "attempt-temp") return empty;
          after = true;
          return { ...empty, errors: 1,
            errorDetails: [{ path: "fixture/scratch", reason: "scratch directory could not be read" }] };
        },
      }));
      const { id } = readDiskCleanerPass();
      const [first] = await diskCleanerSignals("fixture");
      await settleCleanerAudit({ passId: id, proof: "pending fixture" }, "release", "fixture/pending", "refused");
      await reconcileDiskCleanerReport(id);
      const [replayed] = await diskCleanerSignals("fixture");
      output({ rows: rows(id), first: first.label, replayed: replayed.label,
        archived: JSON.parse(fs.readFileSync(diskCleanerReportsFile(), "utf8"))[0].finished });
    `, NOW);
    expect(result.pass.finished).toMatchObject({ errors: 4, missingErrorDetails: 0, uncertain: 1, removed: { release: 1024 ** 3 } });
    expect(result.archived).toMatchObject({ errors: 4, missingErrorDetails: 0, uncertain: 0, removed: { release: 1024 ** 3 } });
    expect(result.rows.filter((row: { phase: string }) => row.phase === "error")).toEqual([
      { phase: "error", number: 1, operation: "release retention", path: "fixture/pending", reason: "release cleanup refused access" },
      { phase: "error", number: 2, operation: "release retention", reason: "release registration update failed" },
      { phase: "error", number: 3, operation: "evidence retention", reason: "evidence ledger read failed" },
      { phase: "error", number: 4, operation: "attempt-temp retirement", path: "fixture/scratch", reason: "scratch directory could not be read" },
    ].map(row => ({ ...row, at: new Date(NOW).toISOString() })));
    expect(result.first.match(/temp 1\.00 GiB → невідомо/g)).toHaveLength(1);
    expect(result.first).toContain("temp 2.00 GiB → невідомо");
    expect(result.first).toContain("релізи 1.00 GiB");
    expect(result.first).toContain(`Журнал disk-cleaner/${result.pass.id}.ndjson`);
    expect(result.replayed).toContain("Неповний прохід: помилок 4, незавершених записів 0.");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test.each(["append", "sync", "create", "read", "close"])("the seat can find error details when journal %s fails", async failure => {
  const { root, run } = restartedViewer("disk-cleaner-journal-failure-");
  try {
    const result = await run(`
      const failure = ${JSON.stringify(failure)};
      const open = fs.openSync, openFile = fs.promises.open;
      fs.openSync = (file, flags, ...args) => {
        if (failure === "create" && flags === "wx" && String(file).endsWith(".ndjson"))
          throw new Error("fixture journal creation refused");
        return open(file, flags, ...args);
      };
      let appendFailed = false, readCloses = 0;
      fs.promises.open = async (file, flags, ...args) => {
        if (!String(file).endsWith(".ndjson") || typeof flags !== "number") return openFile(file, flags, ...args);
        if ((failure === "read" || failure === "close") && !(flags & fs.constants.O_APPEND)) {
          const handle = await openFile(file, flags, ...args);
          const read = handle.read.bind(handle), close = handle.close.bind(handle);
          let readOnce = false;
          handle.read = (...args) => {
            if (failure === "read" && readOnce) throw new Error("fixture journal read failed: EIO");
            readOnce = true;
            return read(...args);
          };
          handle.close = async () => {
            readCloses++;
            await close();
            if (failure === "close") throw new Error("fixture journal close failed: EIO");
          };
          return handle;
        }
        if ((failure === "append" || failure === "sync") && flags & fs.constants.O_APPEND && !appendFailed) {
          appendFailed = true;
          if (failure === "append") throw new Error("fixture journal append refused");
          const handle = await openFile(file, flags, ...args);
          handle.sync = async () => { throw new Error("fixture journal sync refused"); };
          return handle;
        }
        return openFile(file, flags, ...args);
      };
      try {
        await reconcileAutomaticDiskCleaner(pressure(), ports({
          releases: async id => {
            calls.push("releases");
            const audit = cleanerJournal(id, "release");
            audit("intent", "fixture/removed", 1024 ** 3, "validated fixture");
            audit("removed", "fixture/removed", 1024 ** 3, "validated fixture");
            return { kept: [], errors: 1, errorDetails: [{ path: "fixture/held", reason: "fixture release failure" }] };
          },
        }));
      } finally { fs.openSync = open; fs.promises.open = openFile; }
      const [signal] = await diskCleanerSignals("fixture");
      const [archived] = JSON.parse(fs.readFileSync(diskCleanerReportsFile(), "utf8"));
      output({ label: signal.label, archived, readCloses, rows: failure === "create" ? [] : rows(archived.id) });
    `, NOW);
    const failedReading = failure === "read" || failure === "close";
    expect(result.archived.finished).toMatchObject({ errors: failedReading ? 2 : 1, missingErrorDetails: 0 });
    expect(result.label).toContain("disk-cleaner/reports.json");
    if (failure === "create") {
      expect(result.calls).toEqual([]);
      expect(result.label).not.toContain(".ndjson");
      expect(result.archived.errorFallback).toEqual([{
        number: 1, operation: "create pass journal", reason: "fixture journal creation refused", writeError: "fixture journal creation refused",
      }]);
    } else if (failedReading) {
      expect(result.readCloses).toBe(1);
      expect(result.rows).toContainEqual({ phase: "error", number: 1, operation: "release retention", path: "fixture/held",
        reason: "fixture release failure", at: new Date(NOW).toISOString() });
      expect(result.archived.finished).toMatchObject({ removed: { release: 1024 ** 3 }, journalReadFailed: true,
        journalIssues: [`Read pass journal: fixture journal ${failure} failed: EIO`] });
      expect(result.archived.errorFallback).toBeUndefined();
      expect(result.label).toContain(`Журнал disk-cleaner/${result.archived.id}.ndjson`);
      expect(result.label).toContain("Діагностика помилки читання журналу");
    } else {
      expect(result.calls).toEqual(["owners", "releases", "evidence", "attempt-temp"]);
      expect(result.label).toContain("релізи 1.00 GiB");
      expect(result.archived.errorFallback).toEqual([{
        number: 1, operation: "release retention", path: "fixture/held", reason: "fixture release failure",
        writeError: `fixture journal ${failure} refused`,
      }]);
      expect(result.rows.filter((row: { phase: string }) => row.phase === "error")).toHaveLength(failure === "sync" ? 1 : 0);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test.each(["registered", "preexisting", "later pass"])("a failed first journal read recovers across Viewer restarts (%s)", async scenario => {
  const { root, run } = restartedViewer("disk-cleaner-report-retry-");
  const reportFixture = `
    const seat = { conversationId: "fixture-seat", seatEpoch: 1 };
    const reports = () => JSON.parse(fs.readFileSync(diskCleanerReportsFile(), "utf8"));
    const healthyPressure = () => ({ ...pressure("ok"), volumes: [] });
    const healthyPorts = () => ports({ measure: () => [{ volume: "fixture", roles: ["temp"], freeBytes: 200e9 }] });
    const open = fs.promises.open;
    let failedReads = 0;
    const failReads = matches => {
      fs.promises.open = async (file, flags, ...args) => {
        if (typeof flags === "number" && !(flags & fs.constants.O_APPEND) && matches(file)) {
          failedReads++;
          throw Object.assign(new Error("fixture: too many open files"), { code: "EMFILE" });
        }
        return open(file, flags, ...args);
      };
    };
  `;
  try {
    const first = await run(reportFixture + `
      failReads(file => String(file).endsWith(".ndjson"));
      await reconcileAutomaticDiskCleaner(pressure(), ports({
        releases: async id => {
          const audit = cleanerJournal(id, "release");
          audit("intent", "fixture/removed", 4 * 1024 ** 3, "verified release");
          audit("removed", "fixture/removed", 4 * 1024 ** 3, "verified release");
          return { kept: [], errors: 1, errorDetails: [{ path: "fixture/held", reason: "fixture release failure" }] };
        },
      }));
      const [signal] = await diskCleanerSignals("fixture");
      await diskCleanerSignals("fixture", [seatTickSignalVersion(signal, seat)], seat);
      output({ label: signal.label, archived: reports()[0], signals: await diskCleanerSignals("fixture") });
    `, NOW);
    expect(first.archived.finished).toMatchObject({ errors: 2, missingErrorDetails: 1, removed: { release: 0 }, journalReadFailed: true });
    expect(first.label).toContain("disk-cleaner/reports.json");
    expect(first.label).toContain(`Журнал disk-cleaner/${first.pass.id}.ndjson`);
    expect(first.signals).toEqual([]);
    const id = JSON.stringify(first.pass.id);
    if (scenario === "later pass") {
      const later = await run(reportFixture + `
        const id = ${id};
        failReads(file => file === cleanerJournalFile(id));
        await reconcileAutomaticDiskCleaner(pressure(), ports({}));
        output({ failedReads, archived: reports().find(row => row.id === id) });
      `, NOW + HOUR);
      expect(later.failedReads).toBe(1);
      expect(later.pass.id).not.toBe(first.pass.id);
      expect(later.calls).toEqual(["owners", "releases", "evidence", "attempt-temp"]);
      expect(later.archived).toEqual(first.archived);
      const waiting = await run(reportFixture + `
        failReads(file => file === cleanerJournalFile(${id}));
        await reconcileAutomaticDiskCleaner(healthyPressure(), healthyPorts());
        output({ failedReads });
      `, NOW + HOUR + 30_000);
      expect(waiting.failedReads).toBe(0);
      expect(waiting.calls).toEqual([]);
    }
    const retryAt = scenario === "later pass" ? NOW + HOUR + 60_000 : NOW + 30_000;
    const recovered = await run(reportFixture + `
      const id = ${id};
      if (${JSON.stringify(scenario)} === "preexisting") fs.rmSync(diskCleanerReportsFile() + ".journal-retries");
      await reconcileAutomaticDiskCleaner(healthyPressure(), healthyPorts());
      const [signal] = (await diskCleanerSignals("fixture")).filter(row => row.id === "disk-cleaner:" + id);
      if (signal) await diskCleanerSignals("fixture", [seatTickSignalVersion(signal, seat)], seat);
      output({ signal, archived: reports().find(row => row.id === id), errors: rows(id).filter(row => row.phase === "error") });
    `, retryAt);
    expect(recovered.calls).toEqual([]);
    expect(recovered.archived.finished).toMatchObject({ errors: 1, missingErrorDetails: 0, uncertain: 0,
      removedCount: 1, removed: { release: 4 * 1024 ** 3 }, journalHasErrorDetails: true });
    expect(recovered.archived.finished.journalReadFailed).toBeUndefined();
    expect(recovered.signal.label).toContain(`Журнал disk-cleaner/${first.pass.id}.ndjson`);
    expect(recovered.signal.label).not.toEqual(first.label);
    expect(recovered.signal.label).toContain("релізи 4.00 GiB");
    expect(recovered.errors).toEqual([{ phase: "error", number: 1, operation: "release retention", path: "fixture/held",
      reason: "fixture release failure", at: new Date(NOW).toISOString() }]);
    const settled = await run(reportFixture + `
      failReads(file => file === cleanerJournalFile(${id}));
      await reconcileAutomaticDiskCleaner(healthyPressure(), healthyPorts());
      output({ failedReads, signals: (await diskCleanerSignals("fixture")).filter(row => row.id === "disk-cleaner:" + ${id}) });
    `, retryAt + DISK_CLEANER_COOLDOWN_MS);
    expect(settled.failedReads).toBe(0);
    expect(settled.calls).toEqual([]);
    expect(settled.signals).toEqual([]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test.each(["short-write", "ENOSPC"])("a torn diagnostic append leaves later removals and audit recovery intact (%s)", async failure => {
  const { root, run } = restartedViewer("disk-cleaner-torn-diagnostic-");
  try {
    const first = await run(`
      const failure = ${JSON.stringify(failure)};
      const openFile = fs.promises.open;
      fs.promises.open = async (file, flags, ...args) => {
        const handle = await openFile(file, flags, ...args);
        if (String(file).endsWith(".ndjson") && flags & fs.constants.O_APPEND) {
          const write = handle.write.bind(handle);
          const inject = async buffer => {
            const short = await write(buffer.subarray(0, failure === "short-write" ? 2 : 32));
            if (failure === "ENOSPC") throw new Error("fixture diagnostic append failed: ENOSPC");
            return short;
          };
          handle.write = inject;
          handle.appendFile = async data => { await inject(Buffer.from(data)); };
        }
        return handle;
      };
      try {
        await reconcileAutomaticDiskCleaner(pressure(), ports({
          releases: async id => {
            cleanerJournal(id, "release")("intent", "fixture/pending", 8192, "pending fixture");
            return { kept: [], errors: 1, errorDetails: [{ path: "fixture/held", reason: "fixture release failure" }] };
          },
          sweep: async request => {
            if (request.class === "evidence") {
              const audit = cleanerJournal(request.id, "evidence");
              audit("intent", "fixture/evidence", 4096, "validated fixture");
              audit("removed", "fixture/evidence", 4096, "validated fixture");
            }
            return empty;
          },
        }));
      } finally { fs.promises.open = openFile; }
      output({});
    `, NOW);
    expect(first.pass.errorFallback).toEqual([{
      number: 1, operation: "release retention", path: "fixture/held", reason: "fixture release failure",
      writeError: failure === "short-write" ? "short Cleaner diagnostic write" : "fixture diagnostic append failed: ENOSPC",
    }]);
    expect(first.pass.finished).toMatchObject({ errors: 2, missingErrorDetails: 0, uncertain: 1, removedCount: 1,
      removed: { release: 0, evidence: 4096 }, journalIssues: [expect.stringContaining("Read journal line")] });

    const resumed = await run(`
      const id = readDiskCleanerPass().id;
      const binding = { passId: id, proof: "pending fixture", bytes: 8192 };
      const directory = "fixture/pending";
      const wasPending = await cleanerAuditPending(binding, "release", directory);
      await settleCleanerAudit(binding, "release", directory, "refused");
      await settleCleanerAudit(binding, "release", directory, "refused");
      await reconcileDiskCleanerReport(id);
      const [archived] = JSON.parse(fs.readFileSync(diskCleanerReportsFile(), "utf8"));
      const lines = fs.readFileSync(cleanerJournalFile(id), "utf8").split("\\n");
      output({ wasPending, pending: await cleanerAuditPending(binding, "release", directory), archived,
        refused: lines.filter(line => line.startsWith('{"phase":"refused"')).map(line => JSON.parse(line)) });
    `, NOW + 1);
    expect(resumed).toMatchObject({ wasPending: true, pending: false, archived: { finished: {
      errors: 2, missingErrorDetails: 0, uncertain: 0, removedCount: 1, removed: { release: 0, evidence: 4096 },
    } } });
    expect(resumed.refused).toEqual([expect.objectContaining({ phase: "refused", path: "fixture/pending", bytes: 8192 })]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("restarting a deferred pass keeps its previous journal entries and records each new error once", async () => {
  const { root, run } = restartedViewer("disk-cleaner-continued-errors-");
  try {
    const first = await run(`
      const { SweepWalkDeferred } = await import("./src/lib/pipelines/sweepWalkAdmission");
      await reconcileAutomaticDiskCleaner(pressure(), ports({
        releases: async () => ({ ...empty, errors: 1, errorDetails: [{ reason: "release report write failed" }] }),
        sweep: async request => { if (request.class === "attempt-temp") throw new SweepWalkDeferred("busy"); return empty; },
      }));
      output({});
    `, NOW);
    expect(first.pass).toMatchObject({ phase: "scratch", errors: 1, deferredAt: NOW });
    const resumed = await run(`
      await reconcileAutomaticDiskCleaner(pressure(), ports({
        sweep: async request => {
          calls.push(request.class);
          return { ...empty, errors: 1, errorDetails: [{ path: "fixture/scratch", reason: "scratch retirement claim failed" }] };
        },
      }));
      output({ rows: rows(readDiskCleanerPass().id) });
    `, NOW + 30_001);
    expect(resumed.calls).toEqual(["attempt-temp"]);
    expect(resumed.pass).toMatchObject({ id: first.pass.id, finished: { errors: 2, missingErrorDetails: 0 } });
    expect(resumed.rows).toMatchObject([
      { phase: "error", number: 1, reason: "release report write failed" },
      { phase: "error", number: 2, path: "fixture/scratch", reason: "scratch retirement claim failed" },
    ]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

const unreadableOwners = `await reconcileAutomaticDiskCleaner(pressure(LEVEL, EPISODE), ports({ sweep: async request => {
  calls.push(request.class); return { ...empty, errors: 1, ownersUnreadable: true }; } }));
  output({});`;
const failingBeat = (level = "warning", episode = "fixture") =>
  unreadableOwners.replace("LEVEL", JSON.stringify(level)).replace("EPISODE", JSON.stringify(episode));

test("below its trigger a pass that cannot read owners walks nothing and waits one hour however often it fails, across restarts", async () => {
  const { root, run } = restartedViewer("disk-cleaner-owners-");
  try {
    const first = await run(failingBeat(), NOW);
    expect(first.calls).toEqual(["owners"]);
    expect(first.pass.finished).toMatchObject({ ownersUnreadable: true, incomplete: true, errors: 1 });
    expect(first.ledger).toMatchObject({ failures: 1, notBefore: NOW + HOUR, last: { outcome: "owners-unreadable", removed: 0, errors: 1 } });
    // The ordinary 15-minute cooldown and unchanged pressure wait.
    for (const at of [NOW + 16 * 60_000, NOW + HOUR - 1]) expect((await run(failingBeat(), at)).calls).toEqual([]);
    // The failures keep counting; the wait stays one hour, where it once grew
    // to 4 h, 16 h and a day while the disk stayed short of space.
    for (const [round, at] of [NOW + HOUR, NOW + 2 * HOUR, NOW + 3 * HOUR, NOW + 4 * HOUR].entries()) {
      const again = await run(failingBeat(), at);
      expect(again.calls).toEqual(["owners"]);
      expect(again.ledger).toMatchObject({ failures: round + 2, notBefore: at + HOUR });
      expect((await run(failingBeat(), at + HOUR - 1)).calls).toEqual([]);
    }
    // A volume that turned critical since the failed pass wakes it once.
    const critical = await run(failingBeat("critical"), NOW + 4.5 * HOUR);
    expect(critical.calls).toEqual(["owners"]);
    expect(critical.ledger).toMatchObject({ failures: 6, notBefore: NOW + 5.5 * HOUR });
    expect((await run(failingBeat("critical"), NOW + 5 * HOUR)).calls).toEqual([]);
    expect((await run(failingBeat("warning"), NOW + 5.5 * HOUR - 1)).calls).toEqual([]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);

/** A failing owners check on one volume of `free` bytes, in `episode`. */
const pressuredBeat = (free: number, level: "warning" | "critical", episode = "fixture") => `
  const volume = { volume: "fixture", roles: ["temp"], freeBytes: ${free}, totalBytes: 100 * 1024 ** 3, level: "${level}" };
  await reconcileAutomaticDiskCleaner({ ...pressure(), episode: "${episode}", volumes: [volume], criticalBytes: 2 * 1024 ** 3 },
    ports({ measure: () => [{ volume: "fixture", roles: ["temp"], freeBytes: ${free} }],
      sweep: async request => { calls.push(request.class); return { ...empty, errors: 1, ownersUnreadable: true }; } }));
  output({});`;
const GiB = 1024 ** 3, MINUTE = 60_000;

test("a critical volume that keeps losing space ends the wait using a fresh baseline each time", async () => {
  const { root, run } = restartedViewer("disk-cleaner-deteriorating-");
  const calls = async (free: number, at: number) => (await run(pressuredBeat(free, "critical"), at)).calls.length;
  try {
    expect(await calls(1.75 * GiB, NOW)).toBe(1);
    // Stable and slowly falling space wait out the hour, restart after restart.
    expect(await calls(1.75 * GiB, NOW + 20 * MINUTE)).toBe(0);
    expect(await calls(1.3 * GiB, NOW + 25 * MINUTE)).toBe(0);
    // A material loss past the spacing permits one more pass.
    expect(await calls(0.8 * GiB, NOW + 30 * MINUTE)).toBe(1);
    // The new baseline is 0.8 GiB: a further loss waits for the spacing.
    expect(await calls(0.1 * GiB, NOW + 31 * MINUTE)).toBe(0);
    expect(await calls(0.5 * GiB, NOW + 50 * MINUTE)).toBe(0);
    const again = await run(pressuredBeat(0.1 * GiB, "critical"), NOW + 51 * MINUTE);
    expect(again.calls).toEqual(["owners"]);
    expect(again.ledger).toMatchObject({ failures: 3, disk: { volumes: [{ volume: "fixture", critical: true, freeBytes: 0.1 * GiB }] } });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);

test("a recovery followed by a fresh pressure episode ends the wait once", async () => {
  const { root, run } = restartedViewer("disk-cleaner-fresh-episode-");
  const calls = async (episode: string, at: number) => (await run(pressuredBeat(60 * GiB, "warning", episode), at)).calls.length;
  try {
    expect(await calls("first", NOW)).toBe(1);
    expect(await calls("first", NOW + 30 * MINUTE)).toBe(0);
    // The disk recovered and ran low again: a new episode, after the spacing.
    expect(await calls("second", NOW + 40 * MINUTE)).toBe(1);
    expect(await calls("second", NOW + 90 * MINUTE)).toBe(0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);

test("critical pressure admits the 1.80 to 0.95 GiB retry after three refusals", async () => {
  const { root, run } = restartedViewer("disk-cleaner-critical-retry-");
  try {
    for (const hour of [0, 1, 5]) {
      const denied = await run(pressuredBeat(1.80 * GiB, "critical"), NOW + hour * HOUR);
      expect(denied.calls).toEqual(["owners"]);
    }
    const healthyOwners = (free: number) => pressuredBeat(free, "critical").replace(
      "return { ...empty, errors: 1, ownersUnreadable: true };", "return empty;");
    expect((await run(healthyOwners(1.8 * GiB), NOW + 5.25 * HOUR)).calls).toEqual([]);
    const admitted = await run(healthyOwners(0.95 * GiB), NOW + 5.5 * HOUR);
    expect(admitted.calls).toEqual(["owners", "releases", "evidence", "attempt-temp"]);
    expect(admitted.ledger.failures).toBe(0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);

test("a failed pass cools down only its own project and mode", async () => {
  const { root, run } = restartedViewer("disk-cleaner-project-change-");
  try {
    await run(failingBeat(), NOW);
    const beat = (project: string) => `await reconcileAutomaticDiskCleaner(pressure(),
      ports({ project: async () => "${project}" })); output({});`;
    expect((await run(beat("fixture"), NOW + 16 * MINUTE)).calls).toEqual([]);
    const next = await run(beat("replacement"), NOW + 17 * MINUTE);
    expect(next.calls).toEqual(["owners", "releases", "evidence", "attempt-temp"]);
    expect(next.pass.project).toBe("replacement");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("a repeated capped page waits across restarts and a critical reading wakes it", async () => {
  const { root, run } = restartedViewer("disk-cleaner-unchanged-backlog-");
  const beat = (level = "warning") => `await reconcileAutomaticDiskCleaner(pressure("${level}"), ports({ sweep: async request => {
    calls.push(request.class);
    return { ...empty, more: request.class === "evidence", kept: [{ path: "/fixture/held", bytes: 1, reason: "held" }] };
  } })); output({});`;
  try {
    for (const minutes of [0, 15]) {
      const pass = await run(beat(), NOW + minutes * MINUTE);
      expect(pass.calls.filter((name: string) => name === "evidence")).toHaveLength(16);
      expect(pass.pass.finished).toMatchObject({ incomplete: true, retained: { retryAt: expect.any(Number) } });
    }
    for (const minutes of [30, 45]) expect((await run(beat(), NOW + minutes * MINUTE)).calls).toEqual([]);
    expect((await run(beat("critical"), NOW + 46 * MINUTE)).calls).toContain("attempt-temp");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);

test("advancing evidence without removals keeps its ordinary cadence across restarts", async () => {
  const { root, run } = restartedViewer("disk-cleaner-advancing-evidence-");
  try {
    let fingerprint: string | undefined;
    for (const offset of [0, 15, 30, 45]) {
      const result = await run(`let page = 0;
        await reconcileAutomaticDiskCleaner(pressure(), ports({ sweep: async request => {
          calls.push(request.class);
          if (request.class !== "evidence") return empty;
          return { ...empty, more: true, progress: "page-" + (${offset} * 16 + ++page),
            kept: [{ path: "/fixture/held", bytes: 1, reason: "held" }] };
        } })); output({});`, NOW + offset * MINUTE);
      expect(result.calls.filter((name: string) => name === "evidence")).toHaveLength(16);
      expect(result.pass.finished.retained.fingerprint).not.toBe(fingerprint);
      expect(result.pass.finished.retained.retryAt).toBe(NOW + (offset + 15) * MINUTE);
      fingerprint = result.pass.finished.retained.fingerprint;
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);

test("evidence that stays backlogged or fails still leaves scratch its turn", async () => {
  const { root, run } = restartedViewer("disk-cleaner-evidence-backlog-");
  try {
    for (const [index, evidence] of [`return { ...empty, more: true };`, `throw new Error("evidence store busy");`].entries()) {
      const pass = await run(`await reconcileAutomaticDiskCleaner(pressure("warning", "episode-${index}"), ports({ sweep: async request => {
        calls.push(request.class);
        if (request.class === "evidence") { ${evidence} }
        return empty;
      } })); output({});`, NOW + index * 24 * HOUR);
      expect(pass.calls.filter((name: string) => name === "evidence")).toHaveLength(index ? 1 : 16);
      expect(pass.calls.at(-1)).toBe("attempt-temp");
      expect(pass.pass.finished).toMatchObject({ incomplete: true });
    }
    // Unreadable owners still stop the pass before any further walk.
    const stopped = await run(`await reconcileAutomaticDiskCleaner(pressure("critical", "stopped"), ports({ sweep: async request => {
      calls.push(request.class);
      return request.class === "evidence" ? { ...empty, errors: 1, more: true, ownersUnreadable: true } : empty;
    } })); output({});`, NOW + 72 * HOUR);
    expect(stopped.calls).toEqual(["owners", "releases", "evidence"]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);

test.each(["busy", "memory"])("a release phase deferred as %s resumes at releases, with no error and nothing walked past it", async reason => {
  const { root, run } = restartedViewer("disk-cleaner-release-deferral-");
  const beat = (releases: string) => `const { SweepWalkDeferred } = await import("./src/lib/pipelines/sweepWalkAdmission");
    await reconcileAutomaticDiskCleaner(pressure(), ports({ releases: async () => { calls.push("releases"); ${releases} } })); output({});`;
  try {
    const held = await run(beat(`throw new SweepWalkDeferred("${reason}");`), NOW);
    expect(held.calls).toEqual(["owners", "releases"]);
    expect(held.pass).toMatchObject({ phase: "releases", errors: 0, deferredAt: NOW });
    expect(held.pass.finished).toBeUndefined();
    expect(held.ledger).toMatchObject({ failures: 0, notBefore: null });
    const resumed = await run(beat("return { kept: [], errors: 0 };"), NOW + 30_001);
    expect(resumed.calls).toEqual(["releases", "evidence", "attempt-temp"]);
    expect(resumed.pass).toMatchObject({ id: held.pass.id, finished: { errors: 0, incomplete: false } });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("a pass counts what the protected-path list held in each class and keeps those rows with their reasons", async () => {
  const { root, run } = restartedViewer("disk-cleaner-protected-");
  const reason = "skipped-protected: migration hold: migrated data is not yet reconciled with the old host (/fixture/state/evidence)";
  try {
    const pass = await run(`await reconcileAutomaticDiskCleaner(pressure(), ports({
      releases: async () => { calls.push("releases"); return { kept: [{ path: "/fixture/release", bytes: 1, reason: "skipped-protected: named (/fixture/release/server)" }], errors: 0 }; },
      sweep: async request => {
        calls.push(request.class);
        if (request.class === "evidence") return { ...empty, kept: [
          { path: "/fixture/state/evidence/a", bytes: 3, reason: ${JSON.stringify(reason)} },
          { path: "/fixture/state/evidence/b", bytes: 2, reason: ${JSON.stringify(reason)} },
          { path: "/fixture/young", bytes: 1, reason: "evidence touched within seven days" }] };
        return empty;
      } })); output({});`, NOW);
    expect(pass.calls).toEqual(["owners", "releases", "evidence", "attempt-temp"]);
    expect(pass.pass.skippedProtected).toEqual({ release: 1, evidence: 2 });
    expect(pass.pass.finished.kept).toContainEqual({ path: "/fixture/state/evidence/a", bytes: 3, reason });
    expect(pass.pass.finished.removedCount).toBe(0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("a capped pass hands its scratch page on, so a later page is evaluated", async () => {
  const { root, run } = restartedViewer("disk-cleaner-cursor-");
  // Three pages of retained rows spend the time cap; the fourth holds an eligible root.
  const beat = `await reconcileAutomaticDiskCleaner(pressure(), ports({ sweep: async request => {
    if (request.class !== "attempt-temp") return empty;
    calls.push(request.after);
    const page = { "": 1, "page-1": 2, "page-2": 3, "page-3": 4 }[request.after];
    if (page === 4) return { ...empty, walkMs: 1000 };
    return { kept: [{ path: "/fixture/retained-" + page, bytes: 1, reason: "retained" }], errors: 1, next: "page-" + page, more: true, walkMs: 7 * 60_000 };
  } })); output({});`;
  const pages = (calls: string[]) => calls.filter(name => name !== "releases");
  try {
    const first = await run(beat, NOW);
    expect(pages(first.calls)).toEqual(["", "page-1", "page-2"]);
    expect(first.pass.finished).toMatchObject({ incomplete: true });
    expect(first.ledger.last).toMatchObject({ outcome: "time-cap", removed: 0 });
    // The next pass, after its back-off, starts where the capped one stopped.
    const second = await run(beat, NOW + HOUR);
    expect(pages(second.calls)).toEqual(["page-3"]);
    expect(second.pass.finished).toMatchObject({ incomplete: false });
    // A finished walk starts the following pass from the top.
    expect(pages((await run(beat, NOW + 25 * HOUR)).calls)[0]).toBe("");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);

/** Scratch pages by cursor: "" is page 1, "page-01" page 2. `removing` names the pages that remove a root. */
const scratchWalk = (pages: number, removing: number[] = [], level = "warning") => `
  await reconcileAutomaticDiskCleaner(pressure("${level}"), ports({ sweep: async request => {
    if (request.class !== "attempt-temp") { calls.push(request.class); return empty; }
    const page = Number(request.after.split("-")[1] ?? 0) + 1;
    calls.push(page);
    const removed = ${JSON.stringify(removing)}.includes(page) ? 1 : 0;
    if (removed) { const journal = cleanerJournal(request.id, "attempt-temp");
      journal("intent", "/fixture/" + page, 4096, "verified"); journal("removed", "/fixture/" + page, 4096, "verified"); }
    return { ...empty, removed, walkMs: 11_000, ...(page < ${pages} ? { more: true, next: "page-" + String(page).padStart(2, "0") } : {}) };
  } })); output({});`;

test("a scratch walk that removes nothing pauses at its cursor, and its later turns reach every candidate", async () => {
  const { root, run } = restartedViewer("disk-cleaner-yield-");
  try {
    const walk = scratchWalk(10, [10]);
    const first = await run(walk, NOW);
    expect(first.calls).toEqual(["owners", "releases", "evidence", 1, 2, 3, 4]);
    expect(first.pass).toMatchObject({ scratchCursor: "page-04", yieldedAt: NOW });
    expect(first.pass.finished).toBeUndefined();
    // A pause is no failure and earns no back-off.
    expect(first.ledger).toMatchObject({ failures: 0, notBefore: null });
    expect((await run(walk, NOW + SCRATCH_YIELD_MS - 1)).calls).toEqual([]);
    // Each run is a new process: the cursor and the pause survive a restart,
    // and only scratch is walked again.
    const second = await run(walk, NOW + SCRATCH_YIELD_MS);
    expect(second.calls).toEqual([5, 6, 7, 8]);
    expect(second.pass.id).toBe(first.pass.id);
    // The walking time of both turns counts against the pass's one time cap.
    expect(Math.floor(second.pass.activeMs / 1000)).toBe(88);
    const last = await run(walk, NOW + 2 * SCRATCH_YIELD_MS);
    expect(last.calls).toEqual([9, 10]);
    expect(last.pass).toMatchObject({ id: first.pass.id, scratchCursor: "",
      finished: { removedCount: 1, incomplete: false } });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);

test("a walk that keeps pausing ends within the hour, and the next pass asks every class again and goes on at its cursor", async () => {
  const { root, run } = restartedViewer("disk-cleaner-yield-hour-");
  try {
    const walk = scratchWalk(24);
    const pages: unknown[] = [];
    let last: Awaited<ReturnType<typeof run>> | undefined;
    for (let turn = 0; turn < 5; turn++) {
      if (last) expect(last.pass.finished).toBeUndefined();
      last = await run(walk, NOW + turn * SCRATCH_YIELD_MS);
      pages.push(...last.calls.filter((call: unknown) => typeof call === "number"));
    }
    expect(pages).toEqual(Array.from({ length: 20 }, (_, page) => page + 1));
    expect(last.pass).toMatchObject({ scratchCursor: "page-20", card: true, finished: { removedCount: 0, incomplete: true } });
    expect(last.ledger).toMatchObject({ failures: 0, last: { outcome: "done", removed: 0 } });
    const next = await run(walk, NOW + 5 * SCRATCH_YIELD_MS);
    expect(next.pass.id).not.toBe(last.pass.id);
    expect(next.calls).toEqual(["owners", "releases", "evidence", 21, 22, 23, 24]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);

test("pages that remove something keep the walk going, and a critical disk is never made to wait", async () => {
  const { root, run } = restartedViewer("disk-cleaner-yield-progress-");
  try {
    const productive = await run(scratchWalk(20, [3, 6]), NOW);
    expect(productive.calls.slice(3)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(productive.pass.yieldedAt).toBe(NOW);
    // The volume turns critical during the pause.
    const urgent = await run(scratchWalk(20, [], "critical"), NOW + 1000);
    expect(urgent.calls).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    expect(urgent.pass).toMatchObject({ id: productive.pass.id, finished: { removedCount: 2, incomplete: false } });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);

test("a disk that recovers during the pause gets its report, and the next pass takes the cursor over", async () => {
  const { root, run } = restartedViewer("disk-cleaner-yield-recovered-");
  try {
    const paused = await run(scratchWalk(6, [1]), NOW);
    expect(paused.pass.yieldedAt).toBe(NOW);
    const recovered = await run(`const calm = pressure("ok"); calm.volumes[0].freeBytes = 900e9;
      const carded = [];
      await reconcileAutomaticDiskCleaner(calm, ports({ measure: () => [{ volume: "fixture", roles: ["temp"], freeBytes: 900e9 }],
        card: async pass => { carded.push(pass.id); return true; } })); output({ carded });`, NOW + 1000);
    expect(recovered.calls).toEqual([]);
    expect(recovered.carded).toEqual([paused.pass.id]);
    expect(recovered.pass).toMatchObject({ card: true, finished: { removedCount: 1, incomplete: true } });
    const next = await run(scratchWalk(6), NOW + HOUR);
    expect(next.pass.id).not.toBe(paused.pass.id);
    expect(next.calls).toEqual(["owners", "releases", "evidence", 6]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);

test("a pass that removed something keeps the ordinary cadence despite errors", async () => {
  const { root, run } = restartedViewer("disk-cleaner-progress-");
  const beat = `await reconcileAutomaticDiskCleaner(pressure(), ports({ releases: async id => {
      calls.push("releases");
      const journal = cleanerJournal(id, "release");
      journal("intent", "/fixture/release", 4096, "verified"); journal("removed", "/fixture/release", 4096, "verified");
      return { kept: [], errors: 3 }; } }));
    output({});`;
  try {
    const first = await run(beat, NOW);
    expect(first.ledger).toMatchObject({ failures: 0, notBefore: null, last: { removed: 1, errors: 3 } });
    expect((await run(beat, NOW + DISK_CLEANER_COOLDOWN_MS)).calls).toContain("releases");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("the operator's switch stops removal mid-pass, holds later passes and resumes them without a restart", async () => {
  const { root, run } = restartedViewer("disk-cleaner-switch-");
  try {
    const stopped = await run(`
      const allowed = [];
      await reconcileAutomaticDiskCleaner(pressure(), ports({ sweep: async request => {
        calls.push(request.class);
        if (request.class === "evidence") {
          allowed.push(diskCleanerAllowed(request.id));
          updateOperatorSettings({ diskCleaner: false });
          allowed.push(diskCleanerAllowed(request.id));
          return { ...empty, errors: 1 };
        }
        return empty;
      } }));
      await reconcileAutomaticDiskCleaner(pressure(), ports({}));
      output({ allowed });`, NOW);
    expect(stopped.allowed).toEqual([true, false]);
    expect(stopped.calls).toEqual(["owners", "releases", "evidence"]);
    expect(stopped.pass.finished).toMatchObject({ incomplete: true });
    // A pass the operator interrupted starts no back-off.
    expect(stopped.ledger.last).toBeNull();
    expect((await run(`await reconcileAutomaticDiskCleaner(pressure(), ports({})); output({});`, NOW + 2 * HOUR)).calls).toEqual([]);
    const resumed = await run(`updateOperatorSettings({ diskCleaner: true }); clearBackoff("disk-cleaner");
      await reconcileAutomaticDiskCleaner(pressure(), ports({})); output({});`, NOW + 2 * HOUR + 1);
    expect(resumed.calls).toContain("owners");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("switching the cleaner back on ends a running back-off", async () => {
  const { root, run } = restartedViewer("disk-cleaner-reenable-");
  try {
    await run(failingBeat(), NOW);
    const after = await run(`clearBackoff("disk-cleaner");
      await reconcileAutomaticDiskCleaner(pressure(), ports({})); output({});`, NOW + DISK_CLEANER_COOLDOWN_MS);
    expect(after.calls).toContain("owners");
    expect(after.ledger).toMatchObject({ failures: 0, notBefore: null });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("the live deletion gate refuses an unreadable or malformed operator switch", async () => {
  const { root, run } = restartedViewer("disk-cleaner-switch-error-");
  try {
    const result = await run(`
      const fs = (await import("node:fs")).default;
      const { statePath } = await import("./src/lib/configDir");
      const { resetOperatorSettingsForTests } = await import("./src/lib/operator/settings");
      const file = statePath("operator-settings.json"), victim = statePath("fixture-victim");
      const read = fs.readFileSync;
      const observations = [];
      fs.mkdirSync(statePath(), { recursive: true });
      fs.writeFileSync(victim, "held");
      await reconcileAutomaticDiskCleaner(pressure(), ports({ sweep: async request => {
        calls.push(request.class);
        if (request.class !== "evidence") return empty;
        updateOperatorSettings({ diskCleaner: false });
        const dispatch = () => {
          const allowed = diskCleanerAllowed(request.id);
          observations.push(allowed);
          if (allowed) fs.rmSync(victim, { force: true });
        };
        dispatch();
        resetOperatorSettingsForTests();
        fs.readFileSync = (name, ...args) => {
          if (name === file) throw Object.assign(new Error("fixture read failure"), { code: "EIO" });
          return read(name, ...args);
        };
        try {
          dispatch();
          if (updateOperatorSettings({ locale: "uk" }) !== null) throw new Error("an unrelated write replaced unreadable settings");
        } finally { fs.readFileSync = read; }
        fs.writeFileSync(file, "{"); dispatch();
        fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, diskCleaner: null })); dispatch();
        return empty;
      } }));
      await reconcileAutomaticDiskCleaner(pressure(), ports({}));
      output({ observations, survives: fs.existsSync(victim) });`, NOW);
    expect(result.observations).toEqual([false, false, false, false]);
    expect(result.survives).toBeTrue();
    expect(result.calls).toEqual(["owners", "releases", "evidence"]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("waiting for the shared sweep worker spends none of a pass's time cap", async () => {
  const { root, run } = restartedViewer("disk-cleaner-queue-wait-");
  try {
    // Every slice waits 30 minutes for its turn and then walks for a second.
    const waited = await run(`
      const realNow = performance.now.bind(performance);
      let offset = 0; performance.now = () => realNow() + offset;
      await reconcileAutomaticDiskCleaner(pressure(), ports({ sweep: async request => {
        calls.push(request.class); offset += 30 * 60_000;
        return { ...empty, walkMs: 1000 };
      } }));
      output({});`, NOW);
    expect(waited.calls).toEqual(["owners", "releases", "evidence", "attempt-temp"]);
    expect(waited.pass.activeMs).toBeLessThan(60_000);
    expect(waited.pass.finished).toMatchObject({ incomplete: false });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("a pass spends one time cap across its deferred resumptions", async () => {
  const { root, run } = restartedViewer("disk-cleaner-time-cap-");
  try {
    const deferred = await run(`
      const { SweepWalkDeferred } = await import("./src/lib/pipelines/sweepWalkAdmission");
      const realNow = performance.now.bind(performance);
      let offset = 0; performance.now = () => realNow() + offset;
      await reconcileAutomaticDiskCleaner(pressure(), ports({ sweep: async request => {
        calls.push(request.class);
        if (request.class === "owners") return empty;
        offset += 21 * 60_000;
        throw new SweepWalkDeferred("memory");
      } }));
      output({});`, NOW);
    expect(deferred.pass.activeMs).toBeGreaterThanOrEqual(20 * 60_000);
    const resumed = await run(`await reconcileAutomaticDiskCleaner(pressure(), ports({})); output({});`, NOW + 30_001);
    expect(resumed.calls).toEqual([]);
    expect(resumed.pass).toMatchObject({ id: deferred.pass.id, finished: { incomplete: true } });
    expect(resumed.ledger).toMatchObject({ failures: 1, last: { outcome: "time-cap", removed: 0 } });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test("time-cap streak and active-minute rate survive restarts and reset after progress", async () => {
  const { root, run } = restartedViewer("disk-cleaner-rate-");
  try {
    const cap = `
      const { diskCleanerReport } = await import("./src/lib/cleaner/diskReport");
      await reconcileAutomaticDiskCleaner(pressure(), ports({ sweep: async request => {
        const journal = cleanerJournal(request.id, "attempt-temp");
        for (const phase of ["intent", "removed"]) journal(phase, "/fixture/data", 200000, "fixture");
        return { ...empty, walkMs: 1200000 };
      }}));
      output({ text: diskCleanerReport(readDiskCleanerPass()) });`;
    const first = await run(cap, NOW);
    expect(first.pass.budgetStops).toBe(1);
    expect(first.text).toContain("10000 байт/хв");
    const again = await run(cap, NOW + 2 * HOUR);
    expect(again.pass.budgetStops).toBe(2);
    expect(again.text).toContain("поспіль із цією зупинкою — 2");
    const complete = await run("await reconcileAutomaticDiskCleaner(pressure(), ports({})); output({});", NOW + 4 * HOUR);
    expect(complete.pass.budgetStops).toBe(0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);
