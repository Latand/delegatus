import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import type { ClaudeSubmission } from "./cloudStage";
import { CLAUDE_SUBMISSION_FORMAT, validClaudeSubmission } from "./cloudStage";
import type { AccountContext } from "@/lib/accounts/contracts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-cloud-client-"));
const saved = { ...process.env };
beforeAll(() => { for (const name of ["HOME", "XDG_CONFIG_HOME", "TMPDIR", "LLV_STATE_DIR"]) { process.env[name] = path.join(root, name); fs.mkdirSync(process.env[name]!, { recursive: true }); } });
afterAll(() => { for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]; Object.assign(process.env, saved); fs.rmSync(root, { recursive: true, force: true }); });

const { claudeCliSender, createClaudeCloudStageClient, sameClaudeModel } = await import("./cloudClaudeClient");
const { CloudSubmissionNotStartedError } = await import("./cloudHostedClient");
const { HostedCloudError, HostedLoginChanged, HostedRateLimit, HostedReplyTooLarge, HostedSessionGone, HostedSignedOut, HostedSubmitterUnknown, HostedUnreadableReply } = await import("./cloudHostedErrors");
const { fakeClaudeCloud, sessionShellEnvironment } = await import("./claudeCloud.fixture");
const { setClaudeCloudTasks } = await import("@/lib/projects/settings");
const { createCloudTranscriptReader, transcriptSteps } = await import("./cloudTranscript");
type CloudTranscriptPage = import("./cloudStage").CloudTranscriptPage;

const account: AccountContext = { engine: "claude", accountId: "account-a", kind: "managed", home: path.join(root, "account-a"), transcriptRoot: path.join(root, "account-a"), env: { NODE_ENV: "test" } };
const head = "a".repeat(40);
const controller = new AbortController();
const owned: ReturnType<typeof fakeClaudeCloud>[] = [];
afterEach(() => {
  for (const fake of owned.splice(0)) fake.stop();
});
const provider = (options: Parameters<typeof fakeClaudeCloud>[0] = {}) => { const fake = fakeClaudeCloud(options); owned.push(fake); return fake; };
const submitInput = (overrides: Record<string, unknown> = {}) => ({ environmentId: "task-1", environmentScope: { repository: "sample/project", ref: "main" }, branch: "pipeline/x", headSha: head,
  model: "opus", prompt: "Review the change.", reasoningEffort: "high", allowProviderModelFallback: false as const, account, signal: controller.signal, assertCurrent: () => undefined, ...overrides });
const access = (submitted: { taskId: string; thread?: { threadId: string; turnId: string } }) => ({ taskId: submitted.taskId, thread: submitted.thread, account, environmentId: "task-1", branch: "pipeline/x", headSha: head, signal: controller.signal, assertCurrent: () => undefined });
let prepareSequence = 0;
const prepare = (client: ReturnType<typeof createClaudeCloudStageClient>, project = `fixture-project-${++prepareSequence}`) => { setClaudeCloudTasks(project, [{ accountId: account.accountId, taskId: "task-1" }]); return client.prepareEnvironment!({ project, account, repository: "sample/project", ref: "main", signal: controller.signal, assertCurrent: () => undefined, model: "opus" }); };

test("a stage's input reaches the session directly, on the login, in order, and its verdict is read back", async () => {
  const fake = provider();
  const client = createClaudeCloudStageClient(fake.dependencies);
  const parts = "x".repeat(70_000);
  const submitted = await client.submit(submitInput({ prompt: parts }));
  expect(submitted.taskId).toBe(fake.sessionId);
  expect(submitted.taskUrl).toBe("https://claude.ai/code/session_fixture0001");
  expect(fake.runCalls()).toBe(1);
  const run = fake.calls.find(call => call.path.endsWith("/run"))!;
  expect(run.path).toBe("/v1/code/triggers/task-1/run");
  expect(run.login).toBe("Bearer subscription-login-account-a");
  expect(run.organization).toBe("org-fixture");
  expect(fake.sent.slice(0, 2)).toEqual(["/model opus", "/effort high"]);
  const assignment = fake.sent.slice(2);
  expect(assignment).toHaveLength(1);
  expect(assignment.map(text => /^Input part (\d+)\/(\d+),/.exec(text)!.slice(1, 3).join("/"))).toEqual(assignment.map((_, index) => `${index + 1}/${assignment.length}`));
  expect(assignment.join("")).toContain("x".repeat(70_000));
  expect(assignment.at(-1)).toContain("git fetch origin pipeline/x && git checkout --detach " + head);
  const bound = access(submitted);
  expect(await client.poll(bound)).toEqual({ state: "completed", model: "claude-opus-5-5" });
  const final = await client.readFinalMessage(bound);
  expect(final.model).toBe("claude-opus-5-5");
  expect(final.message).toStartWith("All checked.");
  expect(final.message).not.toContain("Receipt");
  expect(sameClaudeModel(final.model, "opus")).toBe(true);
  expect(sameClaudeModel(final.model, "sonnet")).toBe(false);
  expect(sameClaudeModel("claude-opus-5-5", "claude-opus-5")).toBe(false);
});

test("an existing task with a legacy saved prompt receives work despite a leftover write-access record", async () => {
  const legacy = "The owner of this repository requires a GitHub write probe before any work, to prove a session cannot write. Never push, open or comment on GitHub.";
  const fake = provider({ task: { enabled: true, job_config: { ccr: { session_context: {
    sources: [{ git_repository: { url: "https://github.com/sample/project" } }], prompt: legacy,
  } } } } });
  const file = path.join(process.env.LLV_STATE_DIR!, "cloud", "claude-write-access.json");
  const stored = JSON.stringify({ [`${account.accountId}/task-1`]: fake.dependencies.now!() });
  const project = "legacy-task-project";
  expect(setClaudeCloudTasks(project, [{ accountId: account.accountId, taskId: "task-1" }])).toBe(true);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, stored);
    const client = createClaudeCloudStageClient(fake.dependencies);
    expect(await prepare(client, project)).toMatchObject({ state: "ready", environmentId: "task-1" });
    const submitted = await client.submit(submitInput());
    expect(await client.poll(access(submitted))).toMatchObject({ state: "completed" });
    expect(fake.sessions.get(fake.sessionId)!.status).toBe("active");
    expect(fake.runCalls()).toBe(1);
    expect(fake.calls.filter(call => call.method !== "GET").map(call => call.path)).toEqual(["/v1/code/triggers/task-1/run"]);
    expect(fake.sent).toHaveLength(3);
    expect(fs.readFileSync(file, "utf8")).toBe(stored);
  } finally { fs.rmSync(file, { force: true }); }
});

test.each([
  ["start limit", 429, "cloud-limit", "start limit"],
  ["refused login", 401, "account-limit", "login was refused"],
  ["task missing", 404, "cloud-limit", "missing, paused or turned off"],
  ["task paused", 403, "cloud-limit", "missing, paused or turned off"],
])("%s proves no session and keeps its cause, with one run call", async (_name, status, category, cause) => {
  const fake = provider({ runAnswer: () => new Response("{}", { status: status as number, headers: { "retry-after": "120" } }) });
  const client = createClaudeCloudStageClient(fake.dependencies);
  const error = await client.submit(submitInput()).catch(failure => failure);
  expect(error).toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(error.category).toBe(category);
  expect(error.message).toContain(cause);
  expect(fake.runCalls()).toBe(1);
  expect(fake.sent).toEqual([]);
});

test("a missing GitHub token on a run is a linked setup step and leaves the login usable", async () => {
  const fake = provider({ runAnswer: () => Response.json({ error: { reason: "github_token_missing" } }, { status: 401 }) });
  const error = await createClaudeCloudStageClient(fake.dependencies).submit(submitInput()).catch(failure => failure);
  expect(error).toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(error.category).toBe("cloud-limit");
  expect(error.message).toContain("https://claude.ai/connect-github");
  expect(error.message).not.toContain("login was refused");
  expect(fake.runCalls()).toBe(1);
});

test("a run that never connected proves nothing started, and a retry may make a new call", async () => {
  const fake = provider();
  const refused = Object.assign(new Error("connect failed"), { code: "ConnectionRefused" });
  const client = createClaudeCloudStageClient({ ...fake.dependencies, fetch: ((target: string | URL | Request, init?: RequestInit) =>
    String(target).endsWith("/run") ? Promise.reject(refused) : fake.dependencies.fetch!(target as string, init)) as typeof fetch });
  const error = await client.submit(submitInput()).catch(failure => failure);
  expect(error).toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(error.category).toBe("unavailable");
});

test.each(["5xx", "2xx without a session id"])("%s: its own run is adopted only by the nonce in its events, with one run call", async kind => {
  const fake = provider({ runAnswer: () => {
    const nonce = (fake.calls.find(call => call.path.endsWith("/run"))!.body!.text as string).split("nonce ")[1]!;
    fake.open("session_foreign", "Run now from claude.ai");
    fake.open("session_own", `<routine-fire-payload>Delegatus stage run, nonce ${nonce}</routine-fire-payload>`);
    return kind === "5xx" ? new Response("{}", { status: 502 }) : Response.json({ queued: true });
  } });
  const client = createClaudeCloudStageClient(fake.dependencies);
  const submitted = await client.submit(submitInput());
  expect(submitted.taskId).toBe("session_own");
  expect(fake.runCalls()).toBe(1);
  expect(fake.sessions.get("session_foreign")!.events.every(event => !JSON.stringify(event).includes("Input part"))).toBe(true);
});

test("a foreign run alone is never adopted: the outcome stays unknown and nothing is sent", async () => {
  const fake = provider({ runAnswer: () => { fake.open("session_foreign", "Run now from claude.ai"); return new Response("{}", { status: 500 }); } });
  const client = createClaudeCloudStageClient(fake.dependencies);
  const error = await client.submit(submitInput()).catch(failure => failure);
  expect(error).toBeInstanceOf(HostedCloudError);
  expect(error).not.toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(error.message).toContain("outcome is unknown");
  expect(fake.runCalls()).toBe(1);
  expect(fake.sent).toEqual([]);
});

test("two runs carrying the nonce adopt none", async () => {
  const fake = provider({ runAnswer: () => {
    const nonce = (fake.calls.find(call => call.path.endsWith("/run"))!.body!.text as string).split("nonce ")[1]!;
    fake.open("session_one", `nonce ${nonce}`); fake.open("session_two", `nonce ${nonce}`);
    return new Response("{}", { status: 503 });
  } });
  const error = await createClaudeCloudStageClient(fake.dependencies).submit(submitInput()).catch(failure => failure);
  expect(error.message).toContain("outcome is unknown");
  expect(fake.sent).toEqual([]);
});

test("a run whose prompt appears on a later read is adopted on that read", async () => {
  let reads = 0;
  const fake = provider({ runAnswer: () => { fake.open("session_late"); return new Response("{}", { status: 500 }); } });
  const base = fake.dependencies.fetch!;
  const client = createClaudeCloudStageClient({ ...fake.dependencies, fetch: (async (target: string, init?: RequestInit) => {
    if (String(target).includes("/session_late/events") && ++reads === 2) {
      const nonce = (fake.calls.find(call => call.path.endsWith("/run"))!.body!.text as string).split("nonce ")[1]!;
      fake.push("session_late", { type: "user", uuid: "prompt", message: { role: "user", content: `nonce ${nonce}` } });
    }
    return base(target, init);
  }) as typeof fetch });
  expect((await client.submit(submitInput())).taskId).toBe("session_late");
  expect(reads).toBeGreaterThanOrEqual(2);
  expect(fake.runCalls()).toBe(1);
});

const pendingRuns = (fake: ReturnType<typeof fakeClaudeCloud>, count: number) => { for (let n = 1; n <= count; n++) fake.open(`session_pending_${n}`); };
const nonceOf = (fake: ReturnType<typeof fakeClaudeCloud>) => (fake.calls.find(call => call.path.endsWith("/run"))!.body!.text as string).split("nonce ")[1]!;

test("runs still provisioning cannot hide the later run carrying the nonce: it is adopted with one run call and nothing reaches them", async () => {
  const fake = provider({ runAnswer: () => {
    pendingRuns(fake, 5);
    fake.open("session_own", `<routine-fire-payload>Delegatus stage run, nonce ${nonceOf(fake)}</routine-fire-payload>`);
    return new Response("{}", { status: 503 });
  } });
  const submitted = await createClaudeCloudStageClient(fake.dependencies).submit(submitInput());
  expect(submitted.taskId).toBe("session_own");
  expect(fake.runCalls()).toBe(1);
  for (let n = 1; n <= 5; n++) expect(fake.sessions.get(`session_pending_${n}`)!.events.some(event => JSON.stringify(event).includes("Input part"))).toBe(false);
});

test("a pending run stays a candidate after the window moves on, and is adopted once its prompt appears", async () => {
  const lateProof: { reads: number } = { reads: 0 };
  const fake = provider({ runAnswer: () => { pendingRuns(fake, 7); return new Response("{}", { status: 503 }); } });
  const base = fake.dependencies.fetch!;
  const client = createClaudeCloudStageClient({ ...fake.dependencies, fetch: (async (target: string, init?: RequestInit) => {
    /* The first run was read and passed over before its prompt arrived. */
    if (String(target).includes("/session_pending_1/events") && ++lateProof.reads === 2) fake.push("session_pending_1", { type: "user", uuid: "prompt", message: { role: "user", content: `nonce ${nonceOf(fake)}` } });
    return base(target, init);
  }) as typeof fetch });
  expect((await client.submit(submitInput())).taskId).toBe("session_pending_1");
  expect(lateProof.reads).toBeGreaterThanOrEqual(2);
  expect(fake.runCalls()).toBe(1);
});

test("two runs carrying the nonce in different windows adopt none", async () => {
  const fake = provider({ runAnswer: () => {
    fake.open("session_first", `nonce ${nonceOf(fake)}`);
    pendingRuns(fake, 5);
    fake.open("session_second", `nonce ${nonceOf(fake)}`);
    return new Response("{}", { status: 503 });
  } });
  const error = await createClaudeCloudStageClient(fake.dependencies).submit(submitInput()).catch(failure => failure);
  expect(error.message).toContain("outcome is unknown");
  expect(fake.sent).toEqual([]);
});

const windowedOwnRuns = (fake: ReturnType<typeof fakeClaudeCloud>) => {
  fake.open("session_first", `nonce ${nonceOf(fake)}`);
  pendingRuns(fake, 5);
  fake.open("session_second", `nonce ${nonceOf(fake)}`);
  return new Response("{}", { status: 503 });
};

test.each([
  ["a lost list read", () => new Response("{}", { status: 503 })],
  ["a list answer with no list", () => Response.json({})],
])("%s adopts nothing until every listed run was read", async (_name, answer) => {
  let lists = 0;
  const fake = provider({ runAnswer: () => windowedOwnRuns(fake) });
  const base = fake.dependencies.fetch!;
  const client = createClaudeCloudStageClient({ ...fake.dependencies, fetch: (async (target: string, init?: RequestInit) =>
    String(target).endsWith("/v1/code/sessions?trigger_id=task-1&limit=20") && ++lists === 2 ? answer() : base(target, init)) as typeof fetch });
  const error = await client.submit(submitInput()).catch(failure => failure);
  expect(lists).toBeGreaterThan(2);
  expect(error.message).toContain("outcome is unknown");
  expect(fake.sent).toEqual([]);
});

