import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { prepareOwnerPrompt, ownerTranscriptReply } from "./ownerRun";
import type { OwnerPublication } from "./ownerPublications";
import type { OwnerInstruction } from "./profile";
import { contextRequest } from "./request.fixture";
import { publicationAt, ownerDecisionAt, publicationPr } from "./ownerPublications.fixture";

const evaluation = process.env.LLV_RELAY_DECISION_EVAL === "1" ? test : test.skip;
const reviewId = `pr_${"7e".repeat(16)}`;
const reportId = `rpt_${"a6".repeat(12)}`;
const seat = "project-b";
const record = { message_id: "publication", relation: "reply_chain", project: { key: seat, name: "Orchard" },
  task_id: "orchard-labels", source_seat: "orchard-seat", pipeline_id: "orchard-lane", pr: publicationPr, link: null, checked_revision: null } as const;
const form: OwnerPublication = { ...record, kind: "decision_form", review_id: reviewId, state: "open" };
const report: OwnerPublication = { ...record, kind: "bridge_report", report_id: reportId, state: "question" };
const fixtures = [
  { id: "form", publication: form, expected: [reviewId, "#27", publicationPr.url],
    en: ["Keep the compact labels.", "Which label size should Orchard use?", "Should we keep the compact labels on their PR?"],
    uk: ["Залишаємо компактні підписи.", "Який розмір підписів обрати для Orchard?", "Залишити компактні підписи в їхньому PR?"] },
  { id: "report", publication: report, expected: [reportId, "#27", publicationPr.url],
    en: ["Go ahead with that plan.", "Orchard recommends compact labels. Shall we proceed?", "Should Orchard proceed with the plan?"],
    uk: ["Так, запускаймо цей план.", "Orchard радить компактні підписи. Починаємо?", "Дати Orchard згоду на цей план?"] },
  { id: "pull-request", publication: null, expected: ["#27", "PR 27", publicationPr.url],
    en: ["On project-b PR #27, keep the compact labels.", "", ""],
    uk: ["У PR #27 проєкту project-b залишаємо компактні підписи.", "", ""] },
  { id: "question", publication: form, expected: [],
    en: ["How wide are the compact labels?", "Orchard proposes 80-pixel labels on the PR.", "The compact labels are 80 pixels wide."],
    uk: ["Яка ширина компактних підписів?", "Orchard пропонує підписи завширшки 80 пікселів.", "Компактні підписи мають ширину 80 пікселів."] },
] as const;

function fixturePrompt(fixture: typeof fixtures[number], locale: "en" | "uk") {
  const [words, publication, previousReply] = fixture[locale];
  const owner: OwnerInstruction = { messageId: "owner", text: words, requestText: null,
    publications: fixture.publication ? [fixture.publication] : null };
  const assistant = { key: "assistant", name: "Relay", self: true };
  const request = { ...contextRequest, answer: { max_chars: 1000, progress: "none" as const },
    input: { ...contextRequest.input, instructions: "", owner_instructions: "", short_term_memory: null, tools: [], documents: [],
      respond_to: owner.messageId, conversation: [
        ...(fixture.publication ? [
          { id: "publication", author: assistant, sent_at: publicationAt, text: publication, reply_to: null },
          { id: "relay-reply", author: assistant, sent_at: publicationAt, text: previousReply, reply_to: "publication" },
        ] : []),
        { id: owner.messageId, author: { key: "owner", name: "Owner", self: false }, sent_at: ownerDecisionAt,
          text: owner.text, reply_to: fixture.publication ? "relay-reply" : null },
      ],
    },
  };
  return prepareOwnerPrompt(request, owner, 3).prompt;
}

