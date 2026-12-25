import { Database, type SQLQueryBindings } from "bun:sqlite";
import { stateLockProcessKind } from "@/lib/state/lockWait";
import { assertStateChildSuccess } from "@/lib/state/stateChildResult.fixture";
import { expect, test, spyOn } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isEffectiveRole, archiveSettledPipelines, buildPipeline, checkpointPipelineRollbackMirrorsForDemotion, findPipelineRecord, loadPipelinesForStartup, loadPipelinesForRetirement, pipelineGraphError, loadArchivedPipelines, loadArchivedPipelinesForOwnership, archivedPipelinesRevision, loadPipelines, PIPELINES_SCHEMA_VERSION, savePipelines, withPipelineMutation, withPipelineStartupAdmission, pipelineTaskBindingSource } from "./store";
import type { Pipeline, PipelineStage, PipelineStageAttempt } from "./types";
import { createPipelineWithDelivery, deliveryOwnerError, pipelineDeliveryLookup, pipelineIntegrationResolverCandidates, takeoverPipelineDelivery, withDeliveryMutation } from "./store";
import { stageVerdictFrom } from "./verdict";

const ARCHIVE_CHILD = path.join(import.meta.dir, "archive.sqliteChild.ts");

test("publication title survives the production store while the board title stays local", () => isolatedDelivery(() => {
  const p = buildPipeline({ id: "publication-title", task: "Виправити публікацію", prTitle: "Fix publication text",
    project: "viewer", repoDir: "/repo", stages: [], srcPath: null, srcConversationId: null,
    now: "2026-11-16T00:00:00.000Z", state: "draft" });
  savePipelines([p]);
  expect(loadPipelines()[0]!.prTitle).toBe("Fix publication text");
  expect(loadPipelinesForStartup()[0]!.task).toBe("Виправити публікацію");
}));

test("conversation source survives storage, independent reads and archival without becoming creator lineage", async () => isolatedDelivery(async () => {
  const source = { conversationId: "conversation_source", branch: "fix/source", head: "a".repeat(40), capturedAt: "2026-10-01T00:00:00.000Z" };
  const pipeline = deliveryFixture("conversation-source");
  pipeline.conversationSource = { ...source };
  pipeline.state = "closed";
  pipeline.cursor = null;
  pipeline.closedAt = "2026-10-02T00:00:00.000Z";
  pipeline.hiddenAt = pipeline.closedAt;
  savePipelines([pipeline]);
  const first = loadPipelines()[0]!;
  const second = loadPipelinesForStartup()[0]!;
  expect(first.conversationSource).toEqual(source);
  first.conversationSource!.branch = "changed-local-copy";
  expect(second.conversationSource).toEqual(source);
  expect(loadPipelines()[0]!.conversationSource).toEqual(source);
  expect(await archiveSettledPipelines(Date.parse("2026-10-20T00:00:00.000Z"))).toBe(1);
  expect(loadArchivedPipelines()[0]!.conversationSource).toEqual(source);
  const archived = findPipelineRecord(pipeline.id)!;
  archived.conversationSource!.branch = "changed-archive-copy";
  expect(findPipelineRecord(pipeline.id)!.conversationSource).toEqual(source);
}));

test("stored source metadata is optional and malformed source facts are refused", async () => isolatedDelivery(async () => {
  const { isStoredPipeline } = await import("./store");
  const pipeline = deliveryFixture("source-shape");
  expect(isStoredPipeline(pipeline)).toBe(true);
  const source = { conversationId: "conversation_source", branch: "fix/source", head: "a".repeat(40), capturedAt: "2026-10-01T00:00:00.000Z" };
  expect(isStoredPipeline({ ...pipeline, conversationSource: source })).toBe(true);
  for (const invalid of [null, [], {}, { ...source, conversationId: "/transcript/path" }, { ...source, branch: "bad branch" },
    { ...source, head: "main" }, { ...source, capturedAt: "2026-02-31T00:00:00.000Z" }, { ...source, extra: "unvalidated" }]) {
    expect(isStoredPipeline({ ...pipeline, conversationSource: invalid })).toBe(false);
  }
}));

test("a one-stage merger pipeline accepts its role and persists the effective read-write profile", () => {
  const effectiveRole = { roleId: "merger" as const, engine: "codex" as const, model: "gpt-6.1-sol", effort: "high", access: "read-write" as const, promptScaffold: "Merge reviewed PRs" };
  expect(isEffectiveRole(effectiveRole)).toBe(true);
  const pipeline = buildPipeline({ id: "merger-fixture", task: "Merge batch", project: "fixture", repoDir: "/repo",
    stages: [{ id: "merge", kind: "run", prompt: "Merge", role: { roleId: "merger", params: { prs: "12@abcdef1" } }, effectiveRole, next: null }],
    srcPath: null, srcConversationId: null, now: "2026-10-02T00:00:00.000Z" });
  expect(pipeline.stages[0]!.effectiveRole).toEqual(effectiveRole);
});

test("pipeline task binding feed reports bounded persisted membership changes", async () => isolatedDelivery(() => {
  const pipeline=buildPipeline({id:"binding-feed",task:"Binding feed",project:"fixture",repoDir:"/repo",stages:[],srcPath:null,srcConversationId:null,now:"2026-10-01T00:00:00.000Z",state:"draft"});
  pipeline.taskIds=["task-a"];
  savePipelines([pipeline]);
  const source=pipelineTaskBindingSource(),revision=source.revision();
  pipeline.taskIds=["task-b"];
  savePipelines([pipeline]);
  const page=source.changesAfter(revision,"",10);
  expect(page.entries).toHaveLength(1);
  expect(source.parse(page.entries[0]!.valueJson!).taskIds).toEqual(["task-b"]);
}));

const deliveryTarget = { repository: "repo-delivery-fixture", remote: "", branch: "refs/heads/review-target", pr: 637, rejectedHead: "a".repeat(40) };
function deliveryFixture(id: string): Pipeline {
  const record = buildPipeline({ id, task: "Delivery fixture", project: "viewer", repoDir: "/repo", stages: [
    { id: "build", kind: "run", prompt: "build", next: null,
      effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } },
  ], srcPath: null,
    srcConversationId: null, now: "2026-07-01T00:00:00.000Z", state: "draft", publication: "remote-branch" });
  record.creationRequest = { key: `request-${id}`, digest: "original-arguments" };
  return record;
}

async function isolatedDelivery(run: (root: string) => Promise<void> | void): Promise<void> {
  const previous = process.env.LLV_STATE_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-delivery-store-"));
  process.env.LLV_STATE_DIR = root;
  try { await run(root); }
  finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function readStoreChild(child: Bun.ReadableSubprocess) {
  const reads = [child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()] as const;
  try {
    const [exit, stdout, stderr] = await Promise.all(reads);
    return { exit, stdout, stderr };
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await Promise.allSettled(reads);
    throw error;
  }
}
test("adopted integration receipts replay through the keyed SQLite index", async () => isolatedDelivery(async () => {
  const pipeline = deliveryFixture("integration-receipt-index");
  pipeline.adoptedCreationRequest = { key: "integration-old", digest: "digest-old" };
  pipeline.adoptedCreationRequests = [
    { key: "integration-old", digest: "digest-old" },
    { key: "integration-new", digest: "digest-new" },
  ];
  savePipelines([pipeline]);
  expect(pipelineDeliveryLookup({ requestKey: "integration-old" })?.id).toBe(pipeline.id);
  expect(pipelineDeliveryLookup({ requestKey: "integration-new" })?.id).toBe(pipeline.id);
  pipeline.state = "closed";
  pipeline.cursor = null;
  pipeline.closedAt = "2026-07-01T00:00:00.000Z";
  savePipelines([pipeline]);
  expect(await archiveSettledPipelines(Date.parse("2027-01-01T00:00:00.000Z"))).toBe(1);
  const observed: Array<{ db: Database; sql: string }> = [];
  const original = Database.prototype.query;
  const capture = spyOn(Database.prototype, "query").mockImplementation(function <T, P extends SQLQueryBindings | SQLQueryBindings[]>(this: Database, sql: string) {
    if (sql.includes("pipeline_request_receipts AS receipt") || sql.includes("INDEXED BY pipeline_creation_request")
      || sql.includes("INDEXED BY pipeline_adopted_creation_request")) observed.push({ db: this, sql });
    return original.bind(this)<T, P>(sql);
  });
  try {
    expect(pipelineDeliveryLookup({ requestKey: pipeline.creationRequest!.key })?.id).toBe(pipeline.id);
    expect(pipelineDeliveryLookup({ requestKey: "integration-new" })?.id).toBe(pipeline.id);
    expect(pipelineDeliveryLookup({ requestKey: "missing-integration-fixture" })).toBeNull();
    const plans = observed.map(({ db, sql }) => ({ sql, plan: original.call(db, `EXPLAIN QUERY PLAN ${sql}`)
      .all("pipelines", sql.includes("pipeline_request_receipts") ? "integration-new" : "missing-integration-fixture") as Array<{ detail: string }> }));
    expect(plans.some(({ sql, plan }) => sql.includes("pipeline_request_receipts")
      && plan.some(row => row.detail.includes("pipeline_request_receipt_key") && row.detail.includes("collection=?") && row.detail.includes("request_key=?")))).toBe(true);
    expect(plans.some(({ sql, plan }) => sql.includes("pipeline_creation_request")
      && plan.some(row => row.detail.includes("pipeline_creation_request") && row.detail.includes("<expr>=?")))).toBe(true);
    expect(plans.some(({ sql, plan }) => sql.includes("pipeline_adopted_creation_request")
      && plan.some(row => row.detail.includes("pipeline_adopted_creation_request") && row.detail.includes("<expr>=?")))).toBe(true);
    console.info("integration receipt lookup plans", JSON.stringify(plans.map(item => item.plan)));
  } finally { capture.mockRestore(); }
}));

test("resolver capacity reads only active writers from its repository index", async () => isolatedDelivery(async () => {
  const records = ["active", "parked", "foreign", "reviewer"].map((id, i) => {
    const pipeline = deliveryFixture(`capacity-${id}`);
    const stageId = id === "reviewer" ? "review" : "refresh";
    pipeline.stages[0]!.id = stageId;
    pipeline.runs[0]!.stageId = stageId;
    pipeline.cursor = { stageId, state: "pending", input: null, activatedBy: null };
    pipeline.state = id === "parked" ? "needs_decision" : "running";
    pipeline.refreshOf = { pipelineId: "original-outcome", base: "b".repeat(40) };
    pipeline.delivery = { target: { ...deliveryTarget, repository: id === "foreign" ? "another-repository" : deliveryTarget.repository,
      branch: `refs/heads/${id}`, pr: i + 1 }, disposition: "owner", publish: "enabled", active: true, ownerId: pipeline.id, epoch: 1, journal: [] };
    return pipeline;
  });
  savePipelines(records);
  const observed: Array<{ db: Database; sql: string }> = [];
  const original = Database.prototype.query;
  const capture = spyOn(Database.prototype, "query").mockImplementation(function <T, P extends SQLQueryBindings | SQLQueryBindings[]>(this: Database, sql: string) {
    if (sql.includes("INDEXED BY pipeline_repository_resolver_capacity")) observed.push({ db: this, sql });
    return original.bind(this)<T, P>(sql);
  });
  try {
    expect(pipelineIntegrationResolverCandidates(deliveryTarget.repository).map(p => p.id)).toEqual(["capacity-active"]);
    expect(pipelineIntegrationResolverCandidates("missing-repository")).toEqual([]);
    expect(observed).toHaveLength(2);
    for (const { db, sql } of observed) {
      const plan = original.call(db, `EXPLAIN QUERY PLAN ${sql}`).all(deliveryTarget.repository) as Array<{ detail: string }>;
      expect(plan.some(row => row.detail.includes("SEARCH") && row.detail.includes("pipeline_repository_resolver_capacity") && row.detail.includes("<expr>=?"))).toBe(true);
      expect(plan.some(row => row.detail.startsWith("SCAN"))).toBe(false);
    }
  } finally { capture.mockRestore(); }
}));

test.each([false, true])("a closed stageless draft round-trips and archives (pinned base: %s)", async (pinned) => isolatedDelivery(async () => {
  const pipeline = buildPipeline({ id: "empty-closed", task: "Discard empty draft", project: "fixture", repoDir: "/repo",
    stages: [], srcPath: null, srcConversationId: null, now: "2026-07-01T00:00:00.000Z", state: "draft" });
  if (pinned) {
    pipeline.baseBranch = "main";
    pipeline.baseRef = "a".repeat(40);
    pipeline.lastPassedCommit = pipeline.baseRef;
  }
  savePipelines([pipeline]);
  expect(loadPipelines()).toEqual([pipeline]);
  pipeline.state = "closed";
  pipeline.closedAt = "2026-07-02T00:00:00.000Z";
  pipeline.hiddenAt = pipeline.closedAt;
  savePipelines([pipeline]);
  expect(findPipelineRecord(pipeline.id)).toEqual(pipeline);
  expect(loadPipelinesForStartup()).toEqual([pipeline]);
  expect(await archiveSettledPipelines(Date.parse("2026-07-10T00:00:00.000Z"))).toBe(1);
  expect(loadPipelines()).toEqual([]);
  expect(loadArchivedPipelines()).toEqual([pipeline]);
  expect(findPipelineRecord(pipeline.id)).toEqual(pipeline);
}));

test.each(["provisioning", "running", "needs_decision", "needs_review", "paused", "completed"] as const)(
  "a stageless pipeline still cannot be stored as %s", async (state) => isolatedDelivery(() => {
    const pipeline = buildPipeline({ id: "empty-invalid", task: "Empty graph", project: "fixture", repoDir: "/repo",
      stages: [], srcPath: null, srcConversationId: null, now: "2026-07-01T00:00:00.000Z", state: "draft" });
    pipeline.state = state;
    expect(() => savePipelines([pipeline])).toThrow("malformed pipeline record");
    expect(loadPipelines()).toEqual([]);
  }),
);

test("promoted Viewer loads historical severity-only verdicts before hot-state activation", async () => isolatedDelivery(async (root) => {
  const pipeline = deliveryFixture("legacy-verdict");
  pipeline.state = "running";
  pipeline.runs[0]!.attempts.push({
    n: 1, state: "failed", effectiveRole: structuredClone(pipeline.stages[0]!.effectiveRole),
    launchId: null, conversationId: null, sessionId: null, agentPath: null, paneId: null,
    flowId: null, startedAt: null, completedAt: null, input: null, activatedBy: null,
    output: null, verdict: { status: "fail", findings: ["old finding"] }, error: null,
  });
  savePipelines([pipeline]);
  const database = new Database(path.join(root, "state.sqlite"));
  try {
    const row = database.query<{ value_json: string }, [string]>(
      "SELECT value_json FROM state_rows WHERE collection = 'pipelines' AND row_key = ?",
    ).get(pipeline.id)!;
    const stored = JSON.parse(row.value_json) as Pipeline;
    stored.runs[0]!.attempts[0]!.verdict = { status: "fail", findings: ["P1", "P2"] };
    database.query("UPDATE state_rows SET value_json = ? WHERE collection = 'pipelines' AND row_key = ?")
      .run(JSON.stringify(stored), pipeline.id);
  } finally { database.close(); }

  expect(stageVerdictFrom({ status: "fail", findings: ["P1", "P2"] })).toBeNull();
  const script = `import { initializeHotStateStoresAtStartup } from ${JSON.stringify(path.join(import.meta.dir, "../viewerInstrumentation.ts"))};
    await initializeHotStateStoresAtStartup();`;
  const child = Bun.spawn([process.execPath, "-e", script], {
    env: { ...process.env, LLV_STATE_DIR: root, LLV_STATE_OWNER: "viewer" }, stdout: "pipe", stderr: "pipe",
  });
  const { exit, stdout, stderr } = await readStoreChild(child);
  assertStateChildSuccess(exit, stderr);
  expect(stdout).toBe("");
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.verdict?.findings).toEqual(["P1", "P2"]);
}));