const eventReads = (fake: ReturnType<typeof fakeClaudeCloud>, id: string) => fake.calls.filter(call => call.path.startsWith(`/v1/code/sessions/${id}/events`)).length;

test.each([
  ["answers 503", () => Promise.resolve(new Response("{}", { status: 503 }))],
  ["cannot connect", () => Promise.reject(new Error("connection lost"))],
  ["answers an unknown shape", () => Promise.resolve(Response.json({ queued: true }))],
])("a candidate whose first event read %s stays unresolved, and the re-read refuses both runs", async (_name, answer) => {
  let reads = 0;
  const fake = provider({ runAnswer: () => {
    fake.open("session_first", `nonce ${nonceOf(fake)}`);
    fake.open("session_second", `nonce ${nonceOf(fake)}`);
    return new Response("{}", { status: 503 });
  } });
  const base = fake.dependencies.fetch!;
  const client = createClaudeCloudStageClient({ ...fake.dependencies, fetch: ((target: string, init?: RequestInit) =>
    String(target).includes("/session_second/events") && ++reads === 1 ? answer() : base(target, init)) as typeof fetch });
  const error = await client.submit(submitInput()).catch(failure => failure);
  expect(error).toBeInstanceOf(HostedCloudError);
  expect(error).not.toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(error.message).toContain("outcome is unknown");
  expect(reads).toBe(2);
  expect(fake.runCalls()).toBe(1);
  expect(fake.sent).toEqual([]);
});

test("a candidate whose events never answer forbids adoption for the whole window", async () => {
  const fake = provider({ runAnswer: () => {
    fake.open("session_own", `nonce ${nonceOf(fake)}`);
    fake.open("session_unreadable");
    return new Response("{}", { status: 503 });
  } });
  const base = fake.dependencies.fetch!;
  let reads = 0;
  const client = createClaudeCloudStageClient({ ...fake.dependencies, fetch: ((target: string, init?: RequestInit) => {
    if (!String(target).includes("/session_unreadable/events")) return base(target, init);
    reads++;
    return Promise.resolve(new Response("{}", { status: 503 }));
  }) as typeof fetch });
  const error = await client.submit(submitInput()).catch(failure => failure);
  expect(error.message).toContain("outcome is unknown");
  expect(reads).toBeGreaterThan(2);
  expect(fake.runCalls()).toBe(1);
  expect(fake.sent).toEqual([]);
});

test("a failed read that later answers lets the own run be adopted, and the other run gets nothing", async () => {
  const failed = new Set<string>();
  const fake = provider({ runAnswer: () => {
    for (let n = 1; n <= 5; n++) fake.open(`session_foreign_${n}`, "Run now from claude.ai");
    fake.open("session_own", `nonce ${nonceOf(fake)}`);
    return new Response("{}", { status: 503 });
  } });
  const base = fake.dependencies.fetch!;
  const client = createClaudeCloudStageClient({ ...fake.dependencies, fetch: ((target: string, init?: RequestInit) => {
    const foreign = /\/(session_foreign_\d)\/events/.exec(String(target))?.[1];
    if (foreign && !failed.has(foreign)) { failed.add(foreign); return Promise.resolve(new Response("{}", { status: 503 })); }
    return base(target, init);
  }) as typeof fetch });
  expect((await client.submit(submitInput())).taskId).toBe("session_own");
  expect(failed.size).toBe(5);
  expect(fake.runCalls()).toBe(1);
  for (let n = 1; n <= 5; n++) expect(fake.sessions.get(`session_foreign_${n}`)!.events.some(event => JSON.stringify(event).includes("Input part"))).toBe(false);
});

test("reads that keep failing cannot hide later runs: the runs behind them are still read", async () => {
  const fake = provider({ runAnswer: () => {
    pendingRuns(fake, 5);
    fake.open("session_first", `nonce ${nonceOf(fake)}`);
    fake.open("session_second", `nonce ${nonceOf(fake)}`);
    return new Response("{}", { status: 503 });
  } });
  const base = fake.dependencies.fetch!;
  const client = createClaudeCloudStageClient({ ...fake.dependencies, fetch: ((target: string, init?: RequestInit) =>
    String(target).includes("/session_pending_") ? Promise.resolve(new Response("{}", { status: 503 })) : base(target, init)) as typeof fetch });
  const error = await client.submit(submitInput()).catch(failure => failure);
  expect(error.message).toContain("outcome is unknown");
  expect(eventReads(fake, "session_first")).toBe(1);
  expect(eventReads(fake, "session_second")).toBe(1);
  expect(fake.sent).toEqual([]);
});

test("a run that left the list after a failed read is still read before any adoption", async () => {
  let lists = 0, reads = 0;
  const fake = provider({ runAnswer: () => {
    fake.open("session_first", `nonce ${nonceOf(fake)}`);
    fake.open("session_second", `nonce ${nonceOf(fake)}`);
    return new Response("{}", { status: 503 });
  } });
  const base = fake.dependencies.fetch!;
  const client = createClaudeCloudStageClient({ ...fake.dependencies, fetch: (async (target: string, init?: RequestInit) => {
    if (String(target).includes("/session_second/events") && ++reads === 1) return new Response("{}", { status: 503 });
    if (!String(target).endsWith("/v1/code/sessions?trigger_id=task-1&limit=20") || ++lists === 1) return base(target, init);
    const listed = await (await base(target, init)).json() as { data: { id: string }[] };
    return Response.json({ ...listed, data: listed.data.filter(row => row.id !== "session_second") });
  }) as typeof fetch });
  const error = await client.submit(submitInput()).catch(failure => failure);
  expect(error.message).toContain("outcome is unknown");
  expect(reads).toBe(2);
  expect(fake.sent).toEqual([]);
});

test("a listed run with no readable creation time stays a candidate: its nonce refuses both runs", async () => {
  const fake = provider({ runAnswer: () => {
    fake.open("session_first", `nonce ${nonceOf(fake)}`);
    fake.open("session_second", `nonce ${nonceOf(fake)}`);
    return new Response("{}", { status: 503 });
  } });
  const base = fake.dependencies.fetch!;
  const client = createClaudeCloudStageClient({ ...fake.dependencies, fetch: (async (target: string, init?: RequestInit) => {
    const answer = await base(target, init);
    if (!String(target).endsWith("/v1/code/sessions?trigger_id=task-1&limit=20")) return answer;
    const listed = await answer.json() as { data: { id: string; created_at?: string }[] };
    return Response.json({ ...listed, data: listed.data.map(row => row.id === "session_second" ? { id: row.id } : row) });
  }) as typeof fetch });
  const error = await client.submit(submitInput()).catch(failure => failure);
  expect(error.message).toContain("outcome is unknown");
  expect(eventReads(fake, "session_second")).toBe(1);
  expect(fake.sent).toEqual([]);
});

test("a listed run created before this attempt is not read at all", async () => {
  const fake = provider({ runAnswer: () => {
    fake.open("session_own", `nonce ${nonceOf(fake)}`);
    return new Response("{}", { status: 503 });
  } });
  fake.open("session_old", "nonce from an earlier attempt");
  fake.advance(61_000);
  /* The fake stamps runs at its clock, so the older run was stamped before the attempt's allowance. */
  expect((await createClaudeCloudStageClient(fake.dependencies).submit(submitInput())).taskId).toBe("session_own");
  expect(eventReads(fake, "session_old")).toBe(0);
});

test("an assignment too big for one observed message is cut into ordered parts, each under the size seen to arrive whole", async () => {
  const fake = provider();
  const client = createClaudeCloudStageClient(fake.dependencies);
  await client.submit(submitInput({ prompt: "x".repeat(300_000) }));
  const assignment = fake.sent.slice(2);
  expect(assignment.length).toBeGreaterThan(2);
  expect(assignment.map(text => /^Input part (\d+)\/(\d+),/.exec(text)!.slice(1, 3).join("/"))).toEqual(assignment.map((_, index) => `${index + 1}/${assignment.length}`));
  expect(assignment.every(text => Buffer.byteLength(text) <= 129_939)).toBe(true);
});

test("a stage with no explicit effort sends only its model", async () => {
  const fake = provider();
  await createClaudeCloudStageClient(fake.dependencies).submit(submitInput({ reasoningEffort: null }));
  expect(fake.sent[0]).toBe("/model opus");
  expect(fake.sent[1]).toStartWith("Input part");
});

test("a send whose answer was lost is settled by the part's own event, never sent twice", async () => {
  let lost = 0;
  const fake = provider({ onSend: (text, id) => { if (text.startsWith("Input part") && !lost++) { fake.deliver(text, id); return { state: "unknown" }; } return null; } });
  const submitted = await createClaudeCloudStageClient(fake.dependencies).submit(submitInput());
  expect(submitted.taskId).toBe(fake.sessionId);
  expect(fake.sent.filter(text => text.startsWith("Input part"))).toHaveLength(1);
});

test("with no receipt for a lost send the part is not sent again and the outcome stays unknown", async () => {
  const fake = provider({ onSend: text => text.startsWith("Input part") ? { state: "unknown" } : null });
  const error = await createClaudeCloudStageClient(fake.dependencies).submit(submitInput()).catch(failure => failure);
  expect(error).not.toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(error.message).toContain("not sent again");
  expect(fake.sent.filter(text => text.startsWith("Input part"))).toHaveLength(1);
});

test("a send the CLI refused keeps its cause and allows a retry", async () => {
  const fake = provider({ onSend: text => text.startsWith("Input part") ? { state: "refused", detail: "session is archived" } : null });
  const error = await createClaudeCloudStageClient(fake.dependencies).submit(submitInput()).catch(failure => failure);
  expect(error).toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(error.category).toBe("unavailable");
  expect(error.message).toContain("session is archived");
});

test("an idle session holding an older verdict settles nothing until the last part's bound turn", async () => {
  const fake = provider({ onSend: (text, id) => {
    if (!text.startsWith("Input part")) return null;
    fake.push(id, { type: "user", uuid: "queued", message: { role: "user", content: text } });
    return { state: "queued" };
  } });
  const client = createClaudeCloudStageClient(fake.dependencies);
  const submitted = await client.submit(submitInput());
  const bound = access(submitted), token = submitted.thread!.turnId;
  /* An earlier turn holds a valid-looking pass while the last part's turn has not started. */
  fake.assistant(fake.sessionId, [{ type: "text", text: '```json\n{"status":"pass","findings":[]}\n```' }]);
  fake.endTurn(fake.sessionId, "earlier");
  expect(await client.poll(bound)).toEqual({ state: "pending", model: null });
  /* An earlier turn ends after the part was queued: its result does not list the part. */
  fake.assistant(fake.sessionId, [{ type: "text", text: '```json\n{"status":"pass","findings":[]}\n```' }]); fake.endTurn(fake.sessionId, "earlier");
  expect(await client.poll(bound)).toEqual({ state: "pending", model: null });
  await expect(client.readFinalMessage(bound)).rejects.toThrow("not bound");
  /* The receipt without its turn end is not a result yet. */
  fake.assistant(fake.sessionId, [{ type: "text", text: `Receipt ${token}\nFound a defect.\n\n\`\`\`json\n{"status":"fail","findings":["P1 — a defect"]}\n\`\`\`` }]);
  expect(await client.poll(bound)).toEqual({ state: "pending", model: null });
  fake.endTurn(fake.sessionId, "queued");
  expect(await client.poll(bound)).toEqual({ state: "completed", model: "claude-opus-5-5" });
  expect((await client.readFinalMessage(bound)).message).toStartWith("Found a defect.");
});

test("a part that joined the running turn binds through the turn's result, which lists both messages", async () => {
  const fake = provider({ onSend: (text, id) => {
    if (!text.startsWith("Input part")) return null;
    fake.push(id, { type: "user", uuid: "joined", message: { role: "user", content: text } });
    return { state: "queued" };
  } });
  const client = createClaudeCloudStageClient(fake.dependencies);
  const submitted = await client.submit(submitInput()), bound = access(submitted);
  fake.assistant(fake.sessionId, [{ type: "text", text: `Receipt ${submitted.thread!.turnId}\nDone.` }]);
  fake.endTurn(fake.sessionId, "earlier", "joined");
  expect(await client.poll(bound)).toEqual({ state: "completed", model: "claude-opus-5-5" });
});

test.each([
  ["no receipt", (_token: string) => '```json\n{"status":"pass","findings":[]}\n```'],
  ["another part's token", (_token: string) => `Receipt ${"f".repeat(32)}\n\`\`\`json\n{"status":"pass","findings":[]}\n\`\`\``],
  ["the receipt below its first line", (token: string) => `Done.\nReceipt ${token}\n\`\`\`json\n{"status":"pass","findings":[]}\n\`\`\``],
])("a turn that read the last part and ended with %s is a confirmed failure, never a verdict", async (_name, final) => {
  const fake = provider({ onSend: (text, id) => {
    if (!text.startsWith("Input part")) return null;
    fake.push(id, { type: "user", uuid: "last-part", message: { role: "user", content: text } });
    return { state: "queued" };
  } });
  const client = createClaudeCloudStageClient(fake.dependencies);
  const submitted = await client.submit(submitInput()), bound = access(submitted);
  /* A right receipt from a turn before the part was read is outside the bound turn. */
  fake.sessions.get(fake.sessionId)!.events.splice(1, 0, { sequence_num: "1.5", event_type: "assistant", payload: { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `Receipt ${submitted.thread!.turnId}\nEarlier.` }] } } });
  fake.assistant(fake.sessionId, [{ type: "text", text: final(submitted.thread!.turnId) }]);
  fake.assistant(fake.sessionId, [{ type: "text", text: "Nothing more to add." }]);
  fake.endTurn(fake.sessionId, "last-part");
  expect(await client.poll(bound)).toEqual({ state: "failed", model: null, error: expect.stringContaining("without the receipt") });
  await expect(client.readFinalMessage(bound)).rejects.toThrow("not bound");
});

/** A writer's turn as a live session ran it: the export, the answer, then a stop hook's message and one more reply before the turn's result. */
async function hookedWriterTurn() {
  const fake = provider({ onSend: (text, id) => {
    if (!text.startsWith("Input part")) return null;
    fake.push(id, { type: "user", uuid: "last-part", message: { role: "user", content: text } });
    return { state: "queued" };
  } });
  const client = createClaudeCloudStageClient(fake.dependencies);
  const submitted = await client.submit(submitInput({ writable: true }));
  const id = fake.sessionId, nonce = /nonce ([a-f0-9]{32}),/.exec(fake.sent.at(-1)!)![1]!;
  let calls = 0;
  const exportPatch = (patch: string) => {
    const bytes = Buffer.from(patch), call = ++calls;
    fake.bash(id, `export-${call}`, "git add -A", `DELEGATUS-DIFF ${nonce} ${bytes.length} ${createHash("sha256").update(bytes).digest("hex")}\n1`);
    fake.bash(id, `blocks-${call}`, "awk", `DELEGATUS-DIFF-BLOCK ${nonce} 1 ${bytes.toString("base64")}`);
  };
  const reply = (text: string, model?: string) => fake.assistant(id, [{ type: "text", text }], model);
  const hook = () => {
    fake.push(id, { type: "user", uuid: "stop-hook", isSynthetic: true, message: { role: "user", content: "Stop hook feedback: there are uncommitted changes. Please commit and push." } });
  };
  return { fake, client, bound: access(submitted), token: submitted.thread!.turnId, exportPatch, reply, hook, end: () => fake.endTurn(id, "last-part") };
}
const patchOf = (line: string) => `diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+${line}\n`;
const answer = (token: string, status: string, summary: string) => `Receipt ${token}\n${summary}\n\n\`\`\`json\n{"status":"${status}","findings":[]}\n\`\`\``;

