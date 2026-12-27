/** One file-scan generation over a registry and transcript catalog sized to a
    long-lived installation, run with each named checkout's own scan worker.
    See docs/perf/file-scan-catalog.md.

      build <fixture>                        write the transcripts and the registry
      normalized <fixture>                   load the registry as the complete snapshot does and size each collection
      run <fixture> <label>=<checkout>... [--runs N] [--out FILE]

    Every run starts from a fresh copy of the same built state, so each path
    and each round reads identical data. Name private TMPDIR, HOME and
    LLV_STATE_DIR; the fixture must be a child of TMPDIR. */
import { Database } from "bun:sqlite";
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { AgentRegistry, normalizeRegistry, type RegistryFile } from "../src/lib/agent/registry";
import { SqliteAgentRegistryStore } from "../src/lib/agent/sqliteRegistryStore";
import { FILE_SCAN_RSS_CAP_BYTES } from "../src/lib/maintenance/limits";
import { processTreeUsage, watchProcessMemory } from "../src/lib/maintenance/processUsage";

/* The shape of one installation's registry and transcript roots, read on
   2026-12-16: row counts and stored payload bytes per collection, hot rows
   from `registry_hot_rows`, cold rows from `registry_cold`, and transcript
   files under its Claude and Codex account roots. The fixture reproduces the
   four collections that hold 86 % of the hot bytes at their stored size. */
const SHAPE = {
  transcripts: 28_700,
  conversations: { hot: 6_307, cold: 28_054 },
  hotBytes: { deliveryOperationOwners: 158_470_876, receipts: 82_101_455, heldDeliveries: 18_780_828, conversations: 13_386_272 },
  hotRows: { deliveryOperationOwners: 19_546, receipts: 6_582, heldDeliveries: 16_741, entries: 5_496, memberships: 5_307 },
  coldRows: { deliveryOperationOwners: 53_812, receipts: 29_819, heldDeliveries: 47_744, entries: 27_161, memberships: 20_175 },
  liveHotBytesTotal: 316_173_170,
} as const;
const AT = "2026-12-01T00:00:00.000Z";
const SESSION_DAY = path.join("sessions", "2026", "12", "16");
const PAD = "Перевірка стану сесії: продовжити роботу над чергою. Check the queued work and report. ";

const [mode, fixtureArg, ...rest] = process.argv.slice(2);
if (!process.env.TMPDIR || !process.env.LLV_STATE_DIR || !fixtureArg) {
  throw new Error("usage: TMPDIR=… LLV_STATE_DIR=… bun scripts/benchmark-file-scan-catalog.ts build|normalized|run <fixture> …");
}
const scratch = path.resolve(process.env.TMPDIR);
const fixture = path.resolve(fixtureArg);
for (const [name, value] of [["fixture", fixture], ["LLV_STATE_DIR", path.resolve(process.env.LLV_STATE_DIR)]] as const) {
  const relative = path.relative(scratch, value);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) throw new Error(`${name} must be a child of TMPDIR`);
}
const stateDir = path.join(fixture, "state");
const registryFile = path.join(stateDir, "agent-registry.sqlite");
const codexHome = path.join(fixture, "codex");
const mib = (bytes: number) => Math.round(bytes / 1024 / 1024);
/** Imported only into an empty database; the stores below open built ones. */
const emptyRegistry = () => normalizeRegistry({ version: 2, entries: {}, receipts: {} });
function emit(value: unknown) { process.stdout.write(JSON.stringify(value) + "\n"); }

const sessionId = (index: number) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
const transcriptPath = (index: number) =>
  path.join(codexHome, SESSION_DAY, `rollout-2026-12-16T00-00-00-${sessionId(index)}.jsonl`);
/** Spread `total` over `slots` as evenly as whole numbers allow. */
const share = (total: number, slots: number, index: number) =>
  Math.floor(((index + 1) * total) / slots) - Math.floor((index * total) / slots);
/** Text of exactly `bytes` UTF-8 bytes, Ukrainian and English as operator messages are. */
const PAD_BYTES = Buffer.from(PAD.repeat(Math.ceil((256 * 1024) / Buffer.byteLength(PAD))));
function padding(bytes: number, salt: number): string {
  if (bytes <= 0) return "";
  const head = `${salt} `;
  let cut = Math.min(PAD_BYTES.length, Math.max(0, bytes - Buffer.byteLength(head)));
  while (cut > 0 && cut < PAD_BYTES.length && (PAD_BYTES[cut]! & 0xc0) === 0x80) cut--;
  const body = PAD_BYTES.subarray(0, cut).toString("utf8");
  return head + body + ".".repeat(Math.max(0, bytes - Buffer.byteLength(head) - Buffer.byteLength(body)));
}

