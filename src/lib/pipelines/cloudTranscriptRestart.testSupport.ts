import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostedCloudPrincipal } from "./cloudHostedClient";
import type { CloudRuntime } from "./cloudStage";
import type { CloudTranscriptReply, CloudTranscriptStep } from "./cloudTranscriptContract";
import { MODEL, THREAD, transcriptProvider } from "./fixtures/cloudTranscriptProvider";
import type { Pipeline } from "./types";

type Row = Record<string, unknown>;
export const NONCE = "c0ffee".padEnd(32, "0");
export const TOKEN = "b0a7".padEnd(32, "1");
export const codexAuth = (subject: string) => ({ token: `h.${Buffer.from(JSON.stringify({ sub: subject })).toString("base64url")}.s`, account: "routing-fixture" });
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** An installation on disk, the provider it reads, and the Viewer processes that come and go over them. */
export function installation() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-restart-")), provider = transcriptProvider();
  const at = (...names: string[]) => path.join(root, ...names);
  for (const name of ["home/.claude", "home/.codex", "config", "tmp", "state"]) fs.mkdirSync(at(name), { recursive: true, mode: 0o700 });
  const claudeHome = at("home/.claude");
  const signIn = (user: string | null, plan = "team") => {
    fs.writeFileSync(at("home/.claude.json"), JSON.stringify(user ? { oauthAccount: { organizationUuid: "org-fixture", accountUuid: user } } : {}));
    if (user) fs.writeFileSync(at("home/.claude/.credentials.json"), JSON.stringify({ claudeAiOauth: { ["accessToken" as const]: `login-of-${user}`, subscriptionType: plan } }), { mode: 0o600 });
    else fs.rmSync(at("home/.claude/.credentials.json"), { force: true });
    if (user) fs.writeFileSync(at("home/.codex/auth.json"), JSON.stringify(codexAuth(user)));
    else fs.rmSync(at("home/.codex/auth.json"), { force: true });
  };
  signIn("user-a");
  let child: ChildProcess | null = null, port = 0;
  const viewer = {
    async start() {
      child = spawn(process.execPath, [path.join(import.meta.dir, "fixtures/cloudTranscriptRestart.ts")], { cwd: path.resolve(import.meta.dir, "../../.."), stdio: ["ignore", "pipe", "pipe"],
        env: { NODE_ENV: "test", PATH: process.env.PATH, HOME: at("home"), XDG_CONFIG_HOME: at("config"), TMPDIR: at("tmp"), LLV_STATE_DIR: at("state"), LLV_CLOUD_TRANSCRIPT_PROBE: "1", LLV_CLOUD_TRANSCRIPT_PROVIDER: provider.origin } });
      let errors = "";
      child.stderr!.on("data", chunk => { errors += String(chunk); });
      port = await new Promise<number>((resolve, reject) => {
        child!.stdout!.once("data", chunk => resolve((JSON.parse(String(chunk)) as { port: number }).port));
        child!.once("exit", code => reject(new Error(`the Viewer fixture ended with ${code}: ${errors.slice(-2_000)}`)));
      });
    },
    /** Ends it as a crash does: nothing it holds in memory is written. */
    async kill() {
      const ended = child!; child = null;
      const gone = new Promise(resolve => ended.once("exit", resolve));
      ended.kill("SIGKILL");
      await gone;
    },
    fetch: (target: string, init?: RequestInit) => fetch(new URL(target, `http://127.0.0.1:${port}`), init),
    async restart() { await viewer.kill(); await viewer.start(); },
  };
  const lanes = async (rows: Pipeline[]) => {
    const response = await viewer.fetch("/lanes", { method: "POST", body: JSON.stringify(rows) });
    if (!response.ok) throw new Error(`the fixture's lanes were refused: ${await response.text()}`);
  };
  const page = async (lane: string, query: Record<string, string> = {}) => {
    const response = await viewer.fetch(`/api/pipelines/${lane}/transcript?${new URLSearchParams({ stageId: "review", attempt: "1", ...query })}`);
    return { status: response.status, body: await response.json() as CloudTranscriptReply & { code?: string } };
  };
  return {
    root, state: at("state"), folder: at("state", "cloud-conversations"), provider, viewer, signIn, lanes, page,
    /** The whole conversation as a window reads it: opened, then scrolled back to its start. */
    async read(lane: string) {
      const steps: CloudTranscriptStep[] = [];
      let gaps = 0;
      const opened = await page(lane, { first: "1" });
      for (let next = opened; ;) {
        if (next.status !== 200) return { status: next.status, code: next.body.code, steps, gaps, opened };
        steps.unshift(...next.body.steps);
        if (next.body.gap) gaps++;
        if (next.body.before === null) return { status: 200, steps, gaps, opened };
        next = await page(lane, { before: next.body.before });
      }
    },
    /** Changes the account registries as the operator would, in the running Viewer. */
    accounts: (change: Row) => viewer.fetch("/accounts", { method: "POST", body: JSON.stringify(change) }),
    collect: (query = "") => viewer.fetch(`/collect${query}`),
    /** A real lane's record with its attempt as the engine leaves it. */
    lane(base: Pipeline, id: string, runtime: CloudRuntime, how: "running" | "finished" | "failed" | "closed", over: Row = {}): Pipeline {
      // The branch, the worktree and the delivery owner all carry the lane's id.
      const lane = JSON.parse(JSON.stringify(base).replaceAll(base.id, id)) as Pipeline, attempt = lane.runs[0]!.attempts.at(-1)!, ended = new Date(Date.now() - 120_000).toISOString();
      if (how === "closed") Object.assign(lane, { state: "closed", closedAt: ended, cursor: null });
      if (how === "finished") Object.assign(lane, { state: "completed", cursor: null });
      Object.assign(attempt.definition!, { runtime });
      const result = { output: "All checked.", verdict: { status: "pass", findings: [] } };
      Object.assign(attempt, how === "finished" ? { state: "passed", completedAt: ended } : how === "failed" ? { state: "failed", completedAt: ended, error: "the turn failed" } : {});
      const claude = runtime === "claude-cloud", { login, ...rest } = over;
      Object.assign(attempt.cloud!, { phase: how === "finished" ? "completed" : how === "failed" ? "failed" : "polling", polls: 3, accountId: "default",
        ...(how === "finished" ? { result } : {}), ...(how === "failed" ? { error: "the turn failed", failureConfirmed: true } : {}),
        ...(claude ? { taskId: "cse_fixture0001", taskUrl: "https://claude.ai/code/session_fixture0001", thread: { threadId: "cse_fixture0001", turnId: TOKEN }, environmentPrincipal: digest([claudeHome, "org-fixture"]),
          claudeSubmission: { nonce: NONCE, startedAt: 1, sent: [], ...(login === null ? {} : { login: digest([claudeHome, "org-fixture", login ?? "user-a"]) }) } }
          : { taskId: THREAD, taskUrl: `codex://threads/${THREAD}?hostId=durable`, environmentId: "asenvcfg_fixture", environmentPrincipal: hostedCloudPrincipal(codexAuth("user-a")),
            thread: { threadId: THREAD, turnId: "turn-1", hosted: { environmentId: "ccarenv_fixture", cwd: "/workspace/project", model: MODEL } } }), ...rest });
      return lane;
    },
    async close() { if (child) await viewer.kill(); await provider.stop(); fs.rmSync(root, { recursive: true, force: true }); },
  };
}