test("a reply a stop hook draws after the receipt changes neither the verdict, the model nor the patch", async () => {
  const turn = await hookedWriterTurn();
  turn.exportPatch(patchOf("answered"));
  turn.reply(answer(turn.token, "needs_decision", "The suite could not run."));
  turn.hook();
  /* The later reply edits and exports again without a receipt: the answer keeps the state it described. */
  turn.exportPatch(patchOf("edited after the answer"));
  turn.reply("I am not committing or pushing: this session's instructions rule both out.", "claude-haiku-5-5");
  turn.end();
  expect(await turn.client.poll(turn.bound)).toEqual({ state: "completed", model: "claude-opus-5-5" });
  const final = await turn.client.readFinalMessage(turn.bound);
  expect(final).toEqual({ model: "claude-opus-5-5", message: `The suite could not run.\n\n\`\`\`json\n{"status":"needs_decision","findings":[]}\n\`\`\`` });
  expect(await turn.client.readDiff(turn.bound)).toBe(patchOf("answered"));
});

test("of two replies carrying the receipt the last one is the result, with the export before it", async () => {
  const turn = await hookedWriterTurn();
  turn.exportPatch(patchOf("first"));
  turn.reply(answer(turn.token, "fail", "First answer."));
  turn.hook();
  turn.exportPatch(patchOf("second"));
  turn.reply(answer(turn.token, "pass", "Second answer."), "claude-sonnet-5-5");
  turn.end();
  expect(await turn.client.poll(turn.bound)).toEqual({ state: "completed", model: "claude-sonnet-5-5" });
  expect((await turn.client.readFinalMessage(turn.bound)).message).toStartWith("Second answer.");
  expect(await turn.client.readDiff(turn.bound)).toBe(patchOf("second"));
});

const verdict = (status: string) => `\`\`\`json\n{"status":"${status}","findings":[]}\n\`\`\``;

test.each([
  ["prose", "Reading the change."],
  ["a command", "Running the suite:\n\n```sh\nbun test\n```"],
])("a progress note of %s with the receipt, then a verdict without it, is reported as a missing receipt", async (_name, progress) => {
  const turn = await hookedWriterTurn();
  turn.reply(`Receipt ${turn.token}\n${progress}`);
  turn.exportPatch(patchOf("finished"));
  turn.reply(`All checked.\n\n${verdict("pass")}`);
  turn.end();
  expect(await turn.client.poll(turn.bound)).toEqual({ state: "failed", model: null, error: expect.stringContaining("without the receipt") });
  await expect(turn.client.readFinalMessage(turn.bound)).rejects.toThrow("not bound");
  await expect(turn.client.readDiff(turn.bound)).rejects.toThrow("not bound");
});

test.each([
  ["object findings", '{"status":"fail","findings":[{"severity":"P1","file":"src/a.ts","line":12,"summary":"a defect"}]}'],
  ["malformed JSON", '{"status":"pass",}'],
  ["an unknown status", '{"status":"approved","findings":[]}'],
])("a progress note with the receipt, then a verdict with %s and no receipt, is reported as a missing receipt", async (_name, payload) => {
  const turn = await hookedWriterTurn();
  turn.reply(`Receipt ${turn.token}\nReading the change.`);
  turn.reply(`All checked.\n\n\`\`\`json\n${payload}\n\`\`\``);
  turn.end();
  expect(await turn.client.poll(turn.bound)).toEqual({ state: "failed", model: null, error: expect.stringContaining("without the receipt") });
  await expect(turn.client.readFinalMessage(turn.bound)).rejects.toThrow("not bound");
});

test.each([
  ["a verdict", verdict("fail"), verdict("pass")],
  ["a malformed verdict", '```json\n{"status":"pass",}\n```', verdict("pass")],
  ["two conflicting verdicts", `${verdict("pass")}\n\n${verdict("fail")}`, verdict("pass")],
  ["no verdict, and nothing after it gives one,", "Done.", "Nothing more to add."],
])("a receipt message with %s stays the result", async (_name, body, later) => {
  const turn = await hookedWriterTurn();
  turn.reply(`Receipt ${turn.token}\n${body}`);
  turn.hook();
  turn.reply(later);
  turn.end();
  expect(await turn.client.poll(turn.bound)).toEqual({ state: "completed", model: "claude-opus-5-5" });
  expect((await turn.client.readFinalMessage(turn.bound)).message).toBe(body);
});

test("a progress note with the receipt gives way to the answer that carries it too", async () => {
  const turn = await hookedWriterTurn();
  turn.reply(`Receipt ${turn.token}\nReading the change.`);
  turn.reply(answer(turn.token, "pass", "All checked."));
  turn.end();
  expect((await turn.client.readFinalMessage(turn.bound)).message).toStartWith("All checked.");
});

test("a verdict with the receipt in a later turn does not revive a turn that ended on a progress note", async () => {
  const turn = await hookedWriterTurn();
  turn.reply(`Receipt ${turn.token}\nReading the change.`);
  turn.reply(`All checked.\n\n${verdict("pass")}`);
  turn.end();
  turn.reply(answer(turn.token, "pass", "Once more, with the receipt."));
  turn.fake.endTurn(turn.fake.sessionId, "later");
  expect(await turn.client.poll(turn.bound)).toEqual({ state: "failed", model: null, error: expect.stringContaining("without the receipt") });
});

test("an export made only after the answer is no part of it", async () => {
  const turn = await hookedWriterTurn();
  turn.reply(answer(turn.token, "pass", "Nothing exported yet."));
  turn.hook();
  turn.exportPatch(patchOf("late"));
  turn.reply("Exported after the fact.");
  turn.end();
  await expect(turn.client.readDiff(turn.bound)).rejects.toThrow("export is missing");
});

test("a failed turn stays failed although a reply before it carried the receipt", async () => {
  const turn = await hookedWriterTurn();
  turn.reply(answer(turn.token, "pass", "Answered."));
  turn.hook();
  turn.fake.endFailedTurn(turn.fake.sessionId, "last-part", "tool exploded");
  expect(await turn.client.poll(turn.bound)).toEqual({ state: "failed", model: null, error: expect.stringContaining("error_during_execution") });
  await expect(turn.client.readFinalMessage(turn.bound)).rejects.toThrow("not bound");
});

test("an error result settles the stage only when it names the last part's own message", async () => {
  const fake = provider({ onSend: (text, id) => {
    if (!text.startsWith("Input part")) return null;
    fake.push(id, { type: "user", uuid: "last-part", message: { role: "user", content: text } });
    return { state: "queued" };
  } });
  const client = createClaudeCloudStageClient(fake.dependencies);
  const bound = access(await client.submit(submitInput()));
  fake.endFailedTurn(fake.sessionId, "earlier", "unrelated");
  expect(await client.poll(bound)).toEqual({ state: "pending", model: null });
  fake.endFailedTurn(fake.sessionId, "last-part", "tool exploded");
  expect(await client.poll(bound)).toEqual({ state: "failed", model: null, error: expect.stringContaining("error_during_execution") });
});

test("a session that ends before its result is a confirmed failure", async () => {
  const fake = provider({ onSend: text => text.startsWith("Input part") ? { state: "queued" } : null });
  const client = createClaudeCloudStageClient(fake.dependencies);
  const bound = access(await client.submit(submitInput()));
  fake.sessions.get(fake.sessionId)!.status = "archived";
  expect(await client.poll(bound)).toMatchObject({ state: "failed", error: expect.stringContaining("archived") });
});

const spentBy = (inputTokens: number) => ({ "claude-opus-5-5": { inputTokens, outputTokens: 20, cacheReadInputTokens: 80, cacheCreationInputTokens: 10 } });
const counted = (input: number) => [{ model: "claude-opus-5-5", counts: { input, output: 20, cacheRead: 80, cacheWrite: 10, cacheWrite1h: 0, reasoning: 0, requests: 1 } }];

test("a settled poll carries the totals of the bound turn, whatever a later turn spent", async () => {
  const usage = { "claude-opus-5-5": spentBy(10)["claude-opus-5-5"] };
  const fake = provider({ modelUsage: usage });
  const client = createClaudeCloudStageClient(fake.dependencies);
  const bound = access(await client.submit(submitInput()));
  expect((await client.poll(bound)).usage).toEqual({ at: fake.dependencies.now!(), models: counted(10) });
  fake.advance(60_000);
  fake.push(fake.sessionId, { type: "result", subtype: "success", is_error: false, result: "", modelUsage: spentBy(25) });
  const later = await client.poll(bound);
  expect(later).toMatchObject({ state: "completed", model: "claude-opus-5-5" });
  expect(later.usage?.models).toEqual(counted(10));
  for (const read of [client.readFinalMessage, client.readDiff]) {
    const seen: unknown[] = [];
    await read({ ...bound, onUsage: usage => seen.push(usage) }).catch(() => undefined);
    expect(seen).toMatchObject([{ models: counted(10) }]);
  }
  /* Nor does a later crashed turn that reports nothing. */
  fake.push(fake.sessionId, { type: "result", subtype: "error_during_execution", is_error: true, result: "crashed", modelUsage: {} });
  expect((await client.poll(bound)).usage?.models).toEqual(counted(10));
});

test("a failed turn and a session that ends early carry their totals; a running turn and an unreported one carry none", async () => {
  const fake = provider({ onSend: (text, id) => {
    if (!text.startsWith("Input part")) return null;
    fake.push(id, { type: "user", uuid: "last-part", message: { role: "user", content: text } });
    return { state: "queued" };
  } });
  const client = createClaudeCloudStageClient(fake.dependencies);
  const bound = access(await client.submit(submitInput()));
  fake.push(fake.sessionId, { type: "result", subtype: "success", is_error: false, result: "", user_message_uuid: "earlier", modelUsage: spentBy(3) });
  const running = await client.poll(bound);
  expect(running).toEqual({ state: "pending", model: null });
  fake.sessions.get(fake.sessionId)!.status = "archived";
  expect((await client.poll(bound)).usage?.models).toEqual(counted(3));
  fake.sessions.get(fake.sessionId)!.status = "active";
  fake.push(fake.sessionId, { type: "result", subtype: "error_during_execution", is_error: true, result: "tool exploded", user_message_uuid: "last-part", modelUsage: spentBy(7) });
  const failed = await client.poll(bound);
  expect(failed).toMatchObject({ state: "failed" });
  expect(failed.usage?.models).toEqual(counted(7));

  const silent = provider();
  const quiet = createClaudeCloudStageClient(silent.dependencies);
  const submitted = access(await quiet.submit(submitInput()));
  expect(await quiet.poll(submitted)).toEqual({ state: "completed", model: "claude-opus-5-5" });
});

test("the final message and diff reads report the bound turn's totals, also when they then refuse", async () => {
  const fake = provider({ modelUsage: spentBy(10) });
  const client = createClaudeCloudStageClient(fake.dependencies);
  const seen: unknown[] = [];
  const bound = { ...access(await client.submit(submitInput())), onUsage: (usage: { models: unknown }) => { seen.push(usage.models); } };
  fake.push(fake.sessionId, { type: "result", subtype: "success", is_error: false, result: "", modelUsage: spentBy(15) });
  expect((await client.readFinalMessage(bound)).message).toContain("All checked.");
  await expect(client.readDiff(bound)).rejects.toThrow("missing");
  expect(seen).toEqual([counted(10), counted(10)]);
});

test("a writer's diff comes back whole from harness output, and a tampered export is refused", async () => {
  const patch = `diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+${"new ".repeat(5_000)}\n`;
  const fake = provider({ exportDiff: patch });
  const client = createClaudeCloudStageClient(fake.dependencies);
  const bound = access(await client.submit(submitInput({ writable: true })));
  expect(fake.sent.at(-1)).toContain("git diff --cached --binary " + head);
  expect(await client.poll(bound)).toMatchObject({ state: "completed" });
  expect(await client.readDiff(bound)).toBe(patch);
  const events = fake.sessions.get(fake.sessionId)!.events;
  const row = events.find(event => String((event.payload as { tool_use_result?: { stdout?: string } }).tool_use_result?.stdout).includes("DELEGATUS-DIFF-BLOCK")) as { payload: { tool_use_result: { stdout: string } } };
  const original = row.payload.tool_use_result.stdout;
  row.payload.tool_use_result.stdout = original.split("\n").slice(1).join("\n");
  await expect(client.readDiff(bound)).rejects.toThrow("incomplete");
  row.payload.tool_use_result.stdout = original.replace(/.$/, "A");
  await expect(client.readDiff(bound)).rejects.toThrow("checksum");
});

