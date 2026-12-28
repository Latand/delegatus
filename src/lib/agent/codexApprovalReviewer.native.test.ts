import { stopFixtureProcess } from "@/lib/testing/fixtureProcess";
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { codexSubagentArgs } from "./codexSpawnPolicy";

/* scripts/verify-native-codex-runtime.ts runs this file on every supported
   Codex. A named binary is never skipped, even when it cannot start. */
const binary = process.env.LLV_CODEX_BINARY ?? Bun.which("codex");
if (!binary) console.warn("codexApprovalReviewer.native.test.ts: skipped, no codex on PATH and LLV_CODEX_BINARY is unset; the native-codex CI shards run it");
test.skipIf(!binary)("the installed Codex keeps the account's reviewer over a trusted project's, fresh and resumed", async () => {
  /* `named: false` drops the launch's reviewer and shows that the project
     setting is really in force in this fixture. */
  await Promise.all(([
    { account: "", project: "", named: true, expected: "user" },
    { account: "user", project: "", named: true, expected: "user" },
    { account: "auto_review", project: "", named: true, expected: "auto_review" },
    { account: "", project: "auto_review", named: true, expected: "user" },
    { account: "user", project: "auto_review", named: true, expected: "user" },
    { account: "auto_review", project: "user", named: true, expected: "auto_review" },
    { account: "user", project: "auto_review", named: false, expected: "auto_review" },
    { account: "auto_review", project: "user", named: false, expected: "user" },
  ] as const).map(async ({ account, project, named, expected }) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-reviewer-thread-test-")));
    const codexHome = path.join(root, "home", ".codex");
    const cwd = path.join(root, "project");
    for (const directory of [codexHome, path.join(root, "tmp"), path.join(cwd, ".codex"), path.join(cwd, ".git")]) fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
    if (project) fs.writeFileSync(path.join(cwd, ".codex", "config.toml"), `approvals_reviewer="${project}"\n`);
    // Plugin sync would start git children that outlive the app-server.
    fs.writeFileSync(path.join(codexHome, "config.toml"),
      `${account ? `approvals_reviewer="${account}"\n` : ""}[projects.${JSON.stringify(cwd)}]\ntrust_level="trusted"\n[features]\nplugins=false\napps=false\n[analytics]\nenabled=false\n`);
    const env: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH, HOME: path.join(root, "home"), CODEX_HOME: codexHome,
      XDG_CONFIG_HOME: path.join(root, "config"), TMPDIR: path.join(root, "tmp"),
      LLV_STATE_DIR: path.join(root, "state"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" };
    const args = named
      ? codexSubagentArgs(binary!, true, env, { codexHome, approvalPolicy: "on-request" }).filter((arg) => arg !== "--no-daemon")
      : ["-c", "agents.enabled=true"];
    const child = spawn(binary!, [...args, "app-server"], { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
    const done = new Promise<void>((resolve) => child.once("close", () => resolve()));
    child.stderr.resume();
    const waiting = new Map<number, (message: { error?: unknown; result?: unknown }) => void>();
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => { const message = JSON.parse(line); waiting.get(message.id)?.(message); });
    let id = 0;
    const rpc = async (method: string, params: unknown) => {
      const request = ++id;
      const message = await new Promise<{ error?: unknown; result?: unknown }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 15_000);
        waiting.set(request, (value) => { clearTimeout(timer); resolve(value); });
        child.stdin.write(JSON.stringify({ id: request, method, params }) + "\n");
      });
      expect(message.error).toBeUndefined();
      return message.result as { thread: { id: string }; approvalsReviewer: string };
    };
    const access = { cwd, sandbox: "workspace-write", approvalPolicy: "on-request" };
    try {
      await rpc("initialize", { clientInfo: { name: "policy-fixture", version: "1" }, capabilities: { experimentalApi: true } });
      const started = await rpc("thread/start", access);
      await rpc("thread/inject_items", { threadId: started.thread.id, items: [{ type: "message", role: "user", content: [{ type: "input_text", text: "fixture" }] }] });
      const resumed = await rpc("thread/resume", { threadId: started.thread.id, ...access });
      expect({ account, project, named, started: started.approvalsReviewer, resumed: resumed.approvalsReviewer })
        .toEqual({ account, project, named, started: expected, resumed: expected });
    } finally {
      lines.close();
      child.stdin.end();
      await stopFixtureProcess(child);
      await done;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }));
}, 30_000);
