"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { INSTALL_PROGRAMS, type InstallJobView, type InstallOffer, type InstallProgram } from "@/lib/agentInstall/sources";

/**
 * The Accounts step's read of the install job (docs/design/onboarding-v2.md
 * §4.3): how this host offers an install, each program's newest job, and the
 * press that starts or stops one. While a job runs it is polled by its
 * operation id, the way a Claude sign-in is. A job that ends well is followed
 * by one "Check again", so its row turns to "Installed, signed out".
 */

export type AgentInstall = {
  offer: InstallOffer;
  jobs: Partial<Record<InstallProgram, InstallJobView>>;
  /** A program whose press is on its way to the server, or whose finished install is being looked up. */
  busy: Partial<Record<InstallProgram, boolean>>;
  start(program: InstallProgram): void;
  cancel(program: InstallProgram): void;
};

/** Until the server has answered, and wherever it cannot be asked, a row shows its command to copy, as before. */
export const NO_INSTALL: AgentInstall = { offer: { mode: "command", reason: null }, jobs: {}, busy: {}, start: () => {}, cancel: () => {} };

const POLL_MS = 1_000;
const MODES: readonly string[] = ["button", "command", "no_build"];
const STATES: readonly string[] = ["running", "succeeded", "failed", "canceled"];
const STEPS: readonly string[] = ["download", "install", "check"];

/** Reads one job as the routes answer it; anything else is no job. */
export function installJobView(value: unknown): InstallJobView | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Partial<InstallJobView>;
  if (typeof row.operationId !== "string" || !(INSTALL_PROGRAMS as readonly string[]).includes(String(row.program)) || !STATES.includes(String(row.state)) || !STEPS.includes(String(row.step))) return null;
  const failure = row.failure && typeof row.failure === "object" && typeof row.failure.code === "string"
    ? { code: row.failure.code, exitCode: typeof row.failure.exitCode === "number" ? row.failure.exitCode : null, started: row.failure.started === true } : null;
  const details = row.details && typeof row.details === "object" ? {
    source: String(row.details.source ?? ""), folder: String(row.details.folder ?? ""), sha256: typeof row.details.sha256 === "string" ? row.details.sha256 : null,
    log: Array.isArray(row.details.log) ? row.details.log.filter((line): line is string => typeof line === "string") : [],
  } : null;
  return { operationId: row.operationId, program: row.program as InstallProgram, state: row.state!, step: row.step!, elapsedMs: typeof row.elapsedMs === "number" && row.elapsedMs > 0 ? row.elapsedMs : 0, failure, details };
}

function installOfferOf(value: unknown): InstallOffer | null {
  if (!value || typeof value !== "object") return null;
  const { mode, reason } = value as { mode?: unknown; reason?: unknown };
  if (!MODES.includes(String(mode))) return null;
  return { mode: mode as InstallOffer["mode"], reason: reason === "member" || reason === "staging" || reason === "container" || reason === "platform" ? reason : null };
}