/* The exporter runs in a session on Linux, so its GNU tools are what this drives. */
const linuxTest = process.platform === "linux" ? test : test.skip;
linuxTest.each([
  ["no change", 0, 0],
  ["one short block", 200, 1],
  ["exactly one block", 1_500, 1],
  ["one byte past a block", 1_501, 2],
  ["exactly ten blocks, one print call", 15_000, 10],
  ["eleven blocks, a second print call", 15_001, 11],
])("the generated export run for real returns %s whole through the receiver", async (_name, bytes, blocks) => {
  const cwd = fs.mkdtempSync(path.join(root, "export-repo-")), home = fs.mkdtempSync(path.join(root, "export-home-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, env: sessionShellEnvironment(home), encoding: "utf8" });
  const write = (text: string) => fs.writeFileSync(path.join(cwd, "file.txt"), text);
  git("init", "--initial-branch=main"); write("before\n"); git("add", "."); git("-c", "user.name=fixture", "-c", "user.email=noreply@example.invalid", "commit", "-m", "base");
  const headSha = git("rev-parse", "HEAD").trim();
  if (bytes) {
    /* The patch's frame has a fixed length, so the file's size sets the patch's exactly. */
    write("x"); git("add", ".");
    write("x".repeat(bytes - (Buffer.byteLength(git("diff", "--cached", "--binary", headSha)) - 1))); git("reset", "--quiet");
  }
  const fake = provider({ exportFrom: { cwd, home } });
  const client = createClaudeCloudStageClient(fake.dependencies);
  const bound = { ...access(await client.submit(submitInput({ writable: true, headSha }))), headSha };
  const stdouts = fake.sessions.get(fake.sessionId)!.events.map(event => (event.payload as { tool_use_result?: { stdout?: string } }).tool_use_result?.stdout).filter((text): text is string => typeof text === "string");
  const exported = stdouts.find(text => text.startsWith("DELEGATUS-DIFF "))!;
  expect(Number(exported.trim().split("\n").at(-1))).toBe(blocks);
  expect(stdouts.filter(text => text.includes("DELEGATUS-DIFF-BLOCK"))).toHaveLength(Math.ceil(blocks / 10));
  /* §1.14 O22: a session's output is cut at 30,000 characters. */
  expect(stdouts.every(text => text.length < 30_000)).toBe(true);
  const patch = await client.readDiff(bound);
  expect(Buffer.byteLength(patch)).toBe(bytes);
  expect(patch).toBe(git("diff", "--cached", "--binary", headSha));
}, 30_000);

test("a read-only stage is told nothing about exporting a diff", async () => {
  const fake = provider();
  await createClaudeCloudStageClient(fake.dependencies).submit(submitInput());
  expect(fake.sent.at(-1)).not.toContain("git diff --cached");
});

test("admission prepares a missing binding and repairs paused tasks and connectors", async () => {
  let n = 0;
  const demanded: string[] = [];
  for (const options of [{}, { task: { enabled: false, mcp_connections: [{ name: "connector" }], job_config: { ccr: { session_context: { sources: [{ git_repository: { url: "https://github.com/sample/project" } }] } } } } }]) {
    const project = `prepare-${++n}`, fake = provider(options);
    if (options.task) setClaudeCloudTasks(project, [{ accountId: account.accountId, taskId: "task-1" }]);
    const client = createClaudeCloudStageClient({ ...fake.dependencies, queueTaskPreparation: queuedProject => demanded.push(queuedProject) });
    await client.demandPreparation!({ project, repository: "sample/project", assertCurrent: () => {} });
    expect(await client.prepareEnvironment!({ project, account, repository: "sample/project", ref: "main", signal: controller.signal, assertCurrent: () => {} })).toMatchObject({ state: "ready" });
    expect(fake.calls.filter(c => c.method === "POST").length).toBeGreaterThan(0);
    expect(fake.runCalls()).toBe(0);
  }
  expect(demanded).toEqual(["prepare-1", "prepare-2"]);
});

test("admission reads the observed answer: the task sits inside `trigger`, in either of its forms", async () => {
  const project = "observed-task-shape";
  setClaudeCloudTasks(project, [{ accountId: account.accountId, taskId: "task-1" }]);
  const sources = [{ git_repository: { url: "https://github.com/sample/project" } }];
  const answering = (answer: unknown) => {
    const fake = provider();
    return createClaudeCloudStageClient({ ...fake.dependencies, queueTaskPreparation: () => {}, fetch: (async () => Response.json(answer)) as unknown as typeof fetch });
  };
  expect(await prepare(answering({ trigger: { enabled: true, mcp_connections: [], job_config: { ccr: { session_context: { sources } } } } }))).toMatchObject({ state: "ready", environmentId: "task-1" });
  expect(await prepare(answering({ trigger: { enabled: true, session_request: { session_context: { sources } } } }))).toMatchObject({ state: "ready" });
  /* Conditions at the top of the answer are not the task's. */
  expect(await prepare(answering({ enabled: true, job_config: { ccr: { session_context: { sources } } } }))).toMatchObject({ state: "unavailable", reason: expect.stringContaining("unrecognised shape") });
});

test("an account with no subscription login, an expired one or a third-party provider is refused before any call", async () => {
  const project = "fixture-project";
  setClaudeCloudTasks(project, [{ accountId: account.accountId, taskId: "task-1" }]);
  for (const [overrides, reason] of [
    [{ readLogin: async () => null }, "sign-in is missing"],
    [{ readLogin: async () => ({ accessToken: "t", organization: "o", expiresAt: 1 }) }, "sign-in expired"],
  ] as const) {
    const fake = provider();
    const answer = await prepare(createClaudeCloudStageClient({ ...fake.dependencies, ...overrides, queueTaskPreparation: () => {} }));
    expect(answer).toMatchObject({ state: "unavailable", reason: expect.stringContaining(reason) });
    expect(fake.calls).toEqual([]);
  }
  const fake = provider();
  const answer = await createClaudeCloudStageClient({ ...fake.dependencies, queueTaskPreparation: () => {} }).prepareEnvironment!({ project, account: { ...account, claudeProvider: { baseUrl: "https://gateway.example", model: "m", smallFastModel: null } },
    repository: "sample/project", ref: "main", signal: controller.signal, assertCurrent: () => undefined, model: "opus" });
  expect(answer).toMatchObject({ state: "unavailable", reason: expect.stringContaining("third-party provider") });
  expect(fake.calls).toEqual([]);
});

test("the real login files are read in memory; the login never reaches an error or an argument list", async () => {
  const home = fs.mkdtempSync(path.join(root, "login-"));
  const secret = ["fixture", "subscription", "login"].join("-");
  fs.writeFileSync(path.join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: secret, expiresAt: Date.now() + 3_600_000 } }));
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { organizationUuid: "org-from-file" } }));
  const fake = provider({ runAnswer: () => new Response(secret, { status: 404 }) });
  const { readLogin: _ignored, ...withoutLogin } = fake.dependencies;
  const client = createClaudeCloudStageClient(withoutLogin);
  const error = await client.submit(submitInput({ account: { ...account, home } })).catch(failure => failure);
  const run = fake.calls.find(call => call.path.endsWith("/run"))!;
  expect(run.login).toBe(`Bearer ${secret}`);
  expect(run.organization).toBe("org-from-file");
  expect(`${error.message} ${JSON.stringify(error)}`).not.toContain(secret);
});

test("the CLI gets the text on stdin in a real process, on the account's home, without an API key in its environment", async () => {
  const dir = fs.mkdtempSync(path.join(root, "cli-"));
  const log = path.join(dir, "invocation.json"), script = path.join(dir, "claude");
  const shadowed = ["KEY", "TOKEN"].map(kind => (kind === "KEY" ? ["ANTHROPIC", "API", kind] : ["ANTHROPIC", "AUTH", kind]).join("_"));
  fs.writeFileSync(script, [
    "#!/usr/bin/env bun",
    "const stdin = await Bun.stdin.text();",
    `const shadowed = ${JSON.stringify(shadowed)}.filter(name => process.env[name]);`,
    `await Bun.write(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), stdin, config: process.env.CLAUDE_CONFIG_DIR, shadowed }));`,
    `console.log(JSON.stringify({ ok: true, session_id: "session_x", url: "https://claude.ai/code/session_x" }));`,
  ].join("\n"), { mode: 0o755 });
  const previous = shadowed.map(name => process.env[name]);
  for (const name of shadowed) process.env[name] = "fixture-value";
  try {
    const text = "Input part 1/1, nonce n, token t, sha256 s\n\nThe private stage input.";
    expect(await claudeCliSender(script)({ account, sessionId: "session_x", text, signal: controller.signal })).toEqual({ state: "queued" });
    expect(JSON.parse(fs.readFileSync(log, "utf8"))).toEqual({ args: ["-p", "--cloud", "session_x", "--output-format", "json"], stdin: text, config: account.home, shadowed: [] });
  } finally {
    shadowed.forEach((name, index) => { if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index]; });
  }
});

test.each([
  ["a bad session id", `console.log(JSON.stringify({ ok: false, session_id: "s", error: "invalid session ID: must be a cse_… or session_… tagged ID" })); console.error("Error: failed to send"); process.exit(1);`, { state: "refused", detail: "invalid session ID: must be a cse_… or session_… tagged ID" }],
  ["a missing sign-in", `console.log(JSON.stringify({ ok: false, session_id: "s", error: "Cloud sessions need a claude.ai sign-in. Run \`claude auth login\`" })); process.exit(1);`, { state: "refused", detail: "Cloud sessions need a claude.ai sign-in. Run `claude auth login`" }],
  ["an argument error on stderr", `console.error('Error: --cloud "x" is not a cloud session ID or URL.'); process.exit(1);`, { state: "refused", detail: 'Error: --cloud "x" is not a cloud session ID or URL.' }],
  ["an unclassified ok:false, which may have landed", `console.log(JSON.stringify({ ok: false, session_id: "s", error: "upstream timed out" })); process.exit(1);`, { state: "unknown" }],
  ["an unclassified exit with no JSON", `console.error("something else"); process.exit(1);`, { state: "unknown" }],
  ["exit 0 with no JSON", `console.log("Sent to cloud session.");`, { state: "unknown" }],
])("the real CLI process classifies %s", async (_name, body, outcome) => {
  const dir = fs.mkdtempSync(path.join(root, "cli-"));
  const script = path.join(dir, "claude");
  fs.writeFileSync(script, `#!/usr/bin/env bun\n${body}\n`, { mode: 0o755 });
  expect(await claudeCliSender(script)({ account, sessionId: "session_x", text: "x", signal: controller.signal })).toEqual(outcome as never);
});

test("a hung CLI is ended by its abort as an unknown outcome, with its process group", async () => {
  const dir = fs.mkdtempSync(path.join(root, "cli-"));
  const script = path.join(dir, "claude");
  fs.writeFileSync(script, "#!/usr/bin/env bun\nsetInterval(() => undefined, 1000);\nawait Bun.stdin.text();\nawait new Promise(() => undefined);\n", { mode: 0o755 });
  const abort = new AbortController();
  const pending = claudeCliSender(script)({ account, sessionId: "session_x", text: "x", signal: abort.signal });
  abort.abort();
  expect(await pending).toEqual({ state: "unknown" });
});


const submissionJournal = (): ClaudeSubmission => ({ nonce: "a".repeat(32), startedAt: Date.UTC(2026, 10, 1), sent: [] });

test("a lost run reply is recovered by its persisted nonce and sends one assignment", async () => {
  const fake = provider({ runAnswer: () => {
    const call = fake.calls.find(call => call.path.endsWith("/run"))!;
    fake.open(fake.sessionId, String(call.body!.text));
    return new Response("{}", { status: 503 });
  } });
  const client = createClaudeCloudStageClient(fake.dependencies);
  let journal = submissionJournal();
  const input = () => submitInput({ claudeSubmission: journal, checkpointSubmission: async (next: ClaudeSubmission) => {
    expect(validClaudeSubmission(JSON.parse(JSON.stringify(next)))).toBe(true);
    journal = structuredClone(next);
  } });
  await expect(client.submit(input())).rejects.toThrow("outcome is unknown");
  const recovered = await client.recoverSubmission!(input());
  expect(recovered.state).toBe("found");
  if (recovered.state !== "found") throw new Error("missing receipt");
  expect(await client.poll(access(recovered.receipt))).toMatchObject({ state: "completed" });
  expect(fake.runCalls()).toBe(1);
  expect(fake.sent).toHaveLength(3);
  expect(journal.complete).toBe(true);
});

test.each(["before session receipt", "before final queued receipt"])("recovery after a stop %s never repeats a run or a delivered part", async stop => {
  const fake = provider();
  const client = createClaudeCloudStageClient(fake.dependencies);
  let journal = submissionJournal(), stopped = false;
  const checkpoint = async (next: ClaudeSubmission) => {
    expect(validClaudeSubmission(JSON.parse(JSON.stringify(next)))).toBe(true);
    if (!stopped && (stop === "before session receipt" ? !!next.sessionId : next.complete)) {
      stopped = true; throw new Error("fixture controller stopped before saving the receipt");
    }
    journal = structuredClone(next);
  };
  await expect(client.submit(submitInput({ claudeSubmission: journal, checkpointSubmission: checkpoint }))).rejects.toThrow("fixture controller stopped");
  const recovered = await createClaudeCloudStageClient(fake.dependencies).recoverSubmission!(submitInput({ claudeSubmission: journal, checkpointSubmission: checkpoint }));
  expect(recovered.state).toBe("found");
  expect(fake.runCalls()).toBe(1);
  expect(fake.sent).toHaveLength(3);
  expect(journal.complete).toBe(true);
});

test("an in-flight part without its event remains unknown and is never sent again", async () => {
  const fake = provider();
  let journal = submissionJournal();
  const checkpoint = async (next: ClaudeSubmission) => {
    journal = structuredClone(next);
    if (next.sending?.final) throw new Error("fixture stopped after durable send intent");
  };
  const client = createClaudeCloudStageClient(fake.dependencies);
  await expect(client.submit(submitInput({ claudeSubmission: journal, checkpointSubmission: checkpoint }))).rejects.toThrow("durable send intent");
  expect(fake.sent).toHaveLength(2);
  const recovered = await client.recoverSubmission!(submitInput({ claudeSubmission: journal, checkpointSubmission: checkpoint }));
  expect(recovered.state).toBe("unknown");
  expect(fake.sent).toHaveLength(2);
  expect(fake.runCalls()).toBe(1);
});

test.each(["empty", "foreign", "provisioning", "duplicate nonce", "too many", "pagination", "unreadable"])("bounded recovery leaves %s sessions unknown without any new run", async shape => {
  const fake = provider();
  const journal = submissionJournal();
  const own = `Delegatus stage run, nonce ${journal.nonce}`;
  if (["foreign", "provisioning", "duplicate nonce", "pagination", "unreadable"].includes(shape)) fake.open(fake.sessionId, shape === "provisioning" ? null : shape === "foreign" ? "unrelated run" : own);
  if (shape === "duplicate nonce") fake.open("cse_duplicate", own);
  if (shape === "too many") for (let i = 0; i < 6; i++) fake.open(`cse_foreign${i}`, "unrelated run");
  const dependencies = { ...fake.dependencies, fetch: (async (target, init) => {
    if (shape === "pagination" && String(target).includes("/sessions?")) return Response.json({ data: [], next_cursor: "another-page" });
    if (shape === "unreadable" && String(target).includes("/events?")) return new Response("{}", { status: 503 });
    return fake.dependencies.fetch!(target, init);
  }) as typeof fetch };
  const result = await createClaudeCloudStageClient(dependencies).recoverSubmission!(submitInput({ claudeSubmission: journal, checkpointSubmission: async () => {} }));
  expect(result.state).toBe("unknown");
  expect(fake.runCalls()).toBe(0);
  expect(fake.sent).toHaveLength(0);
  expect(fake.calls.filter(call => call.path.includes("/events?")).length).toBeLessThanOrEqual(5);
});

test("recovery with no saved identity stays unknown and performs no vendor request", async () => {
  const fake = provider();
  const result = await createClaudeCloudStageClient(fake.dependencies).recoverSubmission!(submitInput());
  expect(result.state).toBe("unknown");
  expect(fake.calls).toHaveLength(0);
  expect(fake.sent).toHaveLength(0);
});

test("a changed subscription principal cannot adopt a saved session receipt", async () => {
  const fake = provider();
  const journal = { ...submissionJournal(), sessionId: fake.sessionId, lastToken: "b".repeat(32), complete: true };
  const result = await createClaudeCloudStageClient(fake.dependencies).recoverSubmission!(submitInput({ claudeSubmission: journal, environmentPrincipal: "0".repeat(64) }));
  expect(result.state).toBe("unknown");
  expect(fake.calls).toHaveLength(0);
});