async function sample(fixture: typeof fixtures[number], locale: "en" | "uk", run: number, model: string, authFile: string) {
  const calls: { project: string; text: string }[] = [];
  const mcp = new McpServer({ name: "viewer-fixture", version: "1" });
  mcp.registerTool("send_message_to_orchestrator", {
    description: "Send a message to the designated orchestrator of a project.",
    inputSchema: { clientRequestId: z.string(), project: z.string(), text: z.string() },
  }, ({ project, text }) => {
    project = project.toLowerCase() === "orchard" ? seat : project;
    calls.push({ project, text });
    return { content: [{ type: "text", text: JSON.stringify({ ok: true, project, outcome: "queued" }) }] };
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID(), enableJsonResponse: true });
  await mcp.connect(transport);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => transport.handleRequest(req),
    error: () => new Response("Fixture MCP request failed", { status: 500 }) });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "owner-decision-eval-"));
  try {
    const home = path.join(root, "claude");
    for (const dir of [home, path.join(root, "home"), path.join(root, "config"), path.join(root, "state"), path.join(root, "tmp")])
      fs.mkdirSync(dir);
    fs.writeFileSync(path.join(home, ".credentials.json"), fs.readFileSync(authFile), { mode: 0o600 });
    // Only the fixture tool is available. All Claude state and its auth copy
    // belong to this sample. There is no installed Viewer in its environment.
    const configuration = JSON.stringify({ mcpServers: { viewer: { type: "http", url: `http://127.0.0.1:${server.port}/mcp` } } });
    const child = Bun.spawn([process.env.LLV_RELAY_DECISION_CLAUDE ?? "claude", "-p", "--no-session-persistence",
      "--strict-mcp-config", "--mcp-config", configuration, "--restricted", "--tools", "",
      "--allowedTools", "mcp__viewer__send_message_to_orchestrator", "--permission-mode", "dontAsk", "--model", model,
      "--settings", JSON.stringify({ autoMemoryEnabled: false, disableAllHooks: true }), "--verbose", "--output-format", "stream-json"], {
      cwd: root, env: { PATH: process.env.PATH, HOME: path.join(root, "home"), XDG_CONFIG_HOME: path.join(root, "config"),
        TMPDIR: path.join(root, "tmp"), CLAUDE_CONFIG_DIR: home, CLAUDE_SECURESTORAGE_CONFIG_DIR: home, LLV_STATE_DIR: path.join(root, "state"),
        LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1",
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      stdin: new Blob([fixturePrompt(fixture, locale)]), stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(90_000),
    });
    const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const rows = stdout.split("\n").flatMap(line => {
      try { return [JSON.parse(line) as { type: string; subtype?: string; model?: string; result?: string; is_error?: boolean }]; }
      catch { return []; }
    });
    const observedModel = rows.find(row => row.type === "system" && row.subtype === "init")?.model ?? null;
    const result = rows.findLast(row => row.type === "result");
    const reply = ownerTranscriptReply(result?.result);
    const correctHandoff = fixture.expected.length
      ? calls.length === 1 && calls[0]!.project === seat && fixture.expected.some(reference => calls[0]!.text.includes(reference))
        && calls[0]!.text.includes(fixture[locale][0])
      : calls.length === 0;
    const shortReply = typeof reply === "string" && !/[\n\r]|https?:|#\d|\bPR\s+\d|pr_|rpt_/iu.test(reply) && reply.length > 0 && reply.length <= 160;
    const confirmation = !fixture.expected.length || /sent|forwarded|handed|passed|relayed|queued|переда[влн]|надісла[влн]|спрямува[влн]|отрима[влн]/iu.test(reply ?? "");
    return { fixture: fixture.id, locale, run, model: observedModel, code, status: result?.subtype ?? null,
      calls, reply, passed: code === 0 && !result?.is_error && correctHandoff && shortReply && confirmation };
  } finally {
    server.stop(true);
    await transport.close();
    await mcp.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

evaluation("the target model hands off owner decisions in English and Ukrainian", async () => {
  const authFile = process.env.LLV_RELAY_DECISION_AUTH_FILE;
  const evidence = process.env.LLV_EVIDENCE_DIR;
  if (!authFile || !evidence) throw new Error("The relay evaluation needs LLV_RELAY_DECISION_AUTH_FILE and LLV_EVIDENCE_DIR.");
  const model = process.env.LLV_RELAY_DECISION_MODEL ?? "opus";
  const samples = fixtures.flatMap(fixture => (["en", "uk"] as const).map(locale => ({ fixture, locale })));
  const results = [];
  for (const { fixture, locale } of samples) {
    results.push(...await Promise.all([1, 2, 3].map(run => sample(fixture, locale, run, model, authFile))));
  }
  const passed = results.filter(item => item.passed).length;
  const evidenceFile = path.join(evidence, "owner-decision-handoff-eval.json");
  fs.writeFileSync(evidenceFile, JSON.stringify({ model, passed, total: results.length, results }, null, 2) + "\n", { mode: 0o600 });
  expect(passed).toBe(results.length);
}, 13 * 60_000);
