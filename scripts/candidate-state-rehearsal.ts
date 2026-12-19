import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { awaitCandidateLoadPreflight } from "../src/runtime-host/candidateLoadSampler";
import { candidateLoadSummaryValid } from "../src/runtime-host/candidateArtifactEvidence";
import { CANDIDATE_PERFORMANCE_IMAGE_BIN } from "../src/runtime-host/candidatePerformance";
import {
  CANDIDATE_REHEARSAL_ENTRY, CANDIDATE_REHEARSAL_PREFIX, candidateRehearsalBudget, compareCandidateRehearsal,
  type CandidateRehearsalOutcome, type CandidateRehearsalReport, type CandidateRehearsalRun,
} from "../src/runtime-host/candidateStateRehearsal";

const GIB = 2 ** 30;
const SQLITE_FILES = ["agent-registry.sqlite", "state.sqlite"];
const COPIED_FILES = [...SQLITE_FILES, "agent-registry.json", "files-scan-snapshot.json"];
const RUN_MS = 90_000;

type RehearsalRelease = { image: string; registryMode: "off" | "dual-write" | "read" | "sqlite" };
type Command = (argv: string[], options: { timeoutMs: number }) => Promise<{ code: number; stdout: string; stderr: string }>;

function existingSize(filename: string): number {
  const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
  if (!stat) return 0;
  if (!stat.isFile()) throw new Error("the rehearsal input is not a regular file");
  return stat.size;
}

function freeBytes(directory: string): number {
  const stat = fs.statfsSync(directory);
  return stat.bavail * stat.bsize;
}

export function copyCandidateState(source: string, target: string): void {
  fs.mkdirSync(target, { mode: 0o700 });
  for (const name of COPIED_FILES) {
    const from = path.join(source, name);
    if (!fs.existsSync(from)) continue;
    existingSize(from);
    const to = path.join(target, name);
    if (SQLITE_FILES.includes(name)) {
      const db = new Database(from, { readonly: true });
      try { db.exec("PRAGMA busy_timeout = 5000"); db.query("VACUUM INTO ?").run(to); }
      finally { db.close(); }
    } else fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(to, 0o600);
  }
  fs.writeFileSync(path.join(target, ".candidate-rehearsal"), "", { flag: "wx", mode: 0o600 });
}