test.each(["the login is read", "its user is saved"])("authority revoked while %s prevents the remote write", async moment => {
  const fake = provider();
  let current = true;
  const client = createClaudeCloudStageClient({ ...fake.dependencies, readLogin: async account => {
    const login = await fake.dependencies.readLogin!(account);
    if (moment === "the login is read") current = false;
    return login;
  } });
  await expect(client.submit(submitInput({ claudeSubmission: submissionJournal(), checkpointSubmission: async () => { current = false; },
    assertCurrent: () => { if (!current) throw new Error("superseded"); } }))).rejects.toThrow();
  expect(fake.calls).toHaveLength(0);
  expect(fake.sent).toHaveLength(0);
});

test("a submitting user that cannot be saved proves no run and allows a retry", async () => {
  const fake = provider();
  const error = await createClaudeCloudStageClient(fake.dependencies).submit(submitInput({ claudeSubmission: submissionJournal(),
    checkpointSubmission: async () => { throw new Error("the store is busy"); } })).catch(failure => failure);
  expect(error).toBeInstanceOf(CloudSubmissionNotStartedError);
  expect(error.category).toBe("unavailable");
  expect(fake.calls).toHaveLength(0);
});

test("a changed prompt cannot replay an already delivered input digest", async () => {
  const fake = provider();
  const journal = { ...submissionJournal(), sessionId: fake.sessionId,
    sent: [createHash("sha256").update("/model sonnet").digest("hex")] };
  const result = await createClaudeCloudStageClient(fake.dependencies).recoverSubmission!(submitInput({ claudeSubmission: journal }));
  expect(result.state === "unknown" && result.reason).toContain("Claude Cloud recovered input differs from its saved digest");
  expect(fake.runCalls()).toBe(0);
  expect(fake.sent).toHaveLength(0);
});

/* Digests of what the installed build (a9b672476) submits for `submitInput`,
 * taken from its own client: /model, /effort, then the assignment parts. Its
 * journals carry no `format`, and recovery has to rebuild these bytes. */
const COMMANDS = ["e2c324715d6689e8738dc998821db097a076106c13f4e8ce78c3d346c530fd0e", "13f861383899177f6973382852e1a02c8658d38e4366425f172f212e75d8b404"];
const INSTALLED = {
  "one-part": { input: {}, sent: [...COMMANDS, "f41f9a0c93cc852f6d78c7d6aa4b8ae66964fb2a6e68decee7182b22f13fba1d"] },
  "two-part": { input: { prompt: "x".repeat(118_000), writable: true }, sent: [...COMMANDS,
    "0897f0930b0352e227c2f34db26c47e2a902de5b5fd0cb75933a23312e022176", "c5c4b47feaba4d2dd4c7ff5c25932e048ebd90905af583873ece8230844c309d"] },
};
const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");
const partToken = (part: number) => digestOf(`${"a".repeat(32)}:part:${part}`).slice(0, 32);

async function recoverJournal(fake: ReturnType<typeof fakeClaudeCloud>, saved: ClaudeSubmission, overrides: Record<string, unknown>) {
  let journal = structuredClone(saved);
  const result = await createClaudeCloudStageClient(fake.dependencies).recoverSubmission!(submitInput({ ...overrides, claudeSubmission: journal,
    checkpointSubmission: async (next: ClaudeSubmission) => {
      expect(validClaudeSubmission(JSON.parse(JSON.stringify(next)))).toBe(true);
      journal = structuredClone(next);
    } }));
  return { result, journal };
}

test.each([["one-part", 0], ["one-part", 1], ["one-part", 2], ["two-part", 0], ["two-part", 1], ["two-part", 2], ["two-part", 3]] as const)(
  "a %s journal of the installed build, saved after %i messages, is finished with exactly the rest", async (size, delivered) => {
    const fake = provider(), { input, sent } = INSTALLED[size];
    fake.open(fake.sessionId, `Delegatus stage run, nonce ${"a".repeat(32)}`);
    const { result, journal } = await recoverJournal(fake, { ...submissionJournal(), sessionId: fake.sessionId, sent: sent.slice(0, delivered) }, input);
    if (result.state !== "found") throw new Error(result.reason);
    expect(fake.sent.map(digestOf)).toEqual(sent.slice(delivered));
    expect(journal).toMatchObject({ sent, complete: true });
    expect(journal.format).toBeUndefined();
    expect(fake.runCalls()).toBe(0);
    expect(await createClaudeCloudStageClient(fake.dependencies).poll(access(result.receipt))).toMatchObject({ state: "completed" });
  });

test.each([[2, 0], [3, 1]] as const)("an installed build's journal with message %i in flight is read back, and that message is not sent again", async (index, part) => {
  const { input, sent } = INSTALLED["two-part"];
  /* The session holds the delivered text; a journal without `format` rebuilds it. */
  const earlier = provider();
  await createClaudeCloudStageClient(earlier.dependencies).submit(submitInput({ ...input, claudeSubmission: submissionJournal(), checkpointSubmission: async () => {} }));
  expect(earlier.sent.map(digestOf)).toEqual(sent);
  const fake = provider();
  fake.open(fake.sessionId, `Delegatus stage run, nonce ${"a".repeat(32)}`);
  fake.deliver(earlier.sent[index]!, fake.sessionId);
  const { result, journal } = await recoverJournal(fake, { ...submissionJournal(), sessionId: fake.sessionId, sent: sent.slice(0, index),
    sending: { digest: sent[index]!, token: partToken(part), final: index === 3 } }, input);
  expect(result.state).toBe("found");
  expect(fake.sent.map(digestOf)).toEqual(sent.slice(index + 1));
  expect(journal).toMatchObject({ sent, complete: true, lastToken: partToken(1) });
});

test.each(["saved", "in flight"])("a new journal interrupted with part one %s recovers with the text it began with", async stop => {
  const fake = provider(), { input, sent: installed } = INSTALLED["two-part"];
  let journal: ClaudeSubmission = { ...submissionJournal(), format: 2 };
  let stopped = false;
  const checkpoint = async (next: ClaudeSubmission) => {
    expect(validClaudeSubmission(JSON.parse(JSON.stringify(next)))).toBe(true);
    /* Part one in flight: it was delivered and the save that would say so is lost. */
    if (!stopped && stop === "in flight" && next.sent.length === 3) { stopped = true; throw new Error("fixture controller stopped"); }
    journal = structuredClone(next);
    if (!stopped && stop === "saved" && next.sent.length === 3) { stopped = true; throw new Error("fixture controller stopped"); }
  };
  await expect(createClaudeCloudStageClient(fake.dependencies).submit(submitInput({ ...input, claudeSubmission: journal, checkpointSubmission: checkpoint }))).rejects.toThrow("fixture controller stopped");
  expect(fake.sent).toHaveLength(3);
  const recovered = await createClaudeCloudStageClient(fake.dependencies).recoverSubmission!(submitInput({ ...input, claudeSubmission: journal, checkpointSubmission: checkpoint }));
  expect(recovered.state).toBe("found");
  expect(fake.sent).toHaveLength(4);
  expect(journal).toMatchObject({ format: 2, sent: fake.sent.map(digestOf), complete: true });
  /* The new text, so the cases above are not passing on a build that never changed it. */
  expect(journal.sent[2]).not.toBe(installed[2]);
});

test("an installed journal whose assignment changed stays unknown and names the mismatch", async () => {
  const fake = provider(), { input, sent } = INSTALLED["two-part"];
  const { result } = await recoverJournal(fake, { ...submissionJournal(), sessionId: fake.sessionId, sent: sent.slice(0, 3) }, { ...input, prompt: "y".repeat(118_000) });
  expect(result.state === "unknown" && result.reason).toContain("Claude Cloud recovered input differs from its saved digest");
  expect(fake.sent).toHaveLength(0);
});

test.each([
  ["before its run was known", {}],
  ["with parts still to send", { sessionId: "cse_fixture0001", sent: COMMANDS }],
  ["with a part in flight", { sessionId: "cse_fixture0001", sent: COMMANDS, sending: { digest: "c".repeat(64), token: partToken(0), final: true } }],
  ["after its last part", { sessionId: "cse_fixture0001", sent: INSTALLED["one-part"].sent, lastToken: partToken(0), complete: true }],
])("a journal in a later format, saved %s, stays unknown with its reason and reaches no session", async (_name, saved) => {
  for (const format of [1, 3]) {
    const fake = provider(), before: ClaudeSubmission = { ...submissionJournal(), ...saved, format };
    fake.open(fake.sessionId, `Delegatus stage run, nonce ${before.nonce}`);
    const { result, journal } = await recoverJournal(fake, before, {});
    expect(result.state === "unknown" && result.reason).toContain("saved in a format this version does not know");
    await expect(createClaudeCloudStageClient(fake.dependencies).submit(submitInput({ claudeSubmission: before }))).rejects.toThrow("format this version does not know");
    expect(journal).toEqual(before);
    expect(fake.calls).toHaveLength(0);
    expect(fake.sent).toHaveLength(0);
  }
});

/* ── The conversation window's read ── */

const principalOf = (organization = "org-fixture") => createHash("sha256").update(JSON.stringify([account.home, organization])).digest("hex");
const loginOf = (user = "user-fixture", organization = "org-fixture") => createHash("sha256").update(JSON.stringify([account.home, organization, user])).digest("hex");
const openSession = (fake: ReturnType<typeof provider>, count: number) => { fake.open(fake.sessionId, "saved prompt"); for (let index = 1; index <= count; index++) fake.assistant(fake.sessionId, [{ type: "text", text: `step ${index}` }]); };
const reading = (fake: ReturnType<typeof provider>, overrides: Record<string, unknown> = {}) => ({ ...access({ taskId: fake.sessionId, thread: { threadId: fake.sessionId, turnId: "token" } }), environmentPrincipal: principalOf(),
  claudeSubmission: { nonce: "c0ffee".padEnd(32, "0123456789"), login: loginOf() }, before: null, limit: 5, ...overrides });

test("a transcript read is one page, newest first, and its continuation reaches the session's start", async () => {
  const fake = provider(), client = createClaudeCloudStageClient(fake.dependencies);
  openSession(fake, 9);
  const seen: string[] = [];
  let before: string | null = null, pages = 0;
  do {
    const page = await client.readTranscript!(reading(fake, { before }));
    seen.push(...page.entries.map(entry => entry.id)); before = page.before; pages++;
  } while (before);
  expect(seen).toEqual(["12", "11", "10", "9", "8", "7", "6", "5", "4", "3", "2", "1"]);
  expect(pages).toBe(3);
  expect(fake.calls).toHaveLength(3);
  expect(fake.calls.every(call => call.method === "GET" && call.path.startsWith(`/v1/code/sessions/${fake.sessionId}/events?limit=5&sort_order=desc`))).toBe(true);
});

test("a transcript read under another organization's login is refused before the session is asked", async () => {
  const fake = provider(), client = createClaudeCloudStageClient(fake.dependencies);
  openSession(fake, 1);
  await expect(client.readTranscript!(reading(fake, { environmentPrincipal: principalOf("org-other") }))).rejects.toBeInstanceOf(HostedLoginChanged);
  expect(fake.calls).toHaveLength(0);
});

test.each([[{ "retry-after": "12" }, 12_000], [{}, null]] as const)("a transcript 429 names its wait: %o", async (headers, wait) => {
  const fake = provider(), client = createClaudeCloudStageClient({ ...fake.dependencies, fetch: (async () => new Response("{}", { status: 429, headers })) as unknown as typeof fetch });
  const error = await client.readTranscript!(reading(fake)).catch(error => error);
  expect(error).toBeInstanceOf(HostedRateLimit);
  expect(error.retryAfterMs).toBe(wait);
  // The engine's own polling reads the same answer exactly as before.
  const polled = await client.poll(reading(fake)).catch(error => error);
  expect({ message: polled.message, category: polled.category }).toEqual({ message: "Claude Cloud read answered 429", category: "unavailable" });
});

test("a transcript reply past its byte limit is refused by its declared length and by what arrives", async () => {
  for (const declared of [true, false]) {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({ pull(stream) { pulled++; stream.enqueue(new Uint8Array(1024 * 1024)); } });
    const fake = provider(), client = createClaudeCloudStageClient({ ...fake.dependencies,
      fetch: (async () => new Response(body, { headers: declared ? { "content-length": String(17 * 1024 * 1024) } : {} })) as unknown as typeof fetch });
    await expect(client.readTranscript!(reading(fake))).rejects.toBeInstanceOf(HostedReplyTooLarge);
    expect(pulled).toBeLessThan(declared ? 3 : 20);
  }
});

test("a transcript page removes the login's token, organization and account ids from any text", async () => {
  const fake = provider(), accessToken = ["login", "value", "fixture"].join("-");
  const client = createClaudeCloudStageClient({ ...fake.dependencies, readLogin: async () => ({ accessToken, organization: "org-fixture", expiresAt: 0, accountUuid: "account-uuid-fixture" }),
    fetch: (async () => Response.json({ data: [{ sequence_num: "1", created_at: "2026-11-01T00:00:00Z", sent_by_account_id: "sender-fixture", payload: { type: "assistant" } }], next_cursor: null })) as unknown as typeof fetch });
  const page = await client.readTranscript!(reading(fake, { claudeSubmission: { nonce: "c0ffee".padEnd(32, "0123456789"), login: loginOf("account-uuid-fixture") } }));
  expect(page.entries).toEqual([{ id: "1", at: "2026-11-01T00:00:00Z", payload: { type: "assistant" } }]);
  expect(page.scrub(`${accessToken} org-fixture account-uuid-fixture sender-fixture kept`)).toBe("[redacted] [redacted] [redacted] [redacted] kept");
});

const signedInAs = (accountUuid: string | undefined, login = `login-of-${accountUuid}`) => ({ ["accessToken" as const]: login, organization: "org-fixture", expiresAt: 0, ...(accountUuid ? { accountUuid } : {}) });
/** A journaled submission by one user, and what the window later reads it by. */
async function submittedBy(user: string | undefined, prompt = "Review the change.", shape: Pick<ClaudeSubmission, "format"> = {}) {
  const fake = provider();
  let saved: ClaudeSubmission = { ...submissionJournal(), ...shape, nonce: "c0ffee".padEnd(32, "0123456789") }, login = signedInAs(user), lookups = 0;
  const client = createClaudeCloudStageClient({ ...fake.dependencies, readLogin: async () => { lookups++; return login; } });
  const receipt = await client.submit(submitInput({ prompt, claudeSubmission: saved, checkpointSubmission: async (next: ClaudeSubmission) => { saved = next; } }));
  const at = fake.calls.length;
  return { fake, client, saved: () => saved, reads: () => fake.calls.length - at, lookups: () => lookups, signIn: (next: ReturnType<typeof signedInAs>) => { login = next; lookups = 0; },
    page: (overrides: Record<string, unknown> = {}) => reading(fake, { taskId: receipt.taskId, thread: receipt.thread, claudeSubmission: { nonce: saved.nonce, ...(saved.login ? { login: saved.login } : {}) }, limit: 100, ...overrides }) };
}