async function answerOf(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await response.json();
    return body && typeof body === "object" ? body as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export function useAgentInstall(onInstalled: () => unknown, pollMs = POLL_MS): AgentInstall {
  const [offer, setOffer] = useState<InstallOffer>(NO_INSTALL.offer);
  const [jobs, setJobs] = useState<AgentInstall["jobs"]>({});
  const [busy, setBusy] = useState<AgentInstall["busy"]>({});
  const installed = useRef(onInstalled);
  useEffect(() => { installed.current = onInstalled; }, [onInstalled]);
  /* The operations whose good end has been followed up already. */
  const followed = useRef(new Set<string>());
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const mark = useCallback((program: InstallProgram, on: boolean) => setBusy((held) => ({ ...held, [program]: on })), []);

  /* A job that ended well is looked up once: the rows read the same check, and until it answers the row keeps its last step. */
  const settle = useCallback((job: InstallJobView) => {
    if (job.state !== "succeeded" || followed.current.has(job.operationId)) return;
    followed.current.add(job.operationId);
    mark(job.program, true);
    void Promise.resolve().then(() => installed.current()).catch(() => {}).finally(() => { if (alive.current) mark(job.program, false); });
  }, [mark]);

  const read = useCallback(() => fetch("/api/accounts/install")
    .then((response) => response.ok ? answerOf(response) : null)
    .catch(() => null)
    .then((body) => {
      if (!body || !alive.current) return;
      const next = installOfferOf(body.offer);
      if (next) setOffer(next);
      const listed = body.jobs && typeof body.jobs === "object" ? body.jobs as Record<string, unknown> : {};
      const found: AgentInstall["jobs"] = {};
      for (const program of INSTALL_PROGRAMS) {
        const job = installJobView(listed[program]);
        /* An install that ended before this page opened is history: only one that runs joins the rows. */
        if (job?.state === "running") found[program] = job;
      }
      setJobs((held) => ({ ...held, ...found }));
    }), []);
  useEffect(() => { void read(); }, [read]);

  const running = useMemo(() => INSTALL_PROGRAMS.map((program) => jobs[program]).filter((job): job is InstallJobView => job?.state === "running").map((job) => `${job.program}:${job.operationId}`).join(","), [jobs]);
  useEffect(() => {
    if (!running) return;
    /* One round at a time: a slow answer is never asked for twice, and a job is dropped once. */
    let asking = false;
    const dropped = new Set<string>();
    const poll = async () => {
      if (asking) return;
      asking = true;
      try { await round(); } finally { asking = false; }
    };
    const round = async () => {
      for (const entry of running.split(",")) {
        const [program, operationId] = entry.split(":") as [InstallProgram, string];
        if (dropped.has(operationId)) continue;
        const response = await fetch(`/api/accounts/install/${encodeURIComponent(operationId)}`).catch(() => null);
        if (!alive.current || !response) continue;
        if (response.status === 404) {
          /* The Viewer no longer knows the job: the row falls back to what the next check finds. */
          dropped.add(operationId);
          setJobs((held) => { if (held[program]?.operationId !== operationId) return held; const rest = { ...held }; delete rest[program]; return rest; });
          void Promise.resolve().then(() => installed.current()).catch(() => {});
          continue;
        }
        const job = response.ok ? installJobView((await answerOf(response))?.install) : null;
        if (!job || !alive.current) continue;
        setJobs((held) => held[program]?.operationId === operationId ? { ...held, [program]: job } : held);
        settle(job);
      }
    };
    const timer = setInterval(() => { void poll(); }, pollMs);
    return () => clearInterval(timer);
  }, [running, settle, pollMs]);

  const start = useCallback((program: InstallProgram) => {
    mark(program, true);
    void fetch("/api/accounts/install", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ program }) })
      .then(async (response) => {
        const job = response.status === 202 ? installJobView((await answerOf(response))?.install) : null;
        if (!alive.current) return;
        if (job) { setJobs((held) => ({ ...held, [program]: job })); settle(job); }
        /* A refusal means the host offers something else than this page believed: it is read again. */
        else await read();
      })
      .catch(() => {})
      .finally(() => { if (alive.current) mark(program, false); });
  }, [mark, read, settle]);

  const cancel = useCallback((program: InstallProgram) => {
    const job = jobs[program];
    if (!job || job.state !== "running") return;
    mark(program, true);
    void fetch(`/api/accounts/install/${encodeURIComponent(job.operationId)}`, { method: "DELETE" })
      .then(async (response) => {
        const ended = response.ok ? installJobView((await answerOf(response))?.install) : null;
        if (ended && alive.current) setJobs((held) => held[program]?.operationId === ended.operationId ? { ...held, [program]: ended } : held);
      })
      .catch(() => {})
      .finally(() => { if (alive.current) mark(program, false); });
  }, [jobs, mark]);

  return useMemo(() => ({ offer, jobs, busy, start, cancel }), [offer, jobs, busy, start, cancel]);
}