test.each([
  { name: "delivery ownership survives concurrent processes and original-key replay after restart", contendedRelease: false },
  { name: "delivery ownership survives a contended lease release and original-key replay after restart", contendedRelease: true },
])("$name", async ({ contendedRelease }) => isolatedDelivery(async (root) => {
  savePipelines([]);
  const modulePath = path.join(import.meta.dir, "store.ts");
  const operationId = "pipeline-store-delivery";
  const script = `import { createPipelineWithDelivery } from ${JSON.stringify(modulePath)};
    import { withWaitCorrelation } from ${JSON.stringify(path.join(import.meta.dir, "../blockingWaits.ts"))};
    import { injectStateWriteFaultForTests, stateLeaseHoldsInFlight } from ${JSON.stringify(path.join(import.meta.dir, "../state/sqliteStateStore.ts"))};
    if (process.env.CONTENDED_RELEASE === "1") injectStateWriteFaultForTests({
      site: "release", collection: "pipelines", times: 1,
      error: Object.assign(new Error("database is locked"), { name: "SQLiteError", code: "SQLITE_BUSY" }),
    });
    const pipeline = JSON.parse(process.env.DELIVERY_FIXTURE);
    console.log(JSON.stringify(await withWaitCorrelation({ operationId: ${JSON.stringify(operationId)} }, () =>
      createPipelineWithDelivery(pipeline, JSON.parse(process.env.DELIVERY_TARGET)))));
    if (process.env.CONTENDED_RELEASE === "1") {
      const deadline = Date.now() + 10000;
      while (stateLeaseHoldsInFlight().some(hold => hold.collection === "pipelines")) {
        if (Date.now() >= deadline) throw new Error("pipeline lease cleanup did not settle");
        await Bun.sleep(5);
      }
    }`;
  const run = async (record: Pipeline, contend = false) => readStoreChild(Bun.spawn([process.execPath, "-e", script], {
    env: { ...process.env, LLV_STATE_DIR: root, CONTENDED_RELEASE: contend ? "1" : "0",
      DELIVERY_FIXTURE: JSON.stringify(record), DELIVERY_TARGET: JSON.stringify(deliveryTarget) },
    stdout: "pipe", stderr: "pipe",
  }));
  // A committed write can defer lease cleanup when a competing process holds
  // SQLite's writer lock. Keep those exact lease lines separate from the
  // shared state timing diagnostics, and retain the cleanup proof.
  const releaseWarning = "[state lease] abandoned pipelines: SQLiteError: database is locked";
  const admissionWarning = "[state lease] abandoned pipelines: StateLockDeferredError: state admission is busy at state.lease.release";
  const clearedLease = /^\[state lease\] cleared abandoned pipelines after \d+ ms$/;
  // Bun prints the lease-hold timing object as a multiline console warning.
  const leaseHold = /^\[state lease-hold\] \{\r?\n  collection: "pipelines",\r?\n  operation: "pipelines\.mutation",\r?\n  heldMs: [1-9]\d{3,},\r?\n(?:  inFlight: true,\r?\n)?\}(?:\r?\n|$)/gm;
  const parseResult = ({ exit, stdout, stderr }: Awaited<ReturnType<typeof run>>) => {
    const leaseWarnings: string[] = [];
    const diagnostics = stderr.replace(leaseHold, "").split(/(?<=\n)/).filter(line => {
      const warning = line.replace(/\r?\n$/, "");
      if (warning !== releaseWarning && warning !== admissionWarning && !clearedLease.test(warning)) return true;
      leaseWarnings.push(warning);
      return false;
    }).join("");
    assertStateChildSuccess(exit, diagnostics, { correlatedOperationId: operationId });
    return { record: JSON.parse(stdout) as Pipeline, leaseWarnings };
  };
  // Join both contenders before parsing either result or removing the fixture state.
  const children = await Promise.allSettled([run(deliveryFixture("owner-a"), contendedRelease), run(deliveryFixture("owner-b"))]);
  const completed = children.map(result => {
    if (result.status === "rejected") throw result.reason;
    return parseResult(result.value);
  });
  if (contendedRelease) expect(completed[0]!.leaseWarnings.some(line => clearedLease.test(line))).toBe(true);
  const results = completed.map(({ record }) => record);
  const owner = results.find((record) => record.delivery?.active)!;
  const comparison = results.find((record) => record.delivery?.disposition === "comparison")!;
  expect(results.filter((record) => record.delivery?.active)).toHaveLength(1);
  expect(comparison).toMatchObject({ publication: "internal", delivery: { publish: "disabled", ownerId: owner.id, epoch: 1 } });
  const replay = parseResult(await run(deliveryFixture(owner.id)));
  expect(replay.record).toEqual(owner);
  expect(loadPipelines().sort((a, b) => a.id.localeCompare(b.id))).toEqual(results.sort((a, b) => a.id.localeCompare(b.id)));
  const database = new Database(path.join(root, "state.sqlite"));
  try {
    const duplicate = { ...owner, id: "uncoordinated-owner", creationRequest: { key: "independent-request", digest: "different" } };
    expect(() => database.query(`INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active)
      SELECT collection, ?, ?, row_order, row_revision, controller_active FROM state_rows WHERE collection='pipelines' AND row_key=?`)
      .run(duplicate.id, JSON.stringify(duplicate), owner.id)).toThrow(/UNIQUE constraint failed: index 'pipeline_delivery_owner'/);
  } finally { database.close(); }
}));

test("a process crash inside the claim transaction leaves no partial owner", async () => isolatedDelivery(async (root) => {
  savePipelines([]);
  const script = `import { withDeliveryMutation, assignPipelineDelivery } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))};
    const pipeline = JSON.parse(process.env.DELIVERY_FIXTURE);
    withDeliveryMutation(tx => { assignPipelineDelivery(pipeline, JSON.parse(process.env.DELIVERY_TARGET), false, tx.pipelineLookup); tx.put(pipeline); process.exit(19); });`;
  const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, LLV_STATE_DIR: root,
    DELIVERY_FIXTURE: JSON.stringify(deliveryFixture("crashed")), DELIVERY_TARGET: JSON.stringify(deliveryTarget) }, stdout: "pipe", stderr: "pipe" });
  expect(await child.exited).toBe(19);
  expect(pipelineDeliveryLookup({ ...deliveryTarget, active: true })).toBeNull();
  const recovered = await createPipelineWithDelivery(deliveryFixture("crashed"), deliveryTarget);
  expect(recovered.delivery).toMatchObject({ active: true, epoch: 1 });
}));

test.each([
  { detail: "stage failed without a fail edge", status: "fail" as const },
  { detail: "stage needs a decision", status: "needs_decision" as const },
  { detail: "budget spent: 2 findings left", status: "fail" as const },
  { detail: "provider wait", status: "fail" as const },
])("a recoverable park keeps delivery: $detail", async ({ detail, status }) => isolatedDelivery(async () => {
  const owner = await createPipelineWithDelivery(deliveryFixture("park-owner"), deliveryTarget);
  withDeliveryMutation((tx) => {
    const record = tx.get(owner.id)!;
    record.state = "needs_decision";
    record.stateDetail = detail;
    record.cursor!.state = "running";
    record.runs[0]!.attempts.push({ n: 1, state: "needs_decision", effectiveRole: record.stages[0]!.effectiveRole,
      launchId: null, conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null,
      startedAt: "2026-07-01T00:00:00.000Z", completedAt: "2026-07-01T00:01:00.000Z",
      input: null, activatedBy: null, output: null, verdict: { status }, error: detail });
    tx.put(record);
  });
  const parked = pipelineDeliveryLookup({ ...deliveryTarget, active: true })!;
  expect(parked?.id).toBe(owner.id);
  expect(parked.delivery).toMatchObject({ active: true, publish: "enabled", ownerId: owner.id, epoch: 1 });
  expect(parked.delivery!.journal.map((item) => item.kind)).toEqual(["claim"]);
  const comparison = await createPipelineWithDelivery(deliveryFixture("park-comparison"), deliveryTarget);
  expect(comparison.delivery).toMatchObject({ disposition: "comparison", active: false, ownerId: owner.id, epoch: 1 });
}));