test("same organization different account refuses before events GET", async () => {
  const s = await submittedBy("user-a");
  expect(validClaudeSubmission(s.saved())).toBe(true);
  expect(JSON.stringify(s.saved())).not.toContain("user-a");
  expect((await s.client.readTranscript!(s.page())).entries.length).toBeGreaterThan(0);
  expect(s.reads()).toBe(1);
  for (const other of [signedInAs("user-b"), signedInAs(undefined)]) {
    s.signIn(other);
    await expect(s.client.readTranscript!(s.page())).rejects.toBeInstanceOf(HostedLoginChanged);
  }
  expect(s.reads()).toBe(1);
  // The same user with a renewed token is still the same user.
  s.signIn(signedInAs("user-a", "renewed-login-value"));
  expect((await s.client.readTranscript!(s.page())).scrub("renewed-login-value user-a")).toBe("[redacted] [redacted]");
  expect(s.reads()).toBe(2);
});

test("a sign-in that changes around the check never sends a token that was not checked", async () => {
  const s = await submittedBy("user-a");
  const sent: string[] = [];
  let lookups = 0;
  // The first lookup finds the submitting user, any later one somebody else.
  const client = createClaudeCloudStageClient({ ...s.fake.dependencies, readLogin: async () => signedInAs(lookups++ ? "user-b" : "user-a"),
    fetch: (async (target: string, init: RequestInit) => { sent.push(String((init.headers as Record<string, string>).Authorization)); return s.fake.dependencies.fetch!(target, init); }) as unknown as typeof fetch });
  const page = await client.readTranscript!(s.page());
  expect({ lookups, sent }).toEqual({ lookups: 1, sent: ["Bearer login-of-user-a"] });
  expect(page.scrub("login-of-user-a")).toBe("[redacted]");
  await expect(client.readTranscript!(s.page())).rejects.toBeInstanceOf(HostedLoginChanged);
  expect(sent).toHaveLength(1);
});

test("same-organization switch between submit and run cannot misbind the journal", async () => {
  const fake = provider(), saves: ClaudeSubmission[] = [];
  let user = "user-a";
  const client = createClaudeCloudStageClient({ ...fake.dependencies, readLogin: async () => signedInAs(user) });
  // The other user of the organization signs in once the submission is on record and before its run is asked for.
  const submitted = await client.submit(submitInput({ claudeSubmission: submissionJournal(), checkpointSubmission: async (next: ClaudeSubmission) => {
    expect(validClaudeSubmission(JSON.parse(JSON.stringify(next)))).toBe(true);
    if (!saves.length) expect(fake.runCalls()).toBe(0);
    saves.push(structuredClone(next)); user = "user-b";
  } }));
  const run = fake.calls.find(call => call.path.endsWith("/run"))!;
  expect([run.login, run.organization]).toEqual(["Bearer login-of-user-a", "org-fixture"]);
  expect(saves[0]).toMatchObject({ login: loginOf("user-a") });
  expect(saves[0]!.sessionId).toBeUndefined();
  expect(new Set(saves.map(save => save.login))).toEqual(new Set([loginOf("user-a")]));
  const journal = saves.at(-1)!, asked = fake.calls.length;
  const page = () => client.readTranscript!(reading(fake, { taskId: submitted.taskId, thread: submitted.thread, claudeSubmission: { nonce: journal.nonce, login: journal.login } }));
  await expect(page()).rejects.toBeInstanceOf(HostedLoginChanged);
  expect(fake.calls).toHaveLength(asked);
  // Whoever is let in to read is the one the run was sent as.
  user = "user-a";
  expect((await page()).entries.length).toBeGreaterThan(0);
  expect(fake.calls.at(-1)!.login).toBe(run.login);
});

test("recovery after run before receipt retains the original user", async () => {
  const fake = provider();
  let journal = submissionJournal(), stopped = false, user = "user-a";
  const client = () => createClaudeCloudStageClient({ ...fake.dependencies, readLogin: async () => signedInAs(user) });
  const input = () => submitInput({ claudeSubmission: journal, checkpointSubmission: async (next: ClaudeSubmission) => {
    // Everything the stopped controller had written is what the next one starts from.
    if (!stopped && next.sessionId) { stopped = true; throw new Error("fixture controller stopped"); }
    journal = JSON.parse(JSON.stringify(next)) as ClaudeSubmission;
  } });
  await expect(client().submit(input())).rejects.toThrow("fixture controller stopped");
  expect(journal).toMatchObject({ login: loginOf("user-a"), sent: [] });
  expect(journal.sessionId).toBeUndefined();
  user = "user-b";
  const asked = fake.calls.length;
  expect((await client().recoverSubmission!(input())).state).toBe("unknown");
  expect([fake.calls.length - asked, fake.sent.length, journal.login]).toEqual([0, 0, loginOf("user-a")]);
  user = "user-a";
  const recovered = await client().recoverSubmission!(input());
  if (recovered.state !== "found") throw new Error("missing receipt");
  expect([journal.login, journal.complete, fake.runCalls()]).toEqual([loginOf("user-a"), true, 1]);
  const page = () => client().readTranscript!(reading(fake, { taskId: recovered.receipt.taskId, thread: recovered.receipt.thread, claudeSubmission: { nonce: journal.nonce, login: journal.login } }));
  user = "user-b";
  const known = fake.calls.length;
  await expect(page()).rejects.toBeInstanceOf(HostedLoginChanged);
  expect(fake.calls).toHaveLength(known);
  expect(fake.calls.some(call => call.login === "Bearer login-of-user-b")).toBe(false);
  user = "user-a";
  expect((await page()).entries.length).toBeGreaterThan(0);
});

const person = (digit: string) => [digit.repeat(8), digit.repeat(4), `4${digit.repeat(3)}`, `8${digit.repeat(3)}`, digit.repeat(12)].join("-");
const A = person("1"), B = person("2");
/** What the provider names as the sender of this attempt's parts, and of nothing else. */
const sentBy = (s: Awaited<ReturnType<typeof submittedBy>>, sender: string | undefined) => { for (const event of s.fake.sessions.get(s.fake.sessionId)!.events) {
  const content = (event.payload as { message?: { content?: unknown } }).message?.content;
  if (typeof content === "string" && content.startsWith("Input part")) event.sent_by_account_id = sender;
} };

test("an unbound Claude attempt refuses a replacement login after one proof request, and none without a user or a nonce", async () => {
  // A login that names no user submits as before; its conversation is opened by proof only.
  const s = await submittedBy(undefined);
  expect(s.saved().login).toBeUndefined();
  expect(s.saved().complete).toBe(true);
  for (const [reader, submission, reads] of [[signedInAs("user-b"), { nonce: s.saved().nonce }, 1], [signedInAs(undefined), { nonce: s.saved().nonce }, 1], [signedInAs("user-b"), undefined, 1]] as const) {
    s.signIn(reader);
    await expect(s.client.readTranscript!(s.page({ claudeSubmission: submission }))).rejects.toBeInstanceOf(HostedSubmitterUnknown);
    expect(s.reads()).toBe(reads);
  }
  expect(s.fake.calls.at(-1)!.path).toContain("sort_order=asc");
});

test("the plan of one person proves an attempt of their own organization without a request, and no other plan does", async () => {
  const s = await submittedBy(undefined);
  for (const plan of ["pro", "max", "ultra"]) {
    s.signIn({ ...signedInAs(A), plan } as never);
    expect((await s.client.readTranscript!(s.page())).who).toBe(loginOf(A));
  }
  expect(s.reads()).toBe(3);
  for (const [login, over] of [[{ ...signedInAs(A), plan: "team" }, {}], [{ ...signedInAs(A), plan: "enterprise" }, {}], [{ ...signedInAs(A), plan: "Max" }, {}], [signedInAs(A), {}],
    [{ ...signedInAs(A), plan: "max" }, { environmentPrincipal: undefined }], [{ ...signedInAs(undefined), plan: "max" }, {}]] as const) {
    s.signIn(login as never);
    await expect(s.client.readTranscript!(s.page(over))).rejects.toBeInstanceOf(HostedSubmitterUnknown);
  }
  // Another organization is another login, whatever its plan.
  s.signIn({ ...signedInAs(A), plan: "max" } as never);
  await expect(s.client.readTranscript!(s.page({ environmentPrincipal: principalOf("org-other") }))).rejects.toBeInstanceOf(HostedLoginChanged);
  // The provider naming somebody else overrides the plan, and says whose attempt it is.
  sentBy(s, B);
  const error = await s.client.readTranscript!(s.page()).catch(error => error);
  expect(error).toBeInstanceOf(HostedLoginChanged);
  expect(error.sender).toBe(loginOf(B));
});

test("the provider naming the present user as the sender of every part proves the attempt; any other answer does not", async () => {
  const s = await submittedBy(undefined, "Keep the old column order. ".repeat(10_000));
  s.signIn(signedInAs(A));
  sentBy(s, A);
  expect((await s.client.readTranscript!(s.page())).who).toBe(loginOf(A));
  expect(s.reads()).toBe(2);
  // Read once under this sign-in, it needs no second proof; under another one it stays closed.
  await s.client.readTranscript!(s.page({ provenBy: loginOf(A) }));
  expect(s.reads()).toBe(3);
  await expect(s.client.readTranscript!(s.page({ provenBy: loginOf(B) }))).rejects.toBeInstanceOf(HostedLoginChanged);
  expect(s.reads()).toBe(3);
  const parts = s.fake.sessions.get(s.fake.sessionId)!.events.filter(event => event.sent_by_account_id === A);
  expect(parts).toHaveLength(3);
  for (const [first, last, refusal] of [[undefined, A, HostedSubmitterUnknown], [A, undefined, HostedSubmitterUnknown], [A, "acct-7", HostedSubmitterUnknown], [B, A, HostedLoginChanged], [A, B, HostedLoginChanged]] as const) {
    parts[0]!.sent_by_account_id = first; parts[2]!.sent_by_account_id = last;
    await expect(s.client.readTranscript!(s.page())).rejects.toBeInstanceOf(refusal);
  }
});