function parseRehearsal(stdout: string): CandidateRehearsalReport {
  const line = stdout.split("\n").findLast(value => value.startsWith(CANDIDATE_REHEARSAL_PREFIX));
  if (!line) throw new Error("the rehearsal produced no report");
  const report = JSON.parse(line.slice(CANDIDATE_REHEARSAL_PREFIX.length)) as CandidateRehearsalReport;
  const timingKeys = ["registryOpenMs", "stateOpenMs", "snapshotMs", "coldBoardMs", "warmBoardMs", "loopMaxMs"] as const;
  if (typeof report?.storage?.ok !== "boolean" || (report.board !== null && typeof report.board?.ok !== "boolean")
    || (report.storage.ok && !report.board)
    || !timingKeys.every(key => Number.isFinite(report.timings?.[key]) && report.timings[key] >= 0)
    || !candidateLoadSummaryValid(report.load)) throw new Error("the rehearsal produced malformed measurements");
  if (report.storage.ok && report.board?.ok) {
    const { registry, snapshot, board } = report.rows ?? {};
    if (![registry, snapshot, board].every(value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
      || (snapshot! > 0 && board === 0)) throw new Error("the rehearsal did not prove the copied board was readable");
  }
  return report;
}

const failed = (detail: string, retryable: boolean) => ({
  failed: { ok: false, detail }, retryable,
} satisfies CandidateRehearsalRun);

async function runRehearsal(
  release: RehearsalRelease, directory: string, deadline: number, command: Command,
): Promise<CandidateRehearsalRun> {
  const left = () => Math.max(0, Math.floor(deadline - performance.now()));
  if (left() < 1_000) return failed("local rehearsal did not fit the budget", true);
  if (!await awaitCandidateLoadPreflight(Math.min(120_000, Math.max(0, left() - RUN_MS)))) {
    return failed("local rehearsal inconclusive: CPU pressure did not clear before measurement", true);
  }
  if (left() < 1_000) return failed("local rehearsal did not fit the budget", true);
  const name = `delegatus-rehearsal-${randomUUID()}`;
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  const memory = `${Math.max(1, Math.min(12, Math.trunc(os.totalmem() / (2 * GIB))))}g`;
  try {
    const result = await command([
      "docker", "run", "--rm", "--init", "--network", "none", "--name", name,
      "--user", `${uid}:${gid}`, "--memory", memory, "--memory-swap", memory,
      "--mount", `type=bind,source=${directory},target=/rehearsal`,
      "-e", "LLV_STATE_DIR=/rehearsal", "-e", "HOME=/tmp/rehearsal-home",
      "-e", "XDG_CONFIG_HOME=/tmp/rehearsal-home/config", "-e", "XDG_CACHE_HOME=/tmp/rehearsal-home/cache",
      "-e", "CODEX_HOME=/tmp/rehearsal-home/codex", "-e", "LLV_RUNTIME_HOST_SOCKET=/tmp/rehearsal-host.sock",
      "-e", `LLV_AGENT_REGISTRY_SQLITE=${release.registryMode}`,
      "--entrypoint", "/usr/bin/timeout", release.image, "--kill-after=5", "85",
      CANDIDATE_PERFORMANCE_IMAGE_BIN, "run", CANDIDATE_REHEARSAL_ENTRY,
    ], { timeoutMs: Math.min(left(), RUN_MS) });
    if (result.code === 124 || (result.code !== 0 && result.stderr.startsWith("docker run --rm --init timed out"))) {
      return failed("local rehearsal reached its deadline", true);
    }
    try {
      const report = parseRehearsal(result.stdout);
      if (result.code !== (report.storage.ok && report.board?.ok ? 0 : 1)) throw new Error("unexpected rehearsal exit");
      return { report };
    } catch {
      return failed("storage compatibility unverified: the candidate rehearsal did not provide a usable report", false);
    }
  } finally {
    // The command can die before Docker has reaped --rm. Address only the
    // scratch container reserved by this invocation.
    await command(["docker", "container", "rm", "--force", name], { timeoutMs: 2_000 }).catch(() => undefined);
  }
}

export async function measureLocalCandidateState(input: {
  state: string;
  directory: string;
  candidate: RehearsalRelease;
  previous: RehearsalRelease | null;
  deadline: number;
  command: Command;
}): Promise<CandidateRehearsalOutcome & { copyCpuSeconds: number }> {
  let copyCpuSeconds = 0;
  const stopped = (detail: string, retryable: boolean) => ({
    storage: { ok: false, detail }, board: null, timing: null, attempts: [], retryable, copyCpuSeconds,
  } satisfies CandidateRehearsalOutcome & { copyCpuSeconds: number });
  const root = fs.mkdtempSync(path.join(input.directory, "rehearsal-"));
  try {
    const estimated = [...COPIED_FILES, ...SQLITE_FILES.map(name => `${name}-wal`)]
      .reduce((bytes, name) => bytes + existingSize(path.join(input.state, name)), 0);
    const free = freeBytes(root);
    if (free < GIB + estimated) return stopped(`storage compatibility unverified: rehearsal needs ${GIB + estimated} bytes, ${free} free`, true);
    const paired = input.previous !== null && free >= GIB + 2 * estimated;
    const seed = path.join(root, "seed");
    const copy = (work: () => void) => {
      const start = process.cpuUsage();
      try { work(); }
      finally {
        const cpu = process.cpuUsage(start);
        copyCpuSeconds += (cpu.user + cpu.system) / 1e6;
      }
    };
    if (paired) copy(() => copyCandidateState(input.state, seed));
    const budget = candidateRehearsalBudget(paired, input.deadline);
    const result = await compareCandidateRehearsal(paired, async order => {
      let base: CandidateRehearsalRun | null = null;
      let candidate = failed("local rehearsal did not fit the budget", true) as CandidateRehearsalRun;
      for (const member of order) {
        const release = member === "base" ? input.previous! : input.candidate;
        const directory = path.join(root, member);
        let observation: CandidateRehearsalRun;
        try {
          copy(() => {
            if (paired) fs.cpSync(seed, directory, { recursive: true, errorOnExist: true, force: false });
            else copyCandidateState(input.state, directory);
          });
          observation = await runRehearsal(release, directory, budget.deadline(), input.command);
        } finally {
          fs.rmSync(directory, { recursive: true, force: true });
        }
        if (member === "base") base = observation;
        else {
          candidate = observation;
          if ("report" in candidate && (!candidate.report.storage.ok || !candidate.report.board?.ok)) break;
        }
      }
      return { candidate, base };
    }, budget.repeatFits);
    return { ...result, copyCpuSeconds };
  } catch (error) {
    return stopped("storage compatibility unverified: the rehearsal copy could not be prepared",
      ["ENOSPC", "EDQUOT", "SQLITE_BUSY", "SQLITE_LOCKED"].includes(String((error as NodeJS.ErrnoException)?.code)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