function writeTranscripts() {
  const sessions = path.join(codexHome, SESSION_DAY);
  fs.mkdirSync(sessions, { recursive: true });
  const seeds = path.join(fixture, "seeds");
  fs.mkdirSync(seeds, { recursive: true });
  for (let index = 0; index < SHAPE.transcripts; index++) {
    // Hard links give distinct transcript paths without writing GiB of text.
    const group = Math.floor(index / 512);
    const seed = path.join(seeds, `seed-${group}.jsonl`);
    if (index % 512 === 0) {
      const rows = [
        { type: "session_meta", payload: { cwd: `/repo/fixture-${group % 24}` } },
        { type: "event_msg", payload: { type: "user_message", message: `Notebook ${group} ` + "x".repeat(48 * 1024) } },
      ];
      fs.writeFileSync(seed, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
      fs.utimesSync(seed, 1_765_000_000, 1_765_000_000);
    }
    fs.linkSync(seed, transcriptPath(index));
  }
}

/** One product-written, store-normalized row per collection, with tokens in
    place of the identifiers each clone replaces. */
function templates() {
  const seedRoot = path.join(fixture, "seed");
  fs.mkdirSync(seedRoot, { recursive: true });
  const seed = new AgentRegistry(path.join(seedRoot, "seed.json"), undefined, undefined, { sqliteMode: "off" });
  const conversation = seed.ensureConversation("codex", "/fixture/template.jsonl", null);
  const held = seed.holdDelivery(conversation.id, "template text", "fixture-template");
  const receipt = seed.beginSpawn("codex", "/repo/fixture", { title: "Fixture launch" });
  const source = seed.snapshot();
  seed.close();
  const conversationId = "conversation_fixture-zzconvzz" as RegistryFile["conversations"][string]["id"];
  const session = sessionId(0xfffffffff);
  const operationId = "operation-zzdelzz";
  const initial = normalizeRegistry({ version: 2, entries: {}, receipts: {} });
  initial.conversations[conversationId] = { ...structuredClone(source.conversations[conversation.id]!), id: conversationId, createdAt: AT, updatedAt: AT,
    generations: [{ ...structuredClone(source.conversations[conversation.id]!.generations[0]!), id: session, path: `/fixture/${session}.jsonl`, createdAt: AT }],
    turn: { state: "idle", source: "empty", terminalAt: null, observedAt: null } };
  initial.conversations[conversationId]!.generations[0]!.launchProfile.goal = { objective: "zzpadzz", status: "active", tokensUsed: null, timeUsedSeconds: null };
  initial.entries[`codex:${session}`] = { key: { engine: "codex", sessionId: session }, artifactPath: `/fixture/${session}.jsonl`, cwd: "/repo/fixture",
    accountId: null, status: "idle", host: null, claimEpoch: 0, claimOwner: null, pendingAction: null, updatedAt: AT } as RegistryFile["entries"][string];
  const heldTemplate = source.heldDeliveries[held.id]!;
  initial.heldDeliveries["delivery-zzdelzz"] = { ...structuredClone(heldTemplate), id: "delivery-zzdelzz", conversationId,
    runtimeConversationId: conversationId, clientMessageId: "message-zzdelzz", command: { ...heldTemplate.command, operationId },
    text: "zzpadzz", createdAt: AT };
  initial.deliveryOperationOwners[operationId] = { ...structuredClone(source.deliveryOperationOwners[heldTemplate.command.operationId]!),
    conversationId, runtimeConversationId: conversationId, deliveryId: "delivery-zzdelzz", clientMessageId: "message-zzdelzz",
    command: { ...heldTemplate.command, operationId }, evidenceText: "zzpadzz", createdAt: AT };
  initial.receipts["launch-zzconvzz"] = { ...structuredClone(source.receipts[receipt.launchId]!), launchId: "launch-zzconvzz", conversationId,
    clientAttemptId: "attempt-zzconvzz", key: { engine: "codex", sessionId: session }, createdAt: AT, state: "completed",
    launchDisplay: { prompt: "zzpadzz", echo: "fixture", images: 0 } };
  initial.memberships[conversationId] = [{ conversationId, kind: "pipeline", containerId: "lane-zzconvzz", role: "builder", slot: "build",
    stageId: "build", stageOrder: 0, round: 1, parentConversationId: null, createdAt: AT }];
  const filename = path.join(seedRoot, "template.sqlite");
  new SqliteAgentRegistryStore(filename, { initialSnapshot: initial, normalize: normalizeRegistry }).close();
  const db = new Database(filename, { readonly: true });
  try {
    const row = (collection: string) => {
      const stored = db.query<{ value_json: string }, [string]>("SELECT value_json FROM registry_rows WHERE collection=?").get(collection);
      if (!stored) throw new Error(`normalization dropped the ${collection} template`);
      return stored.value_json;
    };
    const result = {
      conversations: row("conversations"), entries: row("entries"), receipts: row("receipts"), memberships: row("memberships"),
      heldDeliveries: row("heldDeliveries"), deliveryOperationOwners: row("deliveryOperationOwners"), session,
    };
    for (const collection of ["conversations", "receipts", "heldDeliveries", "deliveryOperationOwners"] as const) {
      if (!result[collection].includes("zzpadzz")) throw new Error(`normalization dropped the padded field of ${collection}`);
    }
    return result;
  } finally { db.close(); }
}

function writeRegistry() {
  fs.mkdirSync(stateDir, { recursive: true });
  const template = templates();
  const total = SHAPE.conversations.hot + SHAPE.conversations.cold;
  const hotHeld = SHAPE.hotRows.heldDeliveries;
  const coldHeld = SHAPE.coldRows.heldDeliveries;
  const base = (collection: keyof typeof SHAPE.hotBytes, rows: number) => Math.floor(SHAPE.hotBytes[collection] / rows);
  /* Each padded row carries its share of the installation's stored bytes for
     its collection; the template's own fields are subtracted. */
  const templateBytes = (json: string) => Buffer.byteLength(json) - "zzpadzz".length;
  const pads = {
    conversations: base("conversations", SHAPE.conversations.hot) - templateBytes(template.conversations),
    receipts: base("receipts", SHAPE.conversations.hot) - templateBytes(template.receipts),
    heldDeliveries: base("heldDeliveries", hotHeld) - templateBytes(template.heldDeliveries),
    deliveryOperationOwners: base("deliveryOperationOwners", hotHeld) - templateBytes(template.deliveryOperationOwners),
  };
  new SqliteAgentRegistryStore(registryFile, { initialSnapshot: emptyRegistry, normalize: normalizeRegistry }).close();
  const db = new Database(registryFile);
  const insert = db.prepare<unknown, [string, string, string, number]>(
    "INSERT INTO registry_rows(collection,row_key,value_json,row_order) VALUES (?,?,?,?)");
  let order = 0;
  const put = (collection: string, json: string) => {
    const value = JSON.parse(json) as Record<string, unknown>;
    const key = collection === "entries" ? `codex:${(value.key as { sessionId: string }).sessionId}`
      : collection === "receipts" ? value.launchId as string
      : collection === "heldDeliveries" ? value.id as string
      : collection === "deliveryOperationOwners" ? (value.command as { operationId: string }).operationId
      : collection === "memberships" ? (value as unknown as Array<{ conversationId: string }>)[0]?.conversationId ?? ""
      : value.id as string;
    insert.run(collection, key, json, ++order);
  };
  const fill = (json: string, conversation: number, delivery: number | null, pad: number, salt: number) => {
    let text = json.replaceAll(`/fixture/${template.session}.jsonl`, transcriptPath(conversation))
      .replaceAll(template.session, sessionId(conversation))
      .replaceAll("zzconvzz", String(conversation));
    if (delivery !== null) text = text.replaceAll("zzdelzz", `${conversation}-${delivery}`);
    return text.replace("\"zzpadzz\"", () => JSON.stringify(padding(pad, salt)));
  };
  const variant = (json: string, change: (row: Record<string, unknown>) => void) => {
    const row = JSON.parse(json) as Record<string, unknown>;
    change(row);
    return JSON.stringify(row);
  };
  const coldEntry = variant(template.entries, row => { row.status = "dead"; });
  const coldHeldRow = variant(template.heldDeliveries, row => { row.state = "delivered"; row.deliveredAt = AT; });
  const coldOwner = variant(template.deliveryOperationOwners, row => {
    row.terminalState = "delivered"; row.terminalDisposition = "delivered"; row.settledAt = AT;
  });
  for (let start = 0; start < total; start += 1000) {
    db.transaction(() => {
      for (let index = start; index < Math.min(total, start + 1000); index++) {
        const hot = index < SHAPE.conversations.hot;
        put("conversations", fill(template.conversations, index, null, pads.conversations, index));
        put("entries", fill(hot ? template.entries : coldEntry, index, null, 0, index));
        put("receipts", fill(template.receipts, index, null, pads.receipts, index));
        if (index % 4 !== 3) put("memberships", fill(template.memberships, index, null, 0, index));
        const deliveries = hot ? share(hotHeld, SHAPE.conversations.hot, index)
          : share(coldHeld, SHAPE.conversations.cold, index - SHAPE.conversations.hot);
        for (let delivery = 0; delivery < deliveries; delivery++) {
          put("heldDeliveries", fill(hot ? template.heldDeliveries : coldHeldRow, index, delivery, pads.heldDeliveries, index * 8 + delivery));
          put("deliveryOperationOwners", fill(hot ? template.deliveryOperationOwners : coldOwner, index, delivery,
            pads.deliveryOperationOwners, index * 8 + delivery));
        }
      }
    })();
  }
  db.run("UPDATE registry_meta SET value=CAST(COALESCE(value,0) AS INTEGER)+1 WHERE key='revision'");
  db.close();
  // The product's own archive pass moves every settled row to cold storage.
  const store = new SqliteAgentRegistryStore(registryFile, { initialSnapshot: emptyRegistry, normalize: normalizeRegistry });
  try { while (store.archiveInactive(10_000)) { /* Archive the settled history. */ } } finally { store.close(); }
  fs.writeFileSync(path.join(stateDir, "agent-registry.backend.json"),
    JSON.stringify({ schemaVersion: 1, mode: "sqlite", sqliteFile: "agent-registry.sqlite", publishedAt: AT }));
}

function registryShape() {
  const db = new Database(registryFile, { readonly: true });
  try {
    const hot = db.query<{ collection: string; rows: number; bytes: number }, []>(
      "SELECT collection, count(*) AS rows, sum(octet_length(value_json)) AS bytes FROM registry_hot_rows GROUP BY collection ORDER BY collection").all();
    const cold = db.query<{ collection: string; rows: number }, []>(
      "SELECT collection, count(*) AS rows FROM registry_cold GROUP BY collection ORDER BY collection").all();
    return { hot, cold, hotBytes: hot.reduce((sum, row) => sum + row.bytes, 0), fileMiB: mib(fs.statSync(registryFile).size) };
  } finally { db.close(); }
}

/** Loads the registry as the complete read-only snapshot does and reports
    the bytes each collection's normalized rows serialize to. */
function normalizedShape() {
  const copy = path.join(scratch, `normalized-${process.pid}`);
  fs.cpSync(stateDir, copy, { recursive: true });
  try {
    const store = new SqliteAgentRegistryStore(path.join(copy, "agent-registry.sqlite"), { initialSnapshot: emptyRegistry, normalize: normalizeRegistry });
    try {
      const started = performance.now();
      const file = store.readOnlySnapshot().file as unknown as Record<string, unknown>;
      const loadMs = Math.round(performance.now() - started);
      const collections = Object.fromEntries(Object.entries(file).filter(([, value]) => value && typeof value === "object" && !Array.isArray(value))
        .map(([name, value]) => {
          let bytes = 0, rows = 0;
          for (const row of Object.values(value as Record<string, unknown>)) { rows++; bytes += Buffer.byteLength(JSON.stringify(row)); }
          return [name, { rows, bytes }];
        }).filter(([, value]) => (value as { rows: number }).rows > 0));
      return { loadMs, peakRssMiB: mib(process.resourceUsage().maxRSS * 1024), collections };
    } finally { store.close(); }
  } finally { fs.rmSync(copy, { recursive: true, force: true }); }
}

async function scanOnce(label: string, checkout: string, round: number) {
  const worker = path.join(checkout, "src", "lib", "fileScanner.worker.ts");
  if (!fs.existsSync(worker)) throw new Error(`${label}: no scan worker at ${worker}`);
  const run = fs.mkdtempSync(path.join(scratch, `scan-${label}-${round}-`));
  try {
    const home = path.join(run, "home");
    for (const directory of [home, path.join(run, "tmp")]) fs.mkdirSync(directory, { recursive: true });
    fs.cpSync(stateDir, path.join(run, "state"), { recursive: true });
    const stdout = path.join(run, "stdout.jsonl");
    const output = fs.openSync(stdout, "w");
    const started = performance.now();
    const env: Record<string, string | undefined> = {
      PATH: process.env.PATH, HOME: home, TMPDIR: path.join(run, "tmp"), XDG_CONFIG_HOME: path.join(home, "config"),
      XDG_DATA_HOME: path.join(home, "data"), XDG_CACHE_HOME: path.join(home, "cache"), XDG_STATE_HOME: path.join(home, "state"),
      LLV_STATE_DIR: path.join(run, "state"), LLV_CODEX_HOME: codexHome, LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1",
      ...(process.env.BUN_INSTALL_CACHE_DIR ? { BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR } : {}),
    };
    const child: ChildProcess = spawn(process.execPath, [worker], {
      cwd: checkout,
      env: env as NodeJS.ProcessEnv,
      stdio: ["pipe", output, "pipe"],
    });
    let stderr = "";
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4000); });
    child.stdin!.end(JSON.stringify({ type: "scan", resource: false, lockWaitMs: 60_000, options: { persist: false, persistIndex: false } }));
    let outcome = "complete";
    let highWater = 0;
    /* The production cap, sampler and interval. Production samples below its
       lease guardian; here the worker is the root, so it is counted too. */
    const watch = watchProcessMemory(child.pid!, FILE_SCAN_RSS_CAP_BYTES, () => { outcome = "memory-cap"; child.kill("SIGKILL"); },
      { sample: async pid => (await processTreeUsage(pid))?.rssBytes ?? null });
    const sampler = setInterval(() => {
      try {
        const kib = Number(/^VmHWM:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${child.pid}/status`, "utf8"))?.[1] ?? 0);
        highWater = Math.max(highWater, kib * 1024);
      } catch { /* exited */ }
    }, 50);
    const deadline = setTimeout(() => { outcome = "time-cap"; child.kill("SIGKILL"); }, 20 * 60_000);
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>(resolve => child.once("close", (c, s) => resolve([c, s])));
    const elapsedMs = Math.round(performance.now() - started);
    clearInterval(sampler); clearTimeout(deadline); watch.stop(); fs.closeSync(output);
    const lines = fs.readFileSync(stdout, "utf8").trim().split("\n").filter(Boolean);
    const last = lines.length ? JSON.parse(lines.at(-1)!) as { type: string; snapshot: { complete: boolean; conversationCatalog?: unknown[]; files: unknown[] } } : null;
    if (outcome === "complete" && (code !== 0 || last?.type !== "complete")) outcome = `exit-${signal ?? code}`;
    return {
      label, round, outcome, exit: code, signal, elapsedMs,
      peakRssMiB: mib(Math.max(highWater, watch.peak() ?? 0)), capMiB: mib(FILE_SCAN_RSS_CAP_BYTES),
      catalogConversations: last?.type === "complete" ? last.snapshot.conversationCatalog?.length ?? null : null,
      complete: last?.type === "complete" ? last.snapshot.complete : false,
      ...(outcome.startsWith("exit-") ? { stderrTail: stderr.slice(-800) } : {}),
    };
  } finally { fs.rmSync(run, { recursive: true, force: true }); }
}

if (mode === "build") {
  if (fs.existsSync(fixture)) throw new Error("the fixture exists; build a fresh one");
  const started = performance.now();
  writeTranscripts();
  writeRegistry();
  emit({ built: { transcripts: SHAPE.transcripts, ...registryShape(), seconds: Math.round((performance.now() - started) / 1000) },
    installation: SHAPE });
} else if (mode === "normalized") {
  emit({ stored: registryShape(), normalized: normalizedShape() });
} else if (mode === "run") {
  const runsIndex = rest.indexOf("--runs");
  const runs = runsIndex >= 0 ? Number(rest[runsIndex + 1]) : 2;
  const outIndex = rest.indexOf("--out");
  const out = outIndex >= 0 ? rest[outIndex + 1] : undefined;
  const checkouts = rest.filter((value, index) => value.includes("=") && rest[index - 1] !== "--out")
    .map(value => { const [label, checkout] = value.split("=", 2); return { label: label!, checkout: path.resolve(checkout!) }; });
  if (!checkouts.length || !Number.isSafeInteger(runs) || runs < 1) throw new Error("name <label>=<checkout> and --runs N");
  const results = [];
  // Alternate the paths so drift in machine load reaches each of them alike.
  for (let round = 1; round <= runs; round++) {
    for (const { label, checkout } of checkouts) {
      const result = { ...await scanOnce(label, checkout, round), loadavg: fs.readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).join(" ") };
      emit(result);
      results.push(result);
    }
  }
  if (out) fs.writeFileSync(out, JSON.stringify({ shape: registryShape(), transcripts: SHAPE.transcripts, results }, null, 2) + "\n");
} else {
  throw new Error(`unknown mode ${mode}`);
}