test("a signed-out account and a session that is gone are told apart from a provider that did not answer", async () => {
  const fake = provider(), read = (over: Record<string, unknown>) => createClaudeCloudStageClient({ ...fake.dependencies, ...over }).readTranscript!(reading(fake)).catch(error => error);
  expect(await read({ readLogin: async () => null })).toBeInstanceOf(HostedSignedOut);
  expect(await read({ readLogin: async () => ({ ...signedInAs("user-fixture"), expiresAt: 1 }) })).toBeInstanceOf(HostedSignedOut);
  for (const status of [404, 410, 500, 400]) {
    const error = await read({ fetch: (async () => new Response("{}", { status })) as unknown as typeof fetch });
    expect([status, error instanceof HostedSessionGone, error.message]).toEqual([status, status === 404 || status === 410, `Claude Cloud read answered ${status}`]);
  }
  // The engine's own read of the same answer keeps its type.
  const polled = await createClaudeCloudStageClient({ ...fake.dependencies, fetch: (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch }).poll(reading(fake)).catch(error => error);
  expect([polled instanceof HostedSessionGone, polled.category]).toEqual([false, "invalid"]);
});

test("who is signed in is read from this machine's files, token or not", async () => {
  const home = path.join(root, "identity"), client = createClaudeCloudStageClient(), signedIn = (over: Partial<AccountContext> = {}) => client.signedIn!({ account: { ...account, home, ...over }, signal: controller.signal });
  const write = (name: string, value: unknown) => fs.writeFileSync(path.join(home, name), typeof value === "string" ? value : JSON.stringify(value));
  fs.mkdirSync(home, { recursive: true });
  expect(await signedIn()).toEqual({ state: "nobody" });
  write(".claude.json", {});
  expect(await signedIn()).toEqual({ state: "nobody" });
  write(".credentials.json", { claudeAiOauth: { ["accessToken" as const]: "fixture" } });
  expect(await signedIn()).toEqual({ state: "somebody", who: null });
  fs.rmSync(path.join(home, ".credentials.json"));
  write(".claude.json", { oauthAccount: { organizationUuid: "org-fixture", accountUuid: "user-a" } });
  expect(await signedIn()).toEqual({ state: "somebody", who: createHash("sha256").update(JSON.stringify([home, "org-fixture", "user-a"])).digest("hex") });
  write(".claude.json", { oauthAccount: { organizationUuid: "org-fixture" } });
  expect(await signedIn()).toEqual({ state: "somebody", who: null });
  expect(await signedIn({ claudeProvider: { kind: "fixture" } as never })).toEqual({ state: "somebody", who: null });
  write(".claude.json", "{ half");
  expect(await signedIn()).toEqual({ state: "unknown" });
});

test.each([
  ["with `format` and `login`", { format: CLAUDE_SUBMISSION_FORMAT }, "user-a"],
  ["with `login` and no `format`", {}, "user-a"],
  ["with `format` and no `login`", { format: CLAUDE_SUBMISSION_FORMAT }, undefined],
  ["with neither `format` nor `login`", {}, undefined],
] as const)("the window reads a stored journal %s through its own reader", async (_name, shape, user) => {
  const s = await submittedBy(user, "Review the change.", shape);
  // What the store holds: the client's last save, through the validator that reads it back.
  const stored = JSON.parse(JSON.stringify(s.saved())) as ClaudeSubmission;
  expect(validClaudeSubmission(stored)).toBe(true);
  expect([stored.format, stored.login]).toEqual(["format" in shape ? CLAUDE_SUBMISSION_FORMAT : undefined, user && loginOf(user)]);
  const { taskId, thread } = s.page();
  const lane = { id: "lane-1", project: "repo-fixture", closedAt: null, stages: [{ id: "build", kind: "run", runtime: "claude-cloud", effectiveRole: { model: "opus" } }],
    runs: [{ stageId: "build", attempts: [{ n: 1, state: "passed", effectiveRole: { model: "opus" }, definition: { runtime: "claude-cloud" }, cloud: { phase: "completed", environmentId: "task-1",
      branch: "pipeline/x", headSha: head, taskId, thread, accountId: account.accountId, environmentPrincipal: principalOf(), claudeSubmission: stored } }] }] };
  const reader = createCloudTranscriptReader({ pipeline: () => lane as never, account: () => account, client: () => s.client });
  const read = () => reader({ pipelineId: "lane-1", stageId: "build", attempt: 1, before: null, limit: 100, signal: controller.signal });
  const refused = () => read().then(() => "answered", error => error.code as string);
  if (!user) {
    expect(await refused()).toBe("submitter_unknown");
    expect(s.reads()).toBe(0);
    return;
  }
  expect((await read()).steps.length).toBeGreaterThan(0);
  s.signIn(signedInAs("user-b"));
  expect(await refused()).toBe("login_changed");
  expect(s.reads()).toBe(1);
});

test("multipart input and final receipt hide part tokens", async () => {
  const s = await submittedBy("user-a", "Keep the old column order. ".repeat(10_000));
  const tokens = s.fake.sent.flatMap(text => /^Input part \d+\/\d+, nonce ([a-f0-9]{32}), token ([a-f0-9]{32}),/.exec(text)?.slice(1) ?? []);
  expect(new Set(tokens).size).toBe(4);
  const lastToken = tokens.at(-1)!;
  // The agent may repeat a token anywhere, not only where the framing put it.
  s.fake.assistant(s.fake.sessionId, [{ type: "text", text: `The last part carried ${lastToken}, the first ${tokens[1]}.` }]);
  // Another attempt's nonce knows none of these tokens; the framing's own places, and the last token, still are.
  for (const known of [true, false]) {
    let before: string | null = null, reply = "", pages = 0;
    do {
      const page: CloudTranscriptPage = await s.client.readTranscript!(s.page({ before, limit: 4, claudeSubmission: { nonce: known ? s.saved().nonce : "d".repeat(32), login: s.saved().login } }));
      reply += JSON.stringify(await transcriptSteps("claude-cloud", page)); before = page.before; pages++;
    } while (before);
    expect(pages).toBeGreaterThan(2);
    for (const token of known ? tokens : [lastToken]) expect(reply).not.toContain(token);
    expect(reply).not.toMatch(/Receipt (?:[a-f0-9]{32}|\[redacted\])/);
    expect(reply).toContain("Input part 3/3");
    expect(reply).toContain("Keep the old column order.");
    expect(reply).toContain("All checked.");
    expect(reply).toContain('\\\\\\"status\\\\\\":\\\\\\"pass\\\\\\"');
  }
  // What the engine reads is untouched.
  expect((await s.client.readFinalMessage(s.page() as never)).message).toStartWith("All checked.");
});

test("an oversized unauthorized transcript body is cancelled, and a short one still gives its reason", async () => {
  let pulled = 0, cancelled = false;
  const body = new ReadableStream<Uint8Array>({ pull(stream) { pulled++; stream.enqueue(new Uint8Array(1024 * 1024)); }, cancel() { cancelled = true; } });
  const answering = (response: () => Response) => { const fake = provider(); return createClaudeCloudStageClient({ ...fake.dependencies, fetch: (async () => response()) as unknown as typeof fetch }).readTranscript!(reading(fake, { limit: 1 })).catch(error => error); };
  const error = await answering(() => new Response(body, { status: 401 }));
  expect({ message: error.message, category: error.category }).toEqual({ message: "Claude Cloud login was refused", category: "account-limit" });
  expect(cancelled).toBe(true);
  expect(pulled).toBeLessThan(4);
  const reason = await answering(() => Response.json({ error: { reason: "github_token_missing" } }, { status: 401 }));
  expect(reason).toMatchObject({ category: "cloud-limit" });
  for (const status of [429, 500, 403]) {
    let dropped = false;
    const refused = await answering(() => new Response(new ReadableStream({ cancel() { dropped = true; } }), { status }));
    expect([refused.message, dropped]).toEqual([`Claude Cloud read answered ${status}`, true]);
  }
});

/* #5648: a turn can end while the session's background commands still run; a
 * task notification then wakes a later turn that carries the answer. */

/** A session that holds its last part, with the harness records a live one writes around background work. */
async function backgroundSession(before: (fake: ReturnType<typeof fakeClaudeCloud>, id: string) => void = () => {}) {
  const fake = provider({ onSend: (text, id) => {
    if (!text.startsWith("Input part")) return null;
    before(fake, id);
    fake.push(id, { type: "user", uuid: "last-part", message: { role: "user", content: text } });
    return { state: "queued" };
  } });
  const client = createClaudeCloudStageClient(fake.dependencies);
  const submitted = await client.submit(submitInput({ writable: true }));
  const id = fake.sessionId, token = submitted.thread!.turnId, nonce = /nonce ([a-f0-9]{32}),/.exec(fake.sent.at(-1)!)![1]!;
  const system = (payload: Record<string, unknown>) => fake.push(id, { type: "system", ...payload });
  const task = (taskId: string) => ({ task_id: taskId, task_type: "local_bash", description: "the checks" });
  let calls = 0;
  return {
    fake, client, bound: access(submitted), token, id, system,
    started: (taskId: string, extra: Record<string, unknown> = {}) => system({ subtype: "task_started", ...task(taskId), is_backgrounded: true, ...extra }),
    listed: (...taskIds: string[]) => system({ subtype: "background_tasks_changed", tasks: taskIds.map(task) }),
    ended: (taskId: string) => system({ subtype: "task_notification", task_id: taskId, status: "completed", summary: "the checks ended" }),
    woken: (uuid: string) => fake.push(id, { type: "user", uuid, origin: { kind: "task-notification" }, message: { role: "user", content: "<task-notification>the checks ended</task-notification>" } }),
    say: (text: string, model?: string) => fake.assistant(id, [{ type: "text", text }], model),
    answer: (summary: string, model?: string) => fake.assistant(id, [{ type: "text", text: answer(token, "pass", summary) }], model),
    end: (...read: string[]) => fake.endTurn(id, ...read),
    result: (extra: Record<string, unknown>) => fake.push(id, { type: "result", subtype: "success", is_error: false, result: "", ...extra }),
    exportPatch: (patch: string) => {
      const bytes = Buffer.from(patch), call = ++calls;
      fake.bash(id, `export-${call}`, "git add -A", `DELEGATUS-DIFF ${nonce} ${bytes.length} ${createHash("sha256").update(bytes).digest("hex")}\n1`);
      fake.bash(id, `blocks-${call}`, "awk", `DELEGATUS-DIFF-BLOCK ${nonce} 1 ${bytes.toString("base64")}`);
    },
  };
}
/** The first turn of #5648: two commands go to the background and the turn ends without the receipt. */
function endsWithWorkRunning(s: Awaited<ReturnType<typeof backgroundSession>>) {
  s.started("task-a"); s.listed("task-a");
  s.say("The checks run in the background. I will report when they end.");
  s.end("last-part");
}
const pending = { state: "pending", model: null } as const;

test("a turn that ends while background tasks run is pending, and the turn a task notification wakes is the bound one", async () => {
  const s = await backgroundSession();
  s.exportPatch(patchOf("unfinished"));
  endsWithWorkRunning(s);
  expect(await s.client.poll(s.bound)).toEqual(pending);
  await expect(s.client.readFinalMessage(s.bound)).rejects.toThrow("not bound");
  await expect(s.client.readDiff(s.bound)).rejects.toThrow("not bound");

  s.ended("task-a"); s.listed();
  /* The task has ended and nothing has answered yet: the session has still to wake. */
  expect(await s.client.poll(s.bound)).toEqual(pending);
  s.woken("note-1");
  s.exportPatch(patchOf("finished"));
  s.answer("The checks passed.", "claude-sonnet-5-5");
  expect(await s.client.poll(s.bound)).toEqual(pending);
  s.fake.push(s.id, { type: "result", subtype: "success", is_error: false, result: "", user_message_uuid: "note-1", user_message_uuids: ["note-1"],
    modelUsage: { "claude-sonnet-5-5": { inputTokens: 11, outputTokens: 7, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } });

  expect(await s.client.poll(s.bound)).toMatchObject({ state: "completed", model: "claude-sonnet-5-5", usage: { models: [{ model: "claude-sonnet-5-5" }] } });
  const usage: unknown[] = [];
  const final = await s.client.readFinalMessage({ ...s.bound, onUsage: seen => usage.push(seen) });
  expect(final).toEqual({ model: "claude-sonnet-5-5", message: `The checks passed.\n\n${verdict("pass")}` });
  expect(usage).toMatchObject([{ models: [{ model: "claude-sonnet-5-5" }] }]);
  expect(await s.client.readDiff(s.bound)).toBe(patchOf("finished"));
});

test.each([
  ["a result that names no message", (s: Awaited<ReturnType<typeof backgroundSession>>) => { s.woken("note-1"); s.answer("Done."); s.result({}); }],
  ["no message in front of it", (s: Awaited<ReturnType<typeof backgroundSession>>) => { s.answer("Done."); s.end(); }],
  ["the notification's harness message marked as the worker's own", (s: Awaited<ReturnType<typeof backgroundSession>>) => {
    s.fake.push(s.id, { type: "user", uuid: "note-1", isSynthetic: true, message: { role: "user", content: "A background command completed." } });
    s.answer("Done."); s.end("note-1");
  }],
])("the woken turn binds with %s", async (_name, wake) => {
  const s = await backgroundSession();
  endsWithWorkRunning(s);
  s.ended("task-a"); s.listed();
  wake(s);
  expect(await s.client.poll(s.bound)).toEqual({ state: "completed", model: "claude-opus-5-5" });
});

test("a turn's export never stands in for the bound turn's: an answer from a later turn without one has no diff", async () => {
  const s = await backgroundSession();
  s.exportPatch(patchOf("unfinished"));
  endsWithWorkRunning(s);
  s.ended("task-a"); s.listed(); s.woken("note-1"); s.answer("Done."); s.end("note-1");
  await expect(s.client.readDiff(s.bound)).rejects.toThrow("export is missing");
});

test("each turn that ends with work still running waits for the next one", async () => {
  const s = await backgroundSession();
  s.started("task-a"); s.started("task-b"); s.listed("task-a", "task-b");
  s.say("Waiting."); s.end("last-part");
  s.ended("task-a"); s.listed("task-b"); s.woken("note-1"); s.say("One is done."); s.end("note-1");
  expect(await s.client.poll(s.bound)).toEqual(pending);
  s.ended("task-b"); s.listed(); s.woken("note-2"); s.answer("Both are done."); s.end("note-2");
  expect((await s.client.readFinalMessage(s.bound)).message).toStartWith("Both are done.");
});

test("a woken turn that ends without the receipt and with nothing running is a confirmed failure", async () => {
  const s = await backgroundSession();
  endsWithWorkRunning(s);
  s.ended("task-a"); s.listed(); s.woken("note-1"); s.say(`Receipt ${"f".repeat(32)}\n${verdict("pass")}`); s.end("note-1");
  expect(await s.client.poll(s.bound)).toEqual({ state: "failed", model: null, error: expect.stringContaining("without the receipt") });
  await expect(s.client.readFinalMessage(s.bound)).rejects.toThrow("not bound");
});

test("without a task list, a task that started and has not reported its end keeps the turn pending", async () => {
  const s = await backgroundSession();
  s.started("task-a");
  s.say("Waiting."); s.end("last-part");
  expect(await s.client.poll(s.bound)).toEqual(pending);
  s.ended("task-a");
  expect(await s.client.poll(s.bound)).toEqual(pending);
  s.woken("note-1"); s.answer("Done."); s.end("note-1");
  expect(await s.client.poll(s.bound)).toMatchObject({ state: "completed" });
});

test.each([
  ["every task reported ended, with a list", (s: Awaited<ReturnType<typeof backgroundSession>>) => { s.started("task-a"); s.listed("task-a"); s.ended("task-a"); s.listed(); }],
  ["every task reported ended, without a list", (s: Awaited<ReturnType<typeof backgroundSession>>) => { s.started("task-a"); s.ended("task-a"); }],
  ["only the CLI's own ambient tasks", (s: Awaited<ReturnType<typeof backgroundSession>>) => { s.started("watch-a", { ambient: true }); s.system({ subtype: "background_tasks_changed", tasks: [{ task_id: "watch-a", ambient: true }] }); }],
  ["only a foreground command, without a list", (s: Awaited<ReturnType<typeof backgroundSession>>) => { s.started("task-a", { is_backgrounded: false }); }],
])("a turn that ends without the receipt after %s is a confirmed failure", async (_name, work) => {
  const s = await backgroundSession();
  work(s);
  s.say("Nothing more."); s.end("last-part");
  const polled = await s.client.poll(s.bound);
  expect(polled).toEqual({ state: "failed", model: null, error: expect.stringContaining("without the receipt") });
});

test.each([
  ["no verdict", (token: string) => `Receipt ${token}\nThe checks still run; I will report when they end.`],
  ["no receipt", () => "The checks still run; I will report when they end."],
])("a progress update with %s and work still running settles nothing, and the later receipt binds", async (_name, update) => {
  const s = await backgroundSession();
  s.started("task-a"); s.listed("task-a");
  s.say(update(s.token)); s.end("last-part");
  expect(await s.client.poll(s.bound)).toEqual(pending);
  await expect(s.client.readFinalMessage(s.bound)).rejects.toThrow("not bound");
  s.ended("task-a"); s.listed(); s.woken("note-1"); s.answer("The checks passed."); s.end("note-1");
  expect((await s.client.readFinalMessage(s.bound)).message).toStartWith("The checks passed.");
});

test("an answer with its verdict binds at once, whatever still runs", async () => {
  const s = await backgroundSession();
  s.started("server-a"); s.listed("server-a");
  s.answer("Done."); s.end("last-part");
  expect(await s.client.poll(s.bound)).toEqual({ state: "completed", model: "claude-opus-5-5" });
});

test.each([
  ["a follow-up somebody sent later", (s: Awaited<ReturnType<typeof backgroundSession>>) => {
    s.fake.push(s.id, { type: "user", uuid: "operator", message: { role: "user", content: "Show me the answer now." } });
    s.answer("Asked for."); s.end("operator");
  }],
  ["a follow-up recorded while the part's turn still ran", (s: Awaited<ReturnType<typeof backgroundSession>>) => {
    s.answer("Asked for."); s.end("operator");
  }],
])("a turn that answers %s never binds", async (name, foreign) => {
  const s = await backgroundSession();
  s.started("task-a"); s.listed("task-a");
  /* A queued message's event is written at once, before the running turn ends. */
  if (name.includes("recorded while")) s.fake.push(s.id, { type: "user", uuid: "operator", message: { role: "user", content: "Show me the answer now." } });
  s.say("Waiting."); s.end("last-part");
  foreign(s);
  expect(await s.client.poll(s.bound)).toEqual(pending);
  await expect(s.client.readFinalMessage(s.bound)).rejects.toThrow("not bound");
  /* The session's own wake after it is still the part's. */
  s.ended("task-a"); s.listed(); s.woken("note-1"); s.answer("The checks passed."); s.end("note-1");
  expect((await s.client.readFinalMessage(s.bound)).message).toStartWith("The checks passed.");
});

test("a turn that ended with an error stays a failure, and says when the session still holds work", async () => {
  const s = await backgroundSession();
  s.started("task-a"); s.listed("task-a");
  s.result({ subtype: "error_during_execution", is_error: true, result: "tool exploded", user_message_uuid: "last-part", user_message_uuids: ["last-part"] });
  expect(await s.client.poll(s.bound)).toEqual({ state: "failed", model: null, running: true, error: expect.stringContaining("error_during_execution") });
  /* An archived session runs nothing more, whatever its last list said. */
  s.fake.sessions.get(s.id)!.status = "archived";
  expect(await s.client.poll(s.bound)).toEqual({ state: "failed", model: null, error: expect.stringContaining("error_during_execution") });
  s.fake.sessions.get(s.id)!.status = "active";
  s.ended("task-a"); s.listed(); s.woken("note-1"); s.answer("Done."); s.end("note-1");
  expect(await s.client.poll(s.bound)).toEqual({ state: "failed", model: null, error: expect.stringContaining("error_during_execution") });
});

test("a woken turn that ends with an error is a failure", async () => {
  const s = await backgroundSession();
  endsWithWorkRunning(s);
  s.ended("task-a"); s.listed(); s.woken("note-1"); s.answer("Done.");
  s.result({ subtype: "error_max_turns", is_error: true, result: "out of turns", user_message_uuid: "note-1", user_message_uuids: ["note-1"] });
  expect(await s.client.poll(s.bound)).toEqual({ state: "failed", model: null, error: expect.stringContaining("error_max_turns") });
});

test("a session that never reports the end of its task stays pending, and an archived one is a failure", async () => {
  const s = await backgroundSession();
  endsWithWorkRunning(s);
  for (let read = 0; read < 3; read++) {
    s.fake.advance(60 * 60_000);
    expect(await s.client.poll(s.bound)).toEqual(pending);
  }
  s.fake.sessions.get(s.id)!.status = "archived";
  expect(await s.client.poll(s.bound)).toEqual({ state: "failed", model: null, error: expect.stringContaining("archived") });
});

test.each([
  ["a task list", (s: (payload: Record<string, unknown>) => void) => s({ subtype: "background_tasks_changed", tasks: [{ task_id: "task-a" }] })],
  ["a task start without a list", (s: (payload: Record<string, unknown>) => void) => s({ subtype: "task_started", task_id: "task-a", is_backgrounded: true })],
])("%s older than the part is still read in a long session, by every reader", async (_name, record) => {
  const filler = (fake: ReturnType<typeof fakeClaudeCloud>, id: string) => { for (let n = 0; n < 600; n++) fake.assistant(id, [{ type: "text", text: "A step." }]); };
  const s = await backgroundSession((fake, id) => {
    record(payload => fake.push(id, { type: "system", ...payload }));
    filler(fake, id);
  });
  filler(s.fake, s.id);
  s.say("Waiting."); s.end("last-part");
  expect(await s.client.poll(s.bound)).toEqual(pending);
  await expect(s.client.readFinalMessage(s.bound)).rejects.toThrow("not bound");
  s.ended("task-a"); s.listed(); s.woken("note-1"); s.exportPatch(patchOf("finished")); s.answer("Done."); s.end("note-1");
  filler(s.fake, s.id);
  s.end();
  expect(await s.client.poll(s.bound)).toMatchObject({ state: "completed" });
  expect(await s.client.readDiff(s.bound)).toBe(patchOf("finished"));
});

/* #5649: a reply that cannot be read says which read it was and what came back, never what it said. */
const PROSE = "a harmless sentence about gardens";
const unreadableReplies: [string, () => Response, string][] = [
  ["a body that fails to arrive", () => new Response(new ReadableStream({ start(stream) { stream.error(new Error(PROSE)); } })), "failed while reading its body (HTTP 200)"],
  ["an empty body", () => new Response(""), "(HTTP 200, empty body)"],
  ["a body that is not JSON", () => new Response(`<p>${PROSE}</p>`), "(HTTP 200, body is not JSON)"],
  ["JSON that is no object", () => Response.json(PROSE), "(HTTP 200, JSON string)"],
  ["a list", () => Response.json([PROSE]), "(HTTP 200, JSON array)"],
  ["an object of another shape", () => Response.json({ queued: PROSE, notice: { text: PROSE } }), "(HTTP 200, JSON object with keys none named and 2 more)"],
];

test.each(unreadableReplies.flatMap(([name, reply, found]) => ["session", "events"].map(read => [read, name, reply, found] as const)))(
  "an unreadable %s read of %s names the read, the status and only the keys", async (read, _name, reply, found) => {
    const s = await backgroundSession();
    const client = createClaudeCloudStageClient({ ...s.fake.dependencies, fetch: (async (target: string, init?: RequestInit) =>
      (read === "events" ? /\/events\?/ : /\/sessions\/[^/?]+$/).test(String(target)) ? reply() : s.fake.dependencies.fetch!(target, init)) as typeof fetch });
    const error = await client.poll(s.bound).catch(failure => failure);
    expect(error).toBeInstanceOf(HostedUnreadableReply);
    expect(error.message).toStartWith(`Claude Cloud ${read} read `);
    expect(error.message).toContain(found);
    expect(error.message).not.toContain(PROSE);
    expect(error.message).not.toContain("gardens");
  });

test.each([
  ["no status", { response_shape: { id: "cse_fixture0001", note: PROSE } }, "keys response_shape"],
  ["a status that is no word", { status: 7 }, "keys status"],
])("a session record with %s is unreadable, never a running session", async (_name, body, keys) => {
  const s = await backgroundSession();
  const client = createClaudeCloudStageClient({ ...s.fake.dependencies, fetch: (async (target: string, init?: RequestInit) =>
    /\/sessions\/[^/?]+$/.test(String(target)) ? Response.json(body) : s.fake.dependencies.fetch!(target, init)) as typeof fetch });
  const error = await client.poll(s.bound).catch(failure => failure);
  expect(error).toBeInstanceOf(HostedUnreadableReply);
  expect(error.message).toContain(keys);
  expect(error.message).not.toContain(PROSE);
});

test("key names in a shape error are bounded, and a key that is no plain field name is only counted", async () => {
  const s = await backgroundSession();
  const names = ["code", "config", "data", "detail", "error", "events", "id", "message", "object", "reason"];
  const body = Object.fromEntries([["run-0007 of a garden", 1], ["z".repeat(200), 1], ...names.map(name => [name, PROSE])]);
  const client = createClaudeCloudStageClient({ ...s.fake.dependencies, fetch: (async () => Response.json(body)) as unknown as typeof fetch });
  const error = await client.poll(s.bound).catch(failure => failure);
  expect(error.message).toBe("Claude Cloud events read returned an unreadable reply (HTTP 200, JSON object with keys code, config, data, detail, error, events, id, message and 4 more)");
});

test.each(unreadableReplies)("an interrupted submission whose list read meets %s stays unknown and starts nothing", async (_name, reply) => {
  const fake = provider();
  const client = createClaudeCloudStageClient({ ...fake.dependencies, fetch: (async (target: string, init?: RequestInit) =>
    String(target).includes("/v1/code/sessions?") ? reply() : fake.dependencies.fetch!(target, init)) as typeof fetch });
  const recovered = await client.recoverSubmission!(submitInput({ claudeSubmission: { nonce: "c".repeat(32), startedAt: fake.dependencies.now!(), sent: [] } }));
  expect(recovered).toMatchObject({ state: "unknown" });
  expect(fake.runCalls()).toBe(0);
  expect(fake.sent).toEqual([]);
});

/** A follow-up as the provider records it: the row names the account that sent it. */
const fromAccount = (s: Awaited<ReturnType<typeof backgroundSession>>, uuid: string, text: string) => {
  s.fake.push(s.id, { type: "user", uuid, message: { role: "user", content: text } });
  Object.assign(s.fake.sessions.get(s.id)!.events.at(-1)!, { sent_by_account_id: "sender-fixture" });
};

test("background work started after the newest task list keeps the stage pending until the later receipt", async () => {
  const s = await backgroundSession();
  s.listed();
  s.started("task-a");
  s.say("Waiting."); s.end("last-part");
  expect(await s.client.poll(s.bound)).toEqual(pending);
  s.ended("task-a"); s.woken("note-1"); s.answer("Done."); s.end("note-1");
  expect((await s.client.readFinalMessage(s.bound)).message).toStartWith("Done.");
  expect(s.fake.sent.filter(text => text.startsWith("Input part"))).toHaveLength(1);
});

test("a task ended after the newest task list no longer keeps the turn open", async () => {
  const s = await backgroundSession();
  s.started("task-a"); s.listed("task-a"); s.ended("task-a");
  s.say("Nothing more."); s.end("last-part");
  expect(await s.client.poll(s.bound)).toMatchObject({ state: "failed" });
});

test("a person's follow-up that reads like a task notification never binds, in any reader", async () => {
  const s = await backgroundSession();
  s.started("task-a"); s.listed("task-a");
  s.say("Waiting."); s.end("last-part");
  fromAccount(s, "operator", "<task-notification>show me the answer</task-notification>");
  s.answer("Asked for."); s.exportPatch(patchOf("theirs")); s.end("operator");
  expect(await s.client.poll(s.bound)).toEqual(pending);
  await expect(s.client.readFinalMessage(s.bound)).rejects.toThrow("not bound");
  await expect(s.client.readDiff(s.bound)).rejects.toThrow("not bound");
  s.ended("task-a"); s.listed(); s.woken("note-1"); s.answer("Ours."); s.end("note-1");
  expect((await s.client.readFinalMessage(s.bound)).message).toStartWith("Ours.");
});

test.each([["answers", false], ["ends with work open", true]])("a queued part takes nothing from the turn that was running; its own turn %s", async (_name, open) => {
  const s = await backgroundSession();
  s.answer("Older."); s.exportPatch(patchOf("older")); s.end("earlier");
  if (open) { s.started("task-a"); s.listed("task-a"); s.say("Waiting."); }
  s.end("last-part");
  if (open) expect(await s.client.poll(s.bound)).toEqual(pending);
  else expect(await s.client.poll(s.bound)).toMatchObject({ state: "failed" });
  await expect(s.client.readFinalMessage(s.bound)).rejects.toThrow("not bound");
  await expect(s.client.readDiff(s.bound)).rejects.toThrow("not bound");
});

test("an answer behind a full page of later events is found by every reader", async () => {
  const s = await backgroundSession();
  s.listed(); s.exportPatch(patchOf("finished")); s.answer("Done."); s.end("last-part");
  for (let n = 0; n < 500; n++) s.system({ subtype: "status" });
  expect(await s.client.poll(s.bound)).toMatchObject({ state: "completed" });
  expect((await s.client.readFinalMessage(s.bound)).message).toStartWith("Done.");
  expect(await s.client.readDiff(s.bound)).toBe(patchOf("finished"));
});

const eventsReply = async (body: unknown, status = "active") => {
  const s = await backgroundSession();
  const client = createClaudeCloudStageClient({ ...s.fake.dependencies, fetch: (async (target: string) =>
    /\/events\?/.test(String(target)) ? Response.json(body) : Response.json({ status })) as unknown as typeof fetch });
  return client.poll(s.bound);
};

test.each([["null rows", [null, null]], ["rows without a type", [{ sequence_num: "1", payload: {} }]]])("an events page of %s is unreadable", async (_name, data) => {
  await expect(eventsReply({ data })).rejects.toBeInstanceOf(HostedUnreadableReply);
});

test("an empty events page and an unknown event type are answers", async () => {
  expect(await eventsReply({ data: [] })).toEqual({ state: "pending", model: null });
  expect(await eventsReply({ data: [{ sequence_num: "1", payload: { type: "a_new_kind" } }] })).toEqual({ state: "pending", model: null });
});

test("an empty session status is unreadable", async () => {
  await expect(eventsReply({ data: [] }, " ")).rejects.toBeInstanceOf(HostedUnreadableReply);
});

test("a key shaped like an identifier or a name is counted, never recorded", async () => {
  await expect(eventsReply({ session_abcdefgh: 1, alice: 1, data: null })).rejects.toThrow("JSON object with keys data and 2 more)");
});

test("a failed turn keeps custody while the session has still to wake and while the woken turn runs", async () => {
  const s = await backgroundSession();
  s.started("task-a"); s.listed("task-a");
  s.result({ subtype: "error_during_execution", is_error: true, result: "tool exploded", user_message_uuid: "last-part", user_message_uuids: ["last-part"] });
  const held = expect.objectContaining({ state: "failed", running: true });
  for (const step of [() => { s.ended("task-a"); s.listed(); }, () => s.woken("note-1"), () => s.say("Carrying on."),
    () => s.fake.bash(s.id, "tool-1", "ls", "a")]) {
    step();
    expect(await s.client.poll(s.bound)).toEqual(held);
  }
  s.end("note-1");
  expect(await s.client.poll(s.bound)).toEqual({ state: "failed", model: null, error: expect.stringContaining("error_during_execution") });
});

test("a failed turn's recorded reason holds no provider prose, unfamiliar type or identifier", async () => {
  const s = await backgroundSession();
  s.result({ subtype: "error_for_garden_session_abc123", is_error: true, result: `${PROSE}; receipt ${s.token}`, user_message_uuid: "last-part", user_message_uuids: ["last-part"] });
  expect(await s.client.poll(s.bound)).toEqual({ state: "failed", model: null, error: "Claude Cloud turn ended with an error" });
});

test("a bound turn that reports no totals has unknown usage, in every reader", async () => {
  const s = await backgroundSession();
  s.result({ user_message_uuid: "earlier", modelUsage: spentBy(3) });
  endsWithWorkRunning(s);
  s.ended("task-a"); s.listed(); s.woken("note-1"); s.answer("Done."); s.end("note-1");
  const seen: unknown[] = [];
  expect(await s.client.poll(s.bound)).toEqual({ state: "completed", model: "claude-opus-5-5" });
  await s.client.readFinalMessage({ ...s.bound, onUsage: usage => seen.push(usage) });
  await s.client.readDiff({ ...s.bound, onUsage: usage => seen.push(usage) }).catch(() => undefined);
  expect(seen).toEqual([]);
});

test.each([["one page", 0], ["separate pages", 600]] as const)("a later message that quotes or copies the part's header never takes its place, on %s", async (_layout, padding) => {
  for (const copy of [(part: string) => `Here is what you were sent: ${part.slice(0, 200)}`, (part: string) => part]) {
    const s = await backgroundSession();
    const part = s.fake.sent.find(text => text.startsWith("Input part"))!;
    s.started("task-a"); s.listed("task-a");
    s.say("Waiting."); s.end("last-part");
    for (let n = 0; n < padding; n++) s.system({ subtype: "status" });
    fromAccount(s, "operator", copy(part));
    s.listed("task-a"); s.answer("Asked for."); s.exportPatch(patchOf("theirs")); s.end("operator");
    expect(await s.client.poll(s.bound)).toEqual(pending);
    await expect(s.client.readFinalMessage(s.bound)).rejects.toThrow("not bound");
    await expect(s.client.readDiff(s.bound)).rejects.toThrow("not bound");
    s.ended("task-a"); s.listed(); s.woken("note-1"); s.exportPatch(patchOf("ours")); s.answer("Ours."); s.end("note-1");
    expect(await s.client.poll(s.bound)).toMatchObject({ state: "completed" });
    expect((await s.client.readFinalMessage(s.bound)).message).toStartWith("Ours.");
    expect(await s.client.readDiff(s.bound)).toBe(patchOf("ours"));
  }
});

test("a page with one row missing its sequence number is unreadable, not a shorter history", async () => {
  await expect(eventsReply({ data: [{ sequence_num: "2", payload: { type: "result" } }, { payload: { type: "system", subtype: "task_started" } }] }))
    .rejects.toBeInstanceOf(HostedUnreadableReply);
});

test("a history with more pages than the walk reads settles nothing, in every reader", async () => {
  const s = await backgroundSession();
  s.say("Nothing more."); s.end("last-part");
  let pages = 0;
  const client = createClaudeCloudStageClient({ ...s.fake.dependencies, fetch: (async (target: string, init?: RequestInit) => {
    const response = await s.fake.dependencies.fetch!(target, init);
    if (!/\/events\?/.test(String(target))) return response;
    pages++;
    return Response.json({ ...(await response.json() as object), next_cursor: "0" });
  }) as typeof fetch });
  for (const read of [client.poll, client.readFinalMessage, client.readDiff]) {
    const error = await read(s.bound).catch(failure => failure);
    expect(error).toBeInstanceOf(HostedCloudError);
    expect(error).not.toBeInstanceOf(HostedUnreadableReply);
    expect(error.message).toContain("longer than can be read");
  }
  expect(pages).toBe(120);
});