test("a competing lane's explicit takeover fences the parked owner", async () => isolatedDelivery(async () => {
  const owner = await createPipelineWithDelivery(deliveryFixture("parked-owner"), deliveryTarget);
  withDeliveryMutation((tx) => {
    const record = tx.get(owner.id)!;
    record.state = "needs_decision";
    record.stateDetail = "budget spent: 1 findings left";
    tx.put(record);
  });
  const comparison = await createPipelineWithDelivery(deliveryFixture("successor"), deliveryTarget);
  const taken = await takeoverPipelineDelivery(comparison.id, owner.id, 1, "select the successor", null);
  expect(taken.pipeline?.delivery).toMatchObject({ active: true, ownerId: comparison.id, epoch: 2 });
  const old = findPipelineRecord(owner.id)!;
  expect(old).toMatchObject({ state: "needs_decision", delivery: { active: false, publish: "disabled", epoch: 1 } });
  expect(deliveryOwnerError(old, pipelineDeliveryLookup({ ...deliveryTarget, active: true }))).toContain(comparison.id);
  expect((await takeoverPipelineDelivery(owner.id, owner.id, 1, "stale retry", null)).status).toBe(409);
}));

test("takeover retains per-head publication recovery in a new process", async () => isolatedDelivery(async root => {
  const owner = await createPipelineWithDelivery(deliveryFixture("history-owner"), deliveryTarget);
  const sha = "a".repeat(40);
  owner.publicationRecovery = { [sha]: { sha, failures: 2, totalAttempts: 2, history: [{ operationId: "deadline-operation",
    epoch: 1, at: "2026-10-16T10:00:00.000Z", cause: "infrastructure-deadline", detail: "check execution deadline",
    retryAt: "2026-10-16T10:05:00.000Z" }] } };
  savePipelines([owner]);
  const comparison = await createPipelineWithDelivery(deliveryFixture("history-successor"), deliveryTarget);
  const taken = await takeoverPipelineDelivery(comparison.id, owner.id, 1, "continue publication", null);
  expect(taken.pipeline?.publicationRecovery).toEqual(owner.publicationRecovery);
  const { realExec } = await import("@/lib/workflows/provision");
  const script = `const { findPipelineRecord } = await import(${JSON.stringify(path.join(import.meta.dir, "store.ts"))});`;
  const result = await realExec(process.execPath, ["-e", script
    + `console.log(JSON.stringify(findPipelineRecord(${JSON.stringify(comparison.id)})?.publicationRecovery));`], process.cwd(),
  { ...process.env, LLV_STATE_DIR: root, LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1" }, { timeoutMs: 30_000 });
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(owner.publicationRecovery);
}));

test("takeover records a settled failure before the old controller observes it", async () => isolatedDelivery(async () => {
  const owner = await createPipelineWithDelivery(deliveryFixture("unobserved-owner"), deliveryTarget);
  const sha = "a".repeat(40);
  owner.delivery!.operation = { id: "unobserved-deadline", sha, epoch: 1, state: "settled", result: { ok: false,
    error: "a check reached its execution deadline", failure: { step: "publishing the pipeline branch", code: 124,
      signal: null, durationMs: 1, outputTail: "owned runner: deadline expired", retryableDeadline: true } } };
  savePipelines([owner]);
  const comparison = await createPipelineWithDelivery(deliveryFixture("unobserved-successor"), deliveryTarget);
  const taken = await takeoverPipelineDelivery(comparison.id, owner.id, 1, "continue publication", null);
  expect(taken.pipeline?.publicationRecovery?.[sha]).toMatchObject({ failures: 1, totalAttempts: 1,
    history: [{ operationId: "unobserved-deadline", cause: "infrastructure-deadline", retryAt: expect.any(String) }] });
  expect(findPipelineRecord(owner.id)!.publicationRecovery).toEqual(taken.pipeline?.publicationRecovery);
}));

test("takeover after restart keeps an unrecorded App refusal's original expiry", async () => isolatedDelivery(async root => {
  const owner = await createPipelineWithDelivery(deliveryFixture("app-refusal-owner"), deliveryTarget);
  const sha = "a".repeat(40);
  owner.delivery!.operation = { id: "unobserved-app-refusal", sha, epoch: 1, state: "settled", result: { ok: false,
    error: "App git access unavailable", failure: { step: "publishing the pipeline branch", code: 1,
      signal: null, durationMs: 1, outputTail: "fatal: HTTP 403", retryableApp403: true, observedAt: "2026-10-27T08:00:00.000Z" } } };
  savePipelines([owner]);
  const comparison = await createPipelineWithDelivery(deliveryFixture("app-refusal-successor"), deliveryTarget);
  const { realExec } = await import("@/lib/workflows/provision");
  const result = await realExec(process.execPath, ["-e", `
    const { setSystemTime } = await import("bun:test");
    setSystemTime(new Date("2026-10-27T09:20:00.000Z"));
    const { takeoverPipelineDelivery } = await import(${JSON.stringify(path.join(import.meta.dir, "store.ts"))});
    const taken = await takeoverPipelineDelivery(${JSON.stringify(comparison.id)}, ${JSON.stringify(owner.id)}, 1, "continue publication", null);
    console.log(JSON.stringify(taken));
  `], process.cwd(), { ...process.env, LLV_STATE_DIR: root }, { timeoutMs: 30_000 });
  expect(result.code, result.stderr).toBe(0);
  const taken = JSON.parse(result.stdout);
  expect(taken.error).toBeUndefined();
  expect(taken.pipeline.publicationRecovery[sha]).toMatchObject({ app403Since: "2026-10-27T08:00:00.000Z",
    history: [{ cause: "app-git-403", retryAt: null }] });
  expect(findPipelineRecord(owner.id)!.publicationRecovery).toEqual(taken.pipeline.publicationRecovery);
}));

test("terminal release retains receipts through archive and takeover fences epochs and in-flight writes", async () => isolatedDelivery(async () => {
  const owner = await createPipelineWithDelivery(deliveryFixture("owner"), deliveryTarget);
  const comparison = await createPipelineWithDelivery(deliveryFixture("comparison"), deliveryTarget);
  withDeliveryMutation((tx) => {
    const record = tx.get(owner.id)!;
    record.delivery!.operation = { id: "write", sha: "b".repeat(40), epoch: 1, state: "running" };
    tx.put(record);
  });
  expect((await takeoverPipelineDelivery(comparison.id, owner.id, 1, "take over", "conversation_builder")).error).toContain("in flight");
  withDeliveryMutation((tx) => {
    const record = tx.get(owner.id)!;
    record.delivery!.operation = undefined;
    record.state = "closed";
    record.cursor = null;
    record.closedAt = "2026-07-02T00:00:00.000Z";
    tx.put(record);
  });
  expect(pipelineDeliveryLookup({ ...deliveryTarget, active: true })).toBeNull();
  expect(await archiveSettledPipelines(Date.parse("2026-08-01T00:00:00Z"))).toBe(1);
  expect((await createPipelineWithDelivery(deliveryFixture(owner.id), deliveryTarget)).id).toBe(owner.id);
  expect((await takeoverPipelineDelivery(comparison.id, owner.id, 99, "take over", "conversation_builder")).status).toBe(409);
  const taken = await takeoverPipelineDelivery(comparison.id, owner.id, 1, "previous owner settled", "conversation_builder");
  expect(taken.pipeline?.delivery).toMatchObject({ active: true, disposition: "owner", epoch: 2, ownerId: comparison.id });
  expect(taken.pipeline?.delivery?.journal.at(-1)?.conversationId).toBe("conversation_builder");
  const changed = deliveryFixture(owner.id);
  changed.creationRequest!.digest = "changed";
  await expect(createPipelineWithDelivery(changed, deliveryTarget)).rejects.toThrow("idempotency_conflict");
}));

test.each([false, true])("archive enabled=%s lets the same event loop settle startup admission before moving rows", async (enabled) => {
  const previous = process.env.LLV_STATE_DIR;
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-archive-"));
  process.env.LLV_STATE_DIR = sandbox;
  const timeline: string[] = [];
  let entered!: () => void;
  const admissionEntered = new Promise<void>((resolve) => { entered = resolve; });
  const pipeline = buildPipeline({ id: "aaaa0001", task: "Archive settled history", project: "viewer", repoDir: sandbox,
    stages: [{ id: "build", kind: "run", prompt: "build", next: null,
      effectiveRole: { roleId: null, engine: "codex", model: "gpt-6-astra", effort: "high", access: "read-write", promptScaffold: null } }],
    srcPath: null, srcConversationId: null, now: "2026-07-01T00:00:00.000Z" });
  pipeline.state = "closed";
  pipeline.closedAt = "2026-07-02T00:00:00.000Z";
  pipeline.cursor = null;
  try {
    savePipelines([pipeline]);
    const start = performance.now();
    const startup = withPipelineStartupAdmission(async (available) => {
      expect(available).toBe(true);
      timeline.push("admission-entered");
      entered();
      await Bun.sleep(100);
      timeline.push("callback-settled");
      expect(loadPipelines().map((row) => row.id)).toEqual([pipeline.id]);
      expect(loadArchivedPipelines()).toEqual([]);
    });
    await admissionEntered;
    // This is the real hourly sweep invoked by FlowPipelineController, on
    // the same event loop as the timer/RPC continuation startup is awaiting.
    const archive = enabled ? archiveSettledPipelines(Date.parse("2026-08-05T12:00:00.000Z"), {
      beforeCommit: () => { timeline.push("archive-commit"); },
    }).then((moved) => ({ moved, error: null }), (error) => ({ moved: null, error: String(error) })) : Promise.resolve({ moved: 0, error: null });
    await startup;
    const result = await archive;
    const elapsedMs = performance.now() - start;
    console.log(JSON.stringify({ archiveContention: { enabled, elapsedMs, timerDelayMs: Math.max(0, elapsedMs - 100), timeline, result } }));
    /* The sweep never blocked the startup callback: the callback's timer
       settled first and the archive then committed without a busy refusal.
       A sweep that held the event loop while waiting for the lease could only
       have given up, and would have answered an error here. The time is
       reported above, never asserted (#1761). */
    expect(result).toEqual({ moved: enabled ? 1 : 0, error: null });
    expect(timeline).toEqual(enabled ? ["admission-entered", "callback-settled", "archive-commit"] : ["admission-entered", "callback-settled"]);
    const db = new Database(path.join(sandbox, "state.sqlite"), { readonly: true });
    try { expect(db.query("SELECT count(*) AS n FROM state_leases").get()).toEqual({ n: 0 }); }
    finally { db.close(); }
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}, 45_000);

async function waitForFile(filename: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(filename)) {
    if (Date.now() > deadline) throw new Error("archive child did not reach its transaction barrier");
    await Bun.sleep(5);
  }
}

test.each(["max", "ultra"])("Astra %s pipelines persist creation and stage edits", (effort) => {
  const previous = process.env.LLV_STATE_DIR;
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipelines-store-"));
  process.env.LLV_STATE_DIR = sandbox;
  try {
    const stages: PipelineStage[] = [
      { id: "build", kind: "run" as const, role: { roleId: "builder" }, engine: "codex" as const, prompt: "build", next: "review", effectiveRole: { roleId: "builder", engine: "codex", model: "gpt-6-astra", effort, access: "read-write", promptScaffold: "builder" } },
      { id: "review", kind: "review-loop" as const, role: { roleId: "reviewer" }, engine: "codex" as const, prompt: "review", next: null, effectiveRole: { roleId: "reviewer", engine: "codex", model: "gpt-5.6-sol", effort: "xhigh", access: "read-only", promptScaffold: "reviewer" } },
    ];
    const pipeline = buildPipeline({
      id: "abcdef12",
      task: "task",
      taskIds: ["task-1"],
      creationIntent: { kind: "task-spawn", taskId: "task-1", launchId: "launch-task-1" },
      spec: "AC1",
      project: "viewer",
      repoDir: "/repo",
      stages,
      srcPath: null,
      srcConversationId: "conversation_task_1",
      now: "now",
    });
    savePipelines([pipeline]);
    checkpointPipelineRollbackMirrorsForDemotion();
    expect(JSON.parse(fs.readFileSync(path.join(sandbox, "pipelines.json"), "utf8"))).toMatchObject({ schemaVersion: PIPELINES_SCHEMA_VERSION });
    expect(loadPipelines()).toEqual([pipeline]);
    pipeline.stages[0]!.effectiveRole.effort = effort === "max" ? "ultra" : "max";
    savePipelines([pipeline]);
    expect(loadPipelines()).toEqual([pipeline]);
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("pipeline mutations refuse corrupt files and preserve individual rejected records", async () => {
  const previous = process.env.LLV_STATE_DIR;
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipelines-corrupt-"));
  process.env.LLV_STATE_DIR = sandbox;
  const file = path.join(sandbox, "pipelines.json");
  try {
    for (const content of ["{", JSON.stringify({ schemaVersion: PIPELINES_SCHEMA_VERSION + 1, pipelines: [] })]) {
      fs.writeFileSync(file, content, "utf8");
      await expect(withPipelineMutation(async (_pipelines, persist) => await persist())).rejects.toThrow();
      expect(fs.readFileSync(file, "utf8")).toBe(content);
    }
    const stages: PipelineStage[] = [
      { id: "build", kind: "run", prompt: "build", next: "verify", effectiveRole: { roleId: null, engine: "codex", model: "gpt-5.6-sol", effort: "medium", access: "read-write", promptScaffold: null } },
      { id: "verify", kind: "run", prompt: "verify", next: null, effectiveRole: { roleId: null, engine: "codex", model: "gpt-5.6-sol", effort: "medium", access: "read-write", promptScaffold: null } },
    ];
    const preservesRejectedRecord = async (pipeline: unknown) => isolatedDelivery(async (root) => {
      const filename = path.join(root, "pipelines.json");
      const bytes = JSON.stringify({ schemaVersion: PIPELINES_SCHEMA_VERSION, pipelines: [pipeline] });
      fs.writeFileSync(filename, bytes, "utf8");
      await withPipelineMutation(async (records, persist) => { expect(records).toEqual([]); await persist(); });
      expect(fs.readFileSync(filename, "utf8")).toBe(bytes);
      const db = new Database(path.join(root, "state.sqlite"));
      try { expect(db.query("SELECT COUNT(*) AS count FROM state_rows WHERE collection='pipelines'").get()).toEqual({ count: 1 }); }
      finally { db.close(); }
    });
    const malformed = buildPipeline({ id: "badbad12", task: "task", project: "viewer", repoDir: "/repo", stages, srcPath: null, srcConversationId: null, now: "now" }) as unknown as Record<string, unknown>;
    malformed.state = "teleported";
    await preservesRejectedRecord(malformed);

    const incompatible = buildPipeline({ id: "badrole1", task: "task", project: "viewer", repoDir: "/repo", stages, srcPath: null, srcConversationId: null, now: "now" });
    incompatible.stages[0]!.effectiveRole.model = "fable";
    await preservesRejectedRecord(incompatible);

    const unsafeWorktree = buildPipeline({ id: "badpath1", task: "task", project: "viewer", repoDir: "/repo", stages, srcPath: null, srcConversationId: null, now: "now" });
    unsafeWorktree.worktreeDir = "/repo";
    await preservesRejectedRecord(unsafeWorktree);

    const mismatchedRole = buildPipeline({ id: "badrole2", task: "task", project: "viewer", repoDir: "/repo", stages, srcPath: null, srcConversationId: null, now: "now" });
    mismatchedRole.stages[0]!.role = { roleId: "builder" };
    await preservesRejectedRecord(mismatchedRole);

    const expandedVerdict = buildPipeline({ id: "badverdt", task: "task", project: "viewer", repoDir: "/repo", stages, srcPath: null, srcConversationId: null, now: "now" });
    expandedVerdict.runs[0]!.attempts.push({
      n: 1,
      state: "passed",
      effectiveRole: structuredClone(expandedVerdict.stages[0]!.effectiveRole),
      launchId: null,
      conversationId: null,
      sessionId: null,
      agentPath: null,
      paneId: null,
      flowId: null,
      startedAt: null,
      completedAt: null,
      input: null,
      activatedBy: null,
      output: null,
      verdict: { status: "pass", findings: Array.from({ length: 51 }, () => "finding") },
      error: null,
    });
    await preservesRejectedRecord(expandedVerdict);
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("savePipelines rejects a malformed record instead of poisoning the registry", () => {
  const previous = process.env.LLV_STATE_DIR;
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipelines-save-guard-"));
  process.env.LLV_STATE_DIR = sandbox;
  try {
    const stages: PipelineStage[] = [
      { id: "build", kind: "run", prompt: "build", next: "verify", effectiveRole: { roleId: null, engine: "codex", model: "gpt-5.6-sol", effort: "medium", access: "read-write", promptScaffold: null } },
      { id: "verify", kind: "run", prompt: "verify", next: null, effectiveRole: { roleId: null, engine: "codex", model: "gpt-5.6-sol", effort: "medium", access: "read-write", promptScaffold: null } },
    ];
    const pipeline = buildPipeline({ id: "guard123", task: "task", project: "viewer", repoDir: "/repo", stages, srcPath: null, srcConversationId: null, now: "now" });
    pipeline.state = "closed"; // closed with a live cursor is exactly the poison shape
    pipeline.cursor = { stageId: "build", state: "running", input: null, activatedBy: null };
    expect(() => savePipelines([pipeline])).toThrow("malformed pipeline record");
    expect(loadPipelines()).toEqual([]);
    checkpointPipelineRollbackMirrorsForDemotion();
    expect(JSON.parse(fs.readFileSync(path.join(sandbox, "pipelines.json"), "utf8"))).toMatchObject({ pipelines: [] });
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

/* ── Schema v3 (#353): v2 migration, graph validation, stage bounds ────────── */

function sandboxed(run: (sandbox: string) => void): void {
  const previous = process.env.LLV_STATE_DIR;
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipelines-v3-"));
  process.env.LLV_STATE_DIR = sandbox;
  try {
    run(sandbox);
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

const v3Role = { roleId: null, engine: "codex", model: "gpt-5.6-sol", effort: "medium", access: "read-write", promptScaffold: null } as const;

function v3Stages(): PipelineStage[] {
  return [
    { id: "build", kind: "run", prompt: "build", next: "verify", effectiveRole: { ...v3Role } },
    { id: "verify", kind: "run", prompt: "verify", next: null, effectiveRole: { ...v3Role } },
  ];
}

test("current production records without verdict recovery metadata load and round-trip", () => {
  sandboxed((sandbox) => {
    const pipeline = buildPipeline({
      id: "premiss1",
      task: "task",
      project: "viewer",
      repoDir: "/repo",
      stages: v3Stages(),
      srcPath: null,
      srcConversationId: null,
      now: "2026-07-29T00:00:00.000Z",
    });
    pipeline.state = "needs_decision";
    pipeline.stateDetail = "stage completed without a valid final JSON verdict";
    pipeline.cursor = { stageId: "build", state: "running", input: null, activatedBy: null };
    pipeline.runs[0]!.attempts.push({
      n: 1,
      state: "needs_decision",
      effectiveRole: { ...v3Role },
      launchId: null,
      conversationId: null,
      sessionId: null,
      agentPath: "/codex/stage.jsonl",
      paneId: null,
      flowId: null,
      startedAt: "2026-07-29T00:00:00.000Z",
      completedAt: null,
      input: null,
      activatedBy: null,
      output: null,
      verdict: null,
      error: pipeline.stateDetail,
    });
    fs.writeFileSync(path.join(sandbox, "pipelines.json"), JSON.stringify({
      schemaVersion: PIPELINES_SCHEMA_VERSION,
      pipelines: [pipeline],
    }), "utf8");

    const loaded = loadPipelines();
    expect(loaded[0]!.runs[0]!.attempts[0]!.verdictRecovery).toBeUndefined();
    savePipelines(loaded);
    expect(loadPipelines()).toEqual(loaded);
  });
});

/* #1938: a needs_review record with its grants round-trips, a #1868 budget
   handoff recorded before reviewed heads existed still loads, and a malformed
   review record is refused. */
test("needs_review records, continue-review grants and pre-#1938 budget handoffs load and round-trip (#1938)", () => {
  sandboxed((sandbox) => {
    const build = (id: string) => {
      const record = buildPipeline({
        id, task: "task", project: "viewer", repoDir: "/repo", stages: v3Stages(),
        srcPath: null, srcConversationId: null, now: "2026-09-20T00:00:00.000Z",
      });
      record.stages[1]!.onFail = { to: "build", maxRounds: 1 };
      record.state = "running";
      record.cursor = { stageId: "build", state: "pending", input: null, activatedBy: null };
      return record;
    };
    const attempt = (n: number, state: "passed" | "failed", over: Record<string, unknown> = {}) => ({
      n, state, effectiveRole: { ...v3Role }, launchId: null, conversationId: null, sessionId: null, agentPath: null, paneId: null,
      flowId: null, startedAt: null, completedAt: "2026-09-20T00:00:00.000Z", input: null, activatedBy: null, output: null, verdict: null, error: null, ...over,
    });
    /* The old handoff: budgetSpent with no reviewedHead. */
    const legacy = build("review1938");
    legacy.runs[1]!.attempts.push(attempt(1, "failed", { budgetSpent: true, verdict: { status: "fail", findings: ["P1 x"] } }) as never);
    const parked = build("review1938b");
    parked.runs[1]!.attempts.push(attempt(1, "failed", { budgetSpent: true, reviewedHead: "1".repeat(40), verdict: { status: "fail", findings: ["P1 x"] } }) as never);
    parked.state = "needs_review";
    parked.cursor = null;
    parked.reviewPending = {
      stageId: "verify", attempt: 1, fixStageId: "build", fixAttempt: 1,
      reviewedHead: "1".repeat(40), currentHead: "2".repeat(40), verdict: "fail", findings: 1, at: "2026-09-20T00:00:00.000Z",
    };
    parked.reviewGrants = [{
      clientRequestId: "grant", expectedRevision: "0".repeat(64), stageId: "verify", rounds: 2,
      reviewedHead: null, currentHead: "2".repeat(40), actor: { kind: "operator" }, at: "2026-09-20T00:00:00.000Z",
    }];
    fs.writeFileSync(path.join(sandbox, "pipelines.json"), JSON.stringify({ schemaVersion: PIPELINES_SCHEMA_VERSION, pipelines: [legacy, parked] }), "utf8");
    const loaded = loadPipelines();
    expect(loaded.map((record) => record.state)).toEqual(["running", "needs_review"]);
    expect(loaded[0]!.runs[1]!.attempts[0]!.reviewedHead).toBeUndefined();
    savePipelines(loaded);
    expect(loadPipelines()).toEqual(loaded);

    const malformed = structuredClone(parked);
    malformed.reviewGrants![0]!.rounds = 0;
    expect(() => savePipelines([malformed])).toThrow();
  });
});

test("a settled legacy terminal reap protects the attempts it already inspected", () => {
  sandboxed((sandbox) => {
    const pipeline = buildPipeline({
      id: "oldreap1",
      task: "task",
      project: "viewer",
      repoDir: "/repo",
      stages: v3Stages(),
      srcPath: null,
      srcConversationId: null,
      now: "2026-07-31T00:00:00.000Z",
    });
    pipeline.state = "completed";
    pipeline.cursor = null;
    pipeline.closedAt = "2026-07-31T00:20:00.000Z";
    pipeline.runs[0]!.attempts.push({
      n: 1,
      state: "passed",
      effectiveRole: { ...v3Role },
      launchId: "launch-old-reap",
      conversationId: "conversation_old_reap",
      sessionId: "session-old-reap",
      agentPath: "/codex/old-reap.jsonl",
      paneId: null,
      flowId: null,
      startedAt: "2026-07-31T00:00:00.000Z",
      completedAt: "2026-07-31T00:10:00.000Z",
      input: null,
      activatedBy: null,
      output: "done",
      verdict: { status: "pass" },
      error: null,
    });
    const legacy = JSON.parse(JSON.stringify(pipeline)) as Record<string, unknown>;
    legacy.terminalReap = {
      rounds: 1,
      stopped: 1,
      lastAt: "2026-07-31T00:20:00.000Z",
      settledAt: "2026-07-31T00:20:00.000Z",
    };
    fs.writeFileSync(path.join(sandbox, "pipelines.json"), JSON.stringify({
      schemaVersion: PIPELINES_SCHEMA_VERSION,
      pipelines: [legacy],
    }), "utf8");

    expect(loadPipelines()[0]!.terminalReap?.settledAttempts).toEqual(["build:1"]);
  });
});

test("a v2 registry migrates in memory preserving all attempt history (#353)", () => {
  sandboxed((sandbox) => {
    const pipeline = buildPipeline({ id: "mig00001", task: "task", project: "viewer", repoDir: "/repo", stages: v3Stages(), srcPath: null, srcConversationId: null, now: "now" });
    pipeline.state = "running";
    pipeline.baseBranch = "main";
    pipeline.baseRef = "48c739bbcc87b3244aee7fb0e2d1b3f8e312548f";
    pipeline.lastPassedCommit = pipeline.baseRef;
    const attempt = {
      n: 1, state: "passed", effectiveRole: { ...v3Role }, launchId: "l1", conversationId: "conversation_1",
      sessionId: "s1", agentPath: "/codex/a.jsonl", paneId: null, flowId: null, startedAt: "t0", completedAt: "t1",
      output: "built it", verdict: { status: "pass", confidence: 0.9 }, error: null,
    };
    /* Write the registry in the exact v2 shape: no onFail, no cursor/attempt
       relay fields, plus a zero-stage draft shell. */
    const v2Pipeline = JSON.parse(JSON.stringify(pipeline)) as Record<string, unknown>;
    for (const stage of (v2Pipeline.stages as Record<string, unknown>[])) delete stage.onFail;
    (v2Pipeline.runs as { attempts: unknown[] }[])[0]!.attempts = [attempt];
    v2Pipeline.cursor = { stageId: "verify", state: "pending", input: null, activatedBy: null };
    const shell = JSON.parse(JSON.stringify(buildPipeline({ id: "mig00002", task: "shell", project: "viewer", repoDir: "/repo", stages: [], srcPath: null, srcConversationId: null, now: "now", state: "draft" }))) as Record<string, unknown>;
    shell.baseBranch = ""; shell.baseRef = ""; shell.lastPassedCommit = "";
    fs.writeFileSync(path.join(sandbox, "pipelines.json"), JSON.stringify({ schemaVersion: 2, pipelines: [v2Pipeline, shell] }), "utf8");

    const loaded = loadPipelines();
    expect(loaded).toHaveLength(2);
    /* Every historical attempt field survives; the new fields are truthful nulls. */
    expect(loaded[0]!.runs[0]!.attempts[0]).toEqual({ ...attempt, expectedReviewHeadSha: null, reviewHeadSha: null, input: null, activatedBy: null } as never);
    expect(loaded[0]!.stages.every((stage) => stage.onFail === null)).toBe(true);
    expect(loaded[0]!.cursor).toEqual({ stageId: "verify", state: "pending", input: null, activatedBy: null });
    /* The empty draft shell is seeded with the default implement action. */
    expect(loaded[1]!.stages).toHaveLength(1);
    expect(loaded[1]!.stages[0]).toMatchObject({ kind: "run", prompt: "{{task}}", next: null, onFail: null });
    expect(loaded[1]!.cursor).toMatchObject({ stageId: loaded[1]!.stages[0]!.id, state: "pending" });
    /* Importing is read-only for the rollback file; demotion checkpoints it. */
    expect(JSON.parse(fs.readFileSync(path.join(sandbox, "pipelines.json"), "utf8")).schemaVersion).toBe(2);
    savePipelines(loaded);
    checkpointPipelineRollbackMirrorsForDemotion();
    expect(JSON.parse(fs.readFileSync(path.join(sandbox, "pipelines.json"), "utf8")).schemaVersion).toBe(PIPELINES_SCHEMA_VERSION);
    expect(loadPipelines()).toEqual(loaded);
  });
});

test("a legacy registry loads pipelines with an empty durable task binding", () => {
  sandboxed((sandbox) => {
    const pipeline = buildPipeline({
      id: "legacy01",
      task: "legacy task",
      project: "viewer",
      repoDir: "/repo",
      stages: v3Stages(),
      srcPath: null,
      srcConversationId: null,
      now: "now",
    });
    const legacy = JSON.parse(JSON.stringify(pipeline)) as Record<string, unknown>;
    delete legacy.taskIds;
    fs.writeFileSync(path.join(sandbox, "pipelines.json"), JSON.stringify({
      schemaVersion: 3,
      pipelines: [legacy],
    }), "utf8");

    const loaded = loadPipelines();

    expect((loaded[0] as Pipeline & { taskIds: string[] }).taskIds).toEqual([]);
    savePipelines(loaded);
    checkpointPipelineRollbackMirrorsForDemotion();
    expect(JSON.parse(fs.readFileSync(path.join(sandbox, "pipelines.json"), "utf8")).pipelines[0].taskIds).toEqual([]);

    fs.writeFileSync(path.join(sandbox, "pipelines.json"), JSON.stringify({
      schemaVersion: PIPELINES_SCHEMA_VERSION,
      pipelines: [legacy],
    }), "utf8");
    expect(loadPipelines()).toEqual(loaded);
  });
});

test("a v4 review-loop fail edge migrates without poisoning the pipeline registry", () => {
  sandboxed((sandbox) => {
    expect(PIPELINES_SCHEMA_VERSION).toBeGreaterThan(4);
    const pipeline = buildPipeline({
      id: "reviewv4",
      task: "legacy review edge",
      project: "viewer",
      repoDir: "/repo",
      stages: [
        { id: "build", kind: "run", prompt: "build", next: "review", effectiveRole: { ...v3Role } },
        { id: "review", kind: "review-loop", prompt: "review", next: null, onFail: { to: "build", maxRounds: 3 }, effectiveRole: { ...v3Role, access: "read-only" } },
      ],
      srcPath: null,
      srcConversationId: null,
      now: "2026-08-05T20:47:07.961Z",
    });
    fs.writeFileSync(path.join(sandbox, "pipelines.json"), JSON.stringify({
      schemaVersion: 4,
      pipelines: [pipeline],
    }), "utf8");

    const loaded = loadPipelines();
    expect(loaded[0]!.stages.find((stage) => stage.id === "review")!.onFail).toBeNull();

    const beforeWrite = JSON.parse(fs.readFileSync(path.join(sandbox, "pipelines.json"), "utf8"));
    expect(beforeWrite).toMatchObject({
      schemaVersion: 4,
      pipelines: [{ stages: [{ id: "build" }, { id: "review", onFail: { to: "build", maxRounds: 3 } }] }],
    });

    savePipelines(loaded);
    checkpointPipelineRollbackMirrorsForDemotion();
    expect(JSON.parse(fs.readFileSync(path.join(sandbox, "pipelines.json"), "utf8"))).toMatchObject({
      schemaVersion: PIPELINES_SCHEMA_VERSION,
      pipelines: [{ stages: [{ id: "build" }, { id: "review", onFail: null }] }],
    });
  });
});

test("v3 validation: acyclic pass edges, valid fail edges, 1–8 stage bounds (#353)", () => {
  sandboxed(() => {
    /* A one-stage non-draft pipeline is the minimum graph. */
    const single = buildPipeline({ id: "one00001", task: "task", project: "viewer", repoDir: "/repo", stages: [
      { id: "implement", kind: "run", prompt: "{{task}}", next: null, effectiveRole: { ...v3Role } },
    ], srcPath: null, srcConversationId: null, now: "now" });
    expect(() => savePipelines([single])).not.toThrow();

    /* Direct links + fail-edge cycles are legal: build → verify with verify
       failing back to build. */
    const cyclic = buildPipeline({ id: "cyc00001", task: "task", project: "viewer", repoDir: "/repo", stages: v3Stages(), srcPath: null, srcConversationId: null, now: "now" });
    cyclic.stages[1]!.onFail = { to: "build", maxRounds: 3 };
    expect(() => savePipelines([cyclic])).not.toThrow();

    /* A pass-edge cycle is rejected. */
    const passCycle = buildPipeline({ id: "bad00001", task: "task", project: "viewer", repoDir: "/repo", stages: v3Stages(), srcPath: null, srcConversationId: null, now: "now" });
    passCycle.stages[1]!.next = "build";
    expect(() => savePipelines([passCycle])).toThrow("malformed pipeline record");

    /* A fail edge to a missing stage or with an out-of-bounds budget is rejected. */
    const badTarget = buildPipeline({ id: "bad00002", task: "task", project: "viewer", repoDir: "/repo", stages: v3Stages(), srcPath: null, srcConversationId: null, now: "now" });
    badTarget.stages[0]!.onFail = { to: "missing", maxRounds: 3 };
    expect(() => savePipelines([badTarget])).toThrow("malformed pipeline record");
    const badBudget = buildPipeline({ id: "bad00003", task: "task", project: "viewer", repoDir: "/repo", stages: v3Stages(), srcPath: null, srcConversationId: null, now: "now" });
    badBudget.stages[0]!.onFail = { to: "verify", maxRounds: 10 };
    expect(() => savePipelines([badBudget])).toThrow("malformed pipeline record");

    /* 8 stages fit; 9 do not. */
    const wide = (count: number) => Array.from({ length: count }, (_, index) => ({
      id: `s${index}`, kind: "run" as const, prompt: "p", next: index + 1 < count ? `s${index + 1}` : null, effectiveRole: { ...v3Role },
    }));
    expect(() => savePipelines([buildPipeline({ id: "wide0008", task: "task", project: "viewer", repoDir: "/repo", stages: wide(8), srcPath: null, srcConversationId: null, now: "now" })])).not.toThrow();
    expect(() => savePipelines([buildPipeline({ id: "wide0009", task: "task", project: "viewer", repoDir: "/repo", stages: wide(9), srcPath: null, srcConversationId: null, now: "now" })])).toThrow("malformed pipeline record");

    /* A legacy review-loop no run reaches is still decoded (retire-flows §3):
       the store never drops a stored definition; every edit and start refuse it. */
    const orphanReview = buildPipeline({ id: "bad00004", task: "task", project: "viewer", repoDir: "/repo", stages: [
      { id: "review", kind: "review-loop", prompt: "review", next: null, effectiveRole: { ...v3Role, access: "read-only" } },
      { id: "build", kind: "run", prompt: "build", next: null, effectiveRole: { ...v3Role } },
    ], srcPath: null, srcConversationId: null, now: "now" });
    expect(() => savePipelines([orphanReview])).not.toThrow();
    expect(pipelineGraphError(orphanReview.stages)).toContain("review-loop stage review is unreachable");

    /* Review verdict recovery belongs to the bound flow, so a persisted
       review-loop fail edge is rejected before it can become unreachable. */
    const reviewFailEdge = buildPipeline({ id: "bad00005", task: "task", project: "viewer", repoDir: "/repo", stages: [
      { id: "build", kind: "run", prompt: "build", next: "review", effectiveRole: { ...v3Role } },
      { id: "review", kind: "review-loop", prompt: "review", next: null, onFail: { to: "build", maxRounds: 3 }, effectiveRole: { ...v3Role, access: "read-only" } },
    ], srcPath: null, srcConversationId: null, now: "now" });
    expect(() => savePipelines([reviewFailEdge])).toThrow("malformed pipeline record");
  });
});

test("an unconfirmed host record survives a round trip and rejects a malformed one (#670)", () => {
  const previous = process.env.LLV_STATE_DIR;
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipelines-unconfirmed-"));
  process.env.LLV_STATE_DIR = sandbox;
  try {
    const pipeline = buildPipeline({
      id: "abcdef13",
      task: "task",
      taskIds: [],
      project: "viewer",
      repoDir: "/repo",
      stages: [{ id: "build", kind: "run" as const, role: { roleId: "builder" as const }, engine: "codex" as const, model: "gpt-5.6-sol", effort: "medium", access: "read-write" as const, prompt: "build", next: null, effectiveRole: { roleId: "builder" as const, engine: "codex" as const, model: "gpt-5.6-sol", effort: "medium", access: "read-write" as const, promptScaffold: "builder" } }],
      srcPath: null,
      srcConversationId: "conversation_creator",
      now: "now",
    });
    pipeline.state = "closed";
    pipeline.cursor = null;
    pipeline.closedAt = "2026-07-25T00:00:00.000Z";
    pipeline.hiddenAt = null;
    pipeline.unconfirmedHosts = [{
      stageId: "build",
      attempt: 1,
      conversationId: "conversation_build",
      agentPath: null,
      paneId: null,
      operationId: "kill-op-1",
      detail: "kill accepted as queued but termination was not confirmed",
      at: "2026-07-25T00:00:00.000Z",
    }];
    savePipelines([pipeline]);

    expect(loadPipelines()[0]!.unconfirmedHosts).toEqual(pipeline.unconfirmedHosts);

    /* An empty list normalizes away, so a settled lane carries no marker. */
    savePipelines([{ ...pipeline, unconfirmedHosts: [] }]);
    expect(loadPipelines()[0]!.unconfirmedHosts).toBeUndefined();

    expect(() => savePipelines([{
      ...pipeline,
      unconfirmedHosts: [{ stageId: "build", attempt: "one" } as never],
    }])).toThrow();
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
  }
});

test("settled pipelines archive out of the hot registry and stay readable", async () => {
  const previous = process.env.LLV_STATE_DIR;
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipelines-archive-"));
  process.env.LLV_STATE_DIR = sandbox;
  try {
    const stages: PipelineStage[] = [
      { id: "build", kind: "run", prompt: "build", next: null, effectiveRole: { roleId: null, engine: "codex", model: "gpt-5.6-sol", effort: "medium", access: "read-write", promptScaffold: null } },
    ];
    const record = (id: string, overrides: Partial<Pipeline>): Pipeline => ({
      ...buildPipeline({ id, task: `task ${id}`, project: "viewer", repoDir: "/repo", stages, srcPath: null, srcConversationId: null, now: "2026-07-01T00:00:00.000Z" }),
      ...overrides,
    });
    const nowMs = Date.parse("2026-08-05T12:00:00.000Z");
    const oldClosed = record("aaaa0001", { state: "closed", closedAt: "2026-07-10T00:00:00.000Z", cursor: null });
    const freshClosed = record("aaaa0002", { state: "closed", closedAt: "2026-08-05T00:00:00.000Z", cursor: null });
    const hiddenDraft = record("aaaa0003", { state: "draft", hiddenAt: "2026-07-15T00:00:00.000Z" });
    const running = record("aaaa0004", { state: "running" });
    savePipelines([oldClosed, freshClosed, hiddenDraft, running]);

    const archiveRevision = archivedPipelinesRevision();
    expect(await archiveSettledPipelines(nowMs)).toBe(2);
    expect(archivedPipelinesRevision()).toBeGreaterThan(archiveRevision);
    const settledRevision = archivedPipelinesRevision();
    const hotIds = loadPipelines().map((pipeline) => pipeline.id).sort();
    expect(hotIds).toEqual(["aaaa0002", "aaaa0004"]);
    const archivedIds = loadArchivedPipelines().map((pipeline) => pipeline.id).sort();
    expect(archivedIds).toEqual(["aaaa0001", "aaaa0003"]);
    expect(loadArchivedPipelinesForOwnership(["aaaa0003", "missing", "aaaa0003"]).map(pipeline => pipeline.id)).toEqual(["aaaa0003"]);

    /* By-id reads still resolve archived records; re-sweeping is idempotent. */
    expect(findPipelineRecord("aaaa0001")?.task).toBe("task aaaa0001");
    expect(findPipelineRecord("aaaa0004")?.state).toBe("running");
    expect(findPipelineRecord("missing0")).toBeNull();
    expect(await archiveSettledPipelines(nowMs)).toBe(0);
    expect(archivedPipelinesRevision()).toBe(settledRevision);
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("a completed lane waiting to finish its marked task stays hot past the archive age", async () => isolatedDelivery(async () => {
  const pipeline = buildPipeline({
    id: "marked-waiting", task: "Finish the shared task", project: "fixture", repoDir: "/repo",
    stages: [{ id: "build", kind: "run", prompt: "build", next: null,
      effectiveRole: { roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null } }],
    srcPath: null, srcConversationId: null, now: "2026-07-01T00:00:00.000Z",
  });
  pipeline.state = "completed";
  pipeline.closedAt = "2026-07-02T00:00:00.000Z";
  pipeline.cursor = null;
  pipeline.taskIds = ["task-shared"];
  pipeline.finishesTaskIds = ["task-shared"];
  pipeline.taskFinishWaits = [{ taskId: "task-shared", since: pipeline.closedAt, open: ["other-lane"] }];
  savePipelines([pipeline]);

  expect(await archiveSettledPipelines(Date.parse("2026-07-10T00:00:00.000Z"))).toBe(0);
  expect(loadPipelines().map((row) => row.id)).toEqual([pipeline.id]);
  expect(loadArchivedPipelines()).toEqual([]);

  // Every linked mark needs a receipt, including when only one task has settled.
  pipeline.taskIds.push("task-second");
  pipeline.finishesTaskIds.push("task-second", "task-unlinked");
  pipeline.taskFinishes = [{ taskId: "task-shared", at: "2026-07-09T00:00:00.000Z", outcome: "moved" }];
  savePipelines([pipeline]);
  expect(await archiveSettledPipelines(Date.parse("2026-07-10T00:00:00.000Z"))).toBe(0);
  pipeline.taskFinishes.push({ taskId: "task-second", at: "2026-07-09T00:00:00.000Z", outcome: "already-done" });
  savePipelines([pipeline]);
  expect(await archiveSettledPipelines(Date.parse("2026-07-10T00:00:00.000Z"))).toBe(1);
  expect(loadPipelines()).toEqual([]);
  expect(findPipelineRecord(pipeline.id)?.taskFinishes).toEqual(pipeline.taskFinishes);

  // A cancelled lane cannot finish tasks; its marks must not prevent archival.
  const cancelled = deliveryFixture("marked-cancelled");
  cancelled.state = "closed";
  cancelled.closedAt = pipeline.closedAt;
  cancelled.cursor = null;
  cancelled.taskIds = ["task-shared"];
  cancelled.finishesTaskIds = ["task-shared"];
  savePipelines([cancelled]);
  expect(await archiveSettledPipelines(Date.parse("2026-07-10T00:00:00.000Z"))).toBe(1);
  expect(loadPipelines()).toEqual([]);
}));

test("pipeline archival rolls back failures and publishes one cross-collection snapshot", async () => {
  const previous = process.env.LLV_STATE_DIR;
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-pipelines-archive-atomic-"));
  process.env.LLV_STATE_DIR = sandbox;
  try {
    const stages: PipelineStage[] = [{
      id: "build",
      kind: "run",
      "prompt": "build",
      next: null,
      effectiveRole: { roleId: null, engine: "codex", model: "gpt-5.6-sol", effort: "medium", access: "read-write", promptScaffold: null },
    }];
    const settled = buildPipeline({ id: "atomic01", task: "atomic", project: "viewer", repoDir: "/repo", stages, srcPath: null, srcConversationId: null, now: "2026-07-01T00:00:00.000Z" });
    settled.state = "closed";
    settled.closedAt = "2026-07-02T00:00:00.000Z";
    settled.cursor = null;
    savePipelines([settled]);
    const now = "2026-08-05T12:00:00.000Z";
    await expect(archiveSettledPipelines(Date.parse(now), {
      beforeCommit: () => { throw new Error("injected archive failure"); },
    })).rejects.toThrow("injected archive failure");
    expect(loadPipelines().map((pipeline) => pipeline.id)).toEqual([settled.id]);
    expect(loadArchivedPipelines()).toEqual([]);

    const ready = path.join(sandbox, "archive-ready");
    const release = path.join(sandbox, "archive-release");
    const child = Bun.spawn({
      cmd: [process.execPath, ARCHIVE_CHILD, ready, release, now],
      cwd: process.cwd(),
      env: { ...process.env, LLV_STATE_DIR: sandbox },
      stdout: "pipe",
      stderr: "pipe",
    });
    await waitForFile(ready);
    expect(loadPipelines().map((pipeline) => pipeline.id)).toEqual([settled.id]);
    expect(loadArchivedPipelines()).toEqual([]);
    fs.writeFileSync(release, "release");
    const exit = await child.exited;
    if (exit !== 0) throw new Error(`archive child failed: ${await new Response(child.stderr).text()}`);
    expect(loadPipelines()).toEqual([]);
    expect(loadArchivedPipelines().map((pipeline) => pipeline.id)).toEqual([settled.id]);
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});


test.each(["pipelines", "pipelines_archive"])("startup strictly rereads %s despite warm caches and preserves corrupt rows", async (collection) => {
  const previous = process.env.LLV_STATE_DIR;
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-evidence-"));
  process.env.LLV_STATE_DIR = sandbox;
  let db: Database | undefined;
  try {
    const pipeline = buildPipeline({
      id: "aaaa0001", task: "startup evidence", project: "viewer", repoDir: "/repo",
      stages: [{ id: "build", kind: "run", prompt: "build", next: null, effectiveRole: { roleId: null, engine: "codex", model: "gpt-5.6-sol", effort: "medium", access: "read-write", promptScaffold: null } }],
      srcPath: null, srcConversationId: null, now: "2026-07-01T00:00:00.000Z",
    });
    pipeline.state = "closed";
    pipeline.closedAt = pipeline.createdAt;
    pipeline.cursor = null;
    savePipelines([pipeline]);
    if (collection === "pipelines_archive") await archiveSettledPipelines(Date.parse("2026-08-05T00:00:00.000Z"));
    expect(loadPipelinesForStartup()).toHaveLength(1);
    expect(loadPipelinesForRetirement()).toHaveLength(1);
    loadPipelines();
    db = new Database(path.join(sandbox, "state.sqlite"));
    const read = () => db!.query("SELECT value_json FROM state_rows WHERE collection=? AND row_key=?").get(collection, pipeline.id) as { value_json: string };
    const original = read().value_json;
    for (const corrupt of ["{broken", JSON.stringify({ ...pipeline, runs: null })]) {
      db.query("UPDATE state_rows SET value_json=? WHERE collection=? AND row_key=?").run(corrupt, collection, pipeline.id);
      if (corrupt === "{broken") expect(() => loadPipelinesForStartup()).toThrow();
      else expect(loadPipelinesForStartup()).toEqual([]);
      expect(() => loadPipelinesForRetirement()).toThrow();
      expect(read().value_json).toBe(corrupt);
      db.query("UPDATE state_rows SET value_json=? WHERE collection=? AND row_key=?").run(original, collection, pipeline.id);
      expect(loadPipelinesForStartup()).toHaveLength(1);
      expect(loadPipelinesForRetirement()).toHaveLength(1);
    }
    if (collection === "pipelines_archive") {
      db.query("UPDATE state_rows SET value_json=? WHERE collection=? AND row_key=?").run("{broken", collection, pipeline.id);
      expect(() => loadArchivedPipelines()).toThrow();
      expect(read().value_json).toBe("{broken");
    } else {
      db.query("INSERT INTO state_rows (collection,row_key,value_json,row_order,row_revision,controller_active) VALUES ('pipelines_archive',?,?,?,?,0)").run(pipeline.id, original, 0, 1);
      expect(() => loadPipelinesForStartup()).toThrow("contradictory identities");
      expect(read().value_json).toBe(original);
    }
  } finally {
    db?.close();
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});


test.each(["pipelines.json", "pipelines-archive.json"])("startup preserves malformed legacy %s evidence before migration", async (filename) => {
  const previous = process.env.LLV_STATE_DIR;
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "llv-startup-legacy-"));
  process.env.LLV_STATE_DIR = sandbox;
  const archive = path.join(sandbox, filename);
  try {
    expect(loadPipelinesForStartup()).toEqual([]); // ENOENT is valid empty evidence.
    for (const corrupt of ["null", "false", "[]", "{broken"]) {
      fs.writeFileSync(archive, corrupt);
      expect(await withPipelineStartupAdmission(async (available) => available)).toBeFalse();
      expect(fs.readFileSync(archive, "utf8")).toBe(corrupt);
      expect(fs.existsSync(path.join(sandbox, "state.sqlite"))).toBeFalse();
    }
    fs.renameSync(archive, `${archive}.saved`);
    fs.mkdirSync(archive); // A read error is not absence.
    expect(await withPipelineStartupAdmission(async (available) => available)).toBeFalse();
    expect(fs.statSync(archive).isDirectory()).toBeTrue();
    expect(fs.existsSync(path.join(sandbox, "state.sqlite"))).toBeFalse();
    fs.renameSync(archive, `${archive}.unreadable`);
    fs.writeFileSync(archive, JSON.stringify({ schemaVersion: PIPELINES_SCHEMA_VERSION, pipelines: [] }));
    expect(await withPipelineStartupAdmission(async (available) => available)).toBeTrue();
    expect(loadPipelinesForStartup()).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.LLV_STATE_DIR;
    else process.env.LLV_STATE_DIR = previous;
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});


test.each(["pipelines.json", "pipelines-archive.json"])("ordinary legacy %s reads retain null-as-empty compatibility", (filename) => {
  sandboxed((sandbox) => {
    fs.writeFileSync(path.join(sandbox, filename), "null");
    expect(() => loadPipelinesForStartup()).toThrow("must be an object");
    expect(filename === "pipelines.json" ? loadPipelines() : loadArchivedPipelines()).toEqual([]);
    expect(fs.readFileSync(path.join(sandbox, filename), "utf8")).toBe("null");
  });
});


test("pending close custody releases publication ownership and stays out of the archive", async () => isolatedDelivery(async () => {
  const owner = await createPipelineWithDelivery(deliveryFixture("close-custody-owner"), deliveryTarget);
  await withPipelineMutation(async (pipelines, persist) => {
    const record = pipelines.find((item) => item.id === owner.id)!;
    record.state = "closed";
    record.cursor = null;
    record.closedAt = "2026-07-02T00:00:00.000Z";
    record.closeTeardown = { id: "close-obligation", phase: "pending", waitingForActivation: false, acknowledgeHosts: false, flow: null };
    record.closeReport = { status: "pending", pending: [], stopped: [], alreadyStopped: [], unconfirmed: [], acknowledged: [],
      reviewers: [], stillRunning: [], notes: [], worktree: null };
    await persist([record]);
  });
  expect(pipelineDeliveryLookup({ ...deliveryTarget, active: true })).toBeNull();
  expect(findPipelineRecord(owner.id)!.delivery).toMatchObject({ active: false, publish: "disabled" });
  expect(await archiveSettledPipelines(Date.parse("2026-08-01T00:00:00Z"))).toBe(0);
  const borrowed = loadPipelines()[0]!;
  borrowed.closeTeardown!.waitingForActivation = true;
  borrowed.closeReport!.notes.push({ stageId: "build", attempt: 1, conversationId: null, agentPath: null, paneId: null, detail: "borrowed copy" });
  expect(loadPipelines()[0]!.closeTeardown!.waitingForActivation).toBeFalse();
  expect(loadPipelines()[0]!.closeReport!.notes).toEqual([]);
  await withPipelineMutation(async (pipelines, persist) => {
    const record = pipelines.find((item) => item.id === owner.id)!;
    record.closeTeardown!.phase = "settled";
    record.closeReport!.status = "settled";
    await persist([record]);
  });
  expect(pipelineDeliveryLookup({ ...deliveryTarget, active: true })).toBeNull();
  expect(await archiveSettledPipelines(Date.parse("2026-08-01T00:00:00Z"))).toBe(1);
  expect(findPipelineRecord(owner.id)?.closeReport?.status).toBe("settled");
}));

test("startup admission warns with its phase when one hold exceeds 100 ms", async () => isolatedDelivery(async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await withPipelineStartupAdmission(async (available) => {
      expect(available).toBe(true);
      await Bun.sleep(125);
    }, "fixture startup phase");
    const warning = warn.mock.calls.map(([message]) => String(message))
      .find(message => message.startsWith("[structured hosts] state lease exceeded budget "))!;
    expect(warning).toBeDefined();
    expect(warning).not.toMatch(/[\r\n]/);
    expect(JSON.parse(warning.slice("[structured hosts] state lease exceeded budget ".length))).toMatchObject({ pid: process.pid,
      role: process.env.LLV_STATE_OWNER ?? stateLockProcessKind(),
      phase: "fixture startup phase", collection: "pipelines", budgetMs: 100, heldMs: expect.any(Number) });
    const freshFields = JSON.parse(warning.slice("[structured hosts] state lease exceeded budget ".length)) as { heldMs: number };
    expect(freshFields.heldMs).toBeGreaterThanOrEqual(100);
  } finally { warn.mockRestore(); }
}));

test("stage store permits null inheritance and checks only explicit tier equality", async () => isolatedDelivery(() => {
  const pipeline = deliveryFixture("tier-store");
  const stage = pipeline.stages[0]!;
  stage.serviceTier = null;
  stage.effectiveRole.serviceTier = "ultrafast";
  stage.effectiveRole.serviceTierSource = "role-default";
  savePipelines([pipeline]);
  expect(loadPipelines()[0]?.stages[0]?.effectiveRole.serviceTier).toBe("ultrafast");
  stage.serviceTier = "priority";
  expect(() => savePipelines([pipeline])).toThrow();
  stage.effectiveRole.serviceTier = "priority";
  stage.effectiveRole.serviceTierSource = "explicit";
  savePipelines([pipeline]);
  expect(loadPipelines()[0]?.stages[0]?.serviceTier).toBe("priority");
}));

test("stored review budgets remain unchanged", async () => isolatedDelivery(() => {
  const record = deliveryFixture("stored-review-budget");
  record.stages[0]!.onFail = { to: "build", maxRounds: 5 };
  savePipelines([record]);
  expect(loadPipelines()[0]!.stages[0]!.onFail!.maxRounds).toBe(5);
}));

function providerStoreFixture(): Pipeline {
  const lane = deliveryFixture("recover1");
  lane.state = "running";
  lane.cursor!.state = "running";
  lane.runs[0]!.attempts.push({ n: 1, state: "running", effectiveRole: structuredClone(lane.stages[0]!.effectiveRole),
    launchId: null, conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null,
    startedAt: null, completedAt: null, input: null, activatedBy: null, output: null, verdict: null, error: null,
    providerWait: { condition: { kind: "transient", scope: null, resetLabel: null, label: "auth refresh race" },
      text: "retry in a minute", accountId: null, turnTs: 1, tries: 0,
      startedAt: "2026-10-02T10:00:00Z", resumeAt: "2026-10-02T10:01:00Z", resetsAt: null, failedAccounts: [] },
    providerRecoveries: [{ action: "wait", at: "2026-10-02T10:00:00Z",
      condition: { kind: "transient", scope: null, resetLabel: null, label: "auth refresh race" }, summary: "waiting" }],
  });
  return lane;
}

test("startup owner handoff deadlines round-trip and malformed deadlines are refused", async () => isolatedDelivery(() => {
  const lane = providerStoreFixture();
  const attempt = lane.runs[0]!.attempts[0]!;
  savePipelines([lane]);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.startupOwnerWait).toBeUndefined();
  const wait = { launchId: "launch-startup", deadline: "2026-10-23T12:10:00.000Z" };
  attempt.startupOwnerWait = wait;
  savePipelines([lane]);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.startupOwnerWait).toEqual(wait);
  for (const invalid of [null, [], {}, { ...wait, launchId: "" }, { ...wait, launchId: 1 },
    { ...wait, deadline: "invalid" }, { ...wait, deadline: 1 }]) {
    attempt.startupOwnerWait = invalid as never;
    expect(() => savePipelines([lane])).toThrow("malformed pipeline record");
    expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.startupOwnerWait).toEqual(wait);
  }
}));

test("suspension custody round-trips independently and rejects malformed stop evidence", async () => isolatedDelivery(() => {
  const lane = providerStoreFixture();
  const suspension = { reason: "account" as const, detail: "account left binding", requestedAt: "2026-10-15T00:00:00Z",
    stoppedAt: "2026-10-15T00:00:01Z", stopRevision: 2, operatorStoppedAt: "2026-10-15T00:00:02Z", retryRequestedAt: "2026-10-15T00:00:03Z" };
  lane.runs[0]!.attempts[0]!.suspension = suspension;
  savePipelines([lane]);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.suspension).toEqual(suspension);
  loadPipelines()[0]!.runs[0]!.attempts[0]!.suspension!.detail = "mutated read";
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.suspension!.detail).toBe(suspension.detail);
  for (const bad of [{}, { ...suspension, reason: "unknown" }, { ...suspension, stoppedAt: "invalid" },
    { ...suspension, requestedAt: null }, { ...suspension, operatorStoppedAt: 123 },
    { ...suspension, stopRevision: -1 }, { ...suspension, stopRevision: "1" },
    { ...suspension, retryRequestedAt: "invalid" }, { ...suspension, retryRequestedAt: null }]) {
    lane.runs[0]!.attempts[0]!.suspension = bad as never;
    expect(() => savePipelines([lane])).toThrow("malformed pipeline record");
  }
}));

test("account holds a relaunched attempt keeps round-trip independently and reject malformed entries (#3158)", async () => isolatedDelivery(() => {
  const lane = providerStoreFixture();
  const accountHolds = [{ accountId: "account-b", resetsAt: 1_792_000_000, observedAt: "2026-10-15T00:00:00Z" },
    { accountId: "account-c", resetsAt: null, observedAt: null }];
  lane.runs[0]!.attempts[0]!.accountHolds = accountHolds;
  savePipelines([lane]);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.accountHolds).toEqual(accountHolds);
  loadPipelines()[0]!.runs[0]!.attempts[0]!.accountHolds![0]!.resetsAt = 1;
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.accountHolds![0]!.resetsAt).toBe(1_792_000_000);
  for (const bad of [{}, [{}], [{ ...accountHolds[0], accountId: 7 }], [{ ...accountHolds[0], resetsAt: "soon" }]]) {
    lane.runs[0]!.attempts[0]!.accountHolds = bad as never;
    expect(() => savePipelines([lane])).toThrow("malformed pipeline record");
  }
}));

test("malformed provider waits and histories are rejected at the persistence boundary", async () => isolatedDelivery(() => {
  for (const bad of [{}, { condition: {} }, { ...providerStoreFixture().runs[0]!.attempts[0]!.providerWait, resumeAt: "invalid" },
    { ...providerStoreFixture().runs[0]!.attempts[0]!.providerWait, capacityProbes: -1 },
    { ...providerStoreFixture().runs[0]!.attempts[0]!.providerWait, stageRetry: {} },
    { ...providerStoreFixture().runs[0]!.attempts[0]!.providerWait, stageRetry: { controlGeneration: 1, detail: "retry" } }]) {
    const lane = providerStoreFixture();
    lane.runs[0]!.attempts[0]!.providerWait = bad as never;
    expect(() => savePipelines([lane])).toThrow("malformed pipeline record");
  }
  for (const bad of [{}, { tries: -1, startedAt: "2026-10-02T10:00:00Z" }, { tries: 1, startedAt: "invalid" },
    { tries: 1, startedAt: "2026-10-02T10:00:00Z", failedAccounts: [42] }]) {
    const lane = providerStoreFixture();
    lane.runs[0]!.attempts[0]!.providerRecoveryBudget = bad as never;
    expect(() => savePipelines([lane])).toThrow("malformed pipeline record");
  }
  const lane = providerStoreFixture();
  lane.runs[0]!.attempts[0]!.providerRecoveries = [{ action: "unknown" }] as never;
  expect(() => savePipelines([lane])).toThrow("malformed pipeline record");
}));

test("provider evidence timestamps accept finite fractional milliseconds and reject invalid values", async () => isolatedDelivery(() => {
  const lane = providerStoreFixture();
  const attempt = lane.runs[0]!.attempts[0]!;
  attempt.providerWait!.turnTs = 1_790_923_281_585.1626;
  attempt.usageLimitedAccounts = [{ accountId: "account-a", engine: "codex", resetsAt: null, limitedAt: attempt.providerWait!.turnTs }];
  savePipelines([lane]);
  expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.providerWait!.turnTs).toBe(attempt.providerWait!.turnTs);
  for (const value of [-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    attempt.providerWait!.turnTs = value;
    expect(() => savePipelines([lane])).toThrow("malformed pipeline record");
    attempt.providerWait!.turnTs = 1;
    attempt.usageLimitedAccounts![0]!.limitedAt = value;
    expect(() => savePipelines([lane])).toThrow("malformed pipeline record");
    attempt.usageLimitedAccounts![0]!.limitedAt = 1;
  }
}));

test("loaded provider recovery state does not alias the cached persisted record", async () => isolatedDelivery(() => {
  const lane = providerStoreFixture();
  lane.runs[0]!.attempts[0]!.providerRecoveryBudget = { tries: 2, startedAt: "2026-10-02T00:00:00Z", triedAccounts: ["account-a"], failedAccounts: ["account-c"] };
  lane.runs[0]!.attempts[0]!.providerWait!.capacityProbes = 1;
  lane.runs[0]!.attempts[0]!.providerWait!.stageRetry = { controlGeneration: null, detail: "automatic retry" };
  savePipelines([lane]);
  const first = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  first.providerWait!.condition.label = "mutated";
  first.providerWait!.failedAccounts!.push("account-other");
  first.providerRecoveryBudget!.tries = 3;
  first.providerRecoveryBudget!.triedAccounts!.push("account-b");
  first.providerRecoveryBudget!.failedAccounts!.push("account-d");
  first.providerWait!.capacityProbes = 2;
  first.providerWait!.stageRetry!.detail = "mutated";
  first.providerRecoveries![0]!.condition.label = "mutated";
  const second = loadPipelines()[0]!.runs[0]!.attempts[0]!;
  expect(second.providerWait!.condition.label).toBe("auth refresh race");
  expect(second.providerWait!.stageRetry!.detail).toBe("automatic retry");
  expect(second.providerWait!.failedAccounts).toEqual([]);
  expect(second.providerRecoveryBudget!.tries).toBe(2);
  expect(second.providerRecoveryBudget!.triedAccounts).toEqual(["account-a"]);
  expect(second.providerRecoveryBudget!.failedAccounts).toEqual(["account-c"]);
  expect(second.providerWait!.capacityProbes).toBe(1);
  expect(second.providerRecoveries![0]!.condition.label).toBe("auth refresh race");
}));

test("runtime-switch state survives store reopening and malformed targets are refused", async () => isolatedDelivery(async () => {
  const pipeline = deliveryFixture("runtime-switch-store");
  pipeline.state = "running";
  const seat = { engine: "codex" as const, model: "gpt-6.1-sol", effort: "high", serviceTier: null, accountId: "account-a" };
  const record = { id: "runtime-switch-store:build:1:1", seq: 1, requestedAt: "2026-10-02T10:00:00.000Z", actor: { kind: "operator" as const }, mode: "fork" as const, phase: "requested" as const, from: { ...seat, conversationId: "conversation_store", launchId: "launch-store", sessionId: "session-store", agentPath: "/sessions/store.jsonl" }, to: { ...seat, accountId: "account-b", accountPinned: false } };
  pipeline.runs[0]!.attempts.push({ n: 1, state: "running", effectiveRole: structuredClone(pipeline.stages[0]!.effectiveRole), launchId: "launch-store", conversationId: "conversation_store", sessionId: "session-store", agentPath: "/sessions/store.jsonl", paneId: null, flowId: null, startedAt: record.requestedAt, completedAt: null, input: "brief", activatedBy: null, output: null, verdict: null, error: null, runtimeSwitches: [record] });
  savePipelines([pipeline]); expect(loadPipelines()[0]?.runs[0]?.attempts[0]?.runtimeSwitches).toEqual([record]);
  const retryRecord: import("./types").PipelineRuntimeSwitch = { ...record, retry: {
    requestedAt: record.requestedAt, reason: "source host is gone", pendingReason: "waiting for source termination",
    operatorStoppedAt: record.requestedAt,
  } };
  pipeline.runs[0]!.attempts[0]!.runtimeSwitches = [retryRecord];
  savePipelines([pipeline]); expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches).toEqual([retryRecord]);
  for (const invalid of [{ requestedAt: "invalid" }, { completedAt: "invalid" }, { operatorStoppedAt: "invalid" },
    { reason: "x".repeat(2001) }, { pendingReason: 12 }]) {
    const malformed = structuredClone(pipeline);
    Object.assign(malformed.runs[0]!.attempts[0]!.runtimeSwitches![0]!.retry!, invalid);
    expect(() => savePipelines([malformed])).toThrow("malformed pipeline record");
  }
  pipeline.runs[0]!.attempts[0]!.runtimeSwitches = [record];
  record.to.model = 123 as never; expect(() => savePipelines([pipeline])).toThrow("malformed pipeline record"); expect(loadPipelines()[0]!.runs[0]!.attempts[0]!.runtimeSwitches![0]!.to.model).toBe("gpt-6.1-sol");
}));


test("archive moves use bounded transactions and never enumerate retained archive payloads", async () => isolatedDelivery(async () => {
  const make = (id: string) => {
    const row = deliveryFixture(id); row.state = "closed"; row.cursor = null;
    row.closedAt = "2026-07-02T00:00:00Z"; row.publication = "internal";
    return row;
  };
  savePipelines(Array.from({ length: 40 },(_,i) => make(`cold-page-${i}`)));
  let commits = 0;
  expect(await archiveSettledPipelines(Date.parse("2026-08-01T00:00:00Z"),{ beforeCommit: () => { commits++; } })).toBe(40);
  expect(commits).toBe(3);
  savePipelines([make("newly-settled")]);
  const parse = spyOn(JSON,"parse");
  try {
    expect(await archiveSettledPipelines(Date.parse("2026-08-01T00:00:00Z"))).toBe(1);
    expect(parse.mock.calls.filter(([value]) => typeof value === "string" && value.includes('"id":"cold-page-'))).toHaveLength(0);
  } finally { parse.mockRestore(); }
  expect(loadArchivedPipelines()).toHaveLength(41);
}));


test("a failed archive page retains its source rows and the next sweep completes without duplicates", async () => isolatedDelivery(async () => {
  const rows = Array.from({ length: 33 },(_,i) => {
    const row = deliveryFixture(`retry-page-${i}`); row.state = "closed"; row.cursor = null;
    row.closedAt = "2026-07-02T00:00:00Z"; row.publication = "internal"; return row;
  });
  savePipelines(rows);
  let page = 0;
  await expect(archiveSettledPipelines(Date.parse("2026-08-01T00:00:00Z"),{
    beforeCommit: () => { if (++page === 2) throw new Error("refused page"); },
  })).rejects.toThrow("refused page");
  expect(loadArchivedPipelines()).toHaveLength(16);
  expect(loadPipelines()).toHaveLength(17);
  expect(await archiveSettledPipelines(Date.parse("2026-08-01T00:00:00Z"))).toBe(17);
  expect(loadPipelines()).toEqual([]);
  expect(new Set(loadArchivedPipelines().map(row => row.id)).size).toBe(33);
}));


test("retained repair and rollback heads validate and survive independent store reads", async () => isolatedDelivery(async () => {
  const { pipelineCorpus } = await import("./fixtures/corpus");
  const { isStoredPipeline } = await import("./store");
  const lane = pipelineCorpus(2, 1)[1]!;
  const accepted = "a".repeat(40), head = "b".repeat(40);
  const repair: NonNullable<PipelineStageAttempt["publicationRepair"]> = {
    sha: accepted, baseSha: accepted, operationId: "refused-operation", stageId: "build", attempt: 1,
    refusedAt: "2026-10-11T04:02:00.000Z", messageTs: 0, detail: "hook refused", paths: [],
    cleanHead: { sha: accepted, branch: lane.branch, ignoredPaths: ["local-context.txt", "cache/"] },
    retainedHead: head,
    rollback: { index: head, tree: head, afterTree: accepted, tracked: ["file.txt"], untracked: [], head, phase: "restore" },
  };
  lane.runs[0]!.attempts[0]!.publicationRepair = repair;
  expect(isStoredPipeline(lane)).toBe(true);
  savePipelines([lane]);
  expect(loadPipelinesForStartup()[0]!.runs[0]!.attempts[0]!.publicationRepair).toEqual(repair);
  for (const invalid of [null, "HEAD", "", "../branch", "c".repeat(39)]) {
    const malformed = structuredClone(lane);
    Object.assign(malformed.runs[0]!.attempts[0]!.publicationRepair!.rollback!, { head: invalid });
    expect(isStoredPipeline(malformed)).toBe(false);
    const invalidRetained = structuredClone(lane);
    Object.assign(invalidRetained.runs[0]!.attempts[0]!.publicationRepair!, { retainedHead: invalid });
    expect(isStoredPipeline(invalidRetained)).toBe(false);
  }
  for (const invalid of [null, "cache/", ["../context"], ["/context"], [""], ["bad\0path"], [1]]) {
    const malformed = structuredClone(lane);
    Object.assign(malformed.runs[0]!.attempts[0]!.publicationRepair!.cleanHead!, { ignoredPaths: invalid });
    expect(isStoredPipeline(malformed)).toBe(false);
  }
  const legacy = structuredClone(lane);
  delete legacy.runs[0]!.attempts[0]!.publicationRepair!.retainedHead;
  delete legacy.runs[0]!.attempts[0]!.publicationRepair!.cleanHead!.ignoredPaths;
  delete legacy.runs[0]!.attempts[0]!.publicationRepair!.rollback!.head;
  expect(isStoredPipeline(legacy)).toBe(true);
}));

test("a published failed-stage head and a Cloud continuation survive storage and malformed ones are refused", async () => isolatedDelivery(async () => {
  const { pipelineCorpus } = await import("./fixtures/corpus");
  const { isStoredPipeline } = await import("./store");
  const lane = pipelineCorpus(2, 1)[1]!;
  const attempt = lane.runs[0]!.attempts[0]!;
  const accepted = "a".repeat(40), head = "b".repeat(40);
  const continuation = { sha: head, parentSha: accepted, at: "2026-12-21T10:00:00.000Z", by: "agent" as const, conversationId: "conversation_seat",
    parkedReason: "P1 — the work is unfinished",
    published: { sha: "d".repeat(40), parentSha: accepted, at: "2026-12-21T09:00:00.000Z", by: "operator" as const } };
  attempt.headContinuation = continuation;
  attempt.cloud = { phase: "reserved", environmentId: "env", branch: lane.branch, headSha: head,
    continuedFrom: { sha: head, parentSha: accepted, attempt: attempt.n },
    deadlineAt: "2026-12-21T11:00:00.000Z", nextPollAt: "2026-12-21T10:00:00.000Z", polls: 0, taskId: null, taskUrl: null, model: null };
  expect(isStoredPipeline(lane)).toBe(true);
  savePipelines([lane]);
  const stored = loadPipelinesForStartup()[0]!.runs[0]!.attempts[0]!;
  expect(stored.headContinuation).toEqual(continuation);
  expect(stored.cloud?.continuedFrom).toEqual({ sha: head, parentSha: accepted, attempt: attempt.n });
  const operator = structuredClone(lane);
  operator.runs[0]!.attempts[0]!.headContinuation = { sha: head, parentSha: accepted, at: continuation.at, by: "operator" };
  expect(isStoredPipeline(operator)).toBe(true);
  for (const invalid of [null, "head", { ...continuation, sha: "HEAD" }, { ...continuation, parentSha: "c".repeat(39) },
    { ...continuation, by: "system" }, { ...continuation, at: "later" }, { ...continuation, conversationId: 7 }, { ...continuation, parkedReason: 7 },
    { ...continuation, published: null }, { ...continuation, published: { ...continuation.published, sha: "HEAD" } },
    { ...continuation, published: continuation }]) {
    const malformed = structuredClone(lane);
    (malformed.runs[0]!.attempts[0]! as { headContinuation: unknown }).headContinuation = invalid;
    expect(isStoredPipeline(malformed)).toBe(false);
  }
  for (const invalid of [null, { sha: head, parentSha: accepted, attempt: 0 }, { sha: head, parentSha: "x", attempt: 1 },
    { sha: "c".repeat(40), parentSha: accepted, attempt: 1 }, { sha: head, parentSha: accepted }]) {
    const malformed = structuredClone(lane);
    (malformed.runs[0]!.attempts[0]!.cloud as { continuedFrom: unknown }).continuedFrom = invalid;
    expect(isStoredPipeline(malformed)).toBe(false);
  }
}));
