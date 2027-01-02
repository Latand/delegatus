import fs from "node:fs";
import readline from "node:readline";
import { spawn } from "node:child_process";

if (process.argv.includes("--version")) {
  console.log(`codex-cli ${process.env.VOICE_STUB_VERSION ?? "0.162.1"}`);
  process.exit(0);
}

const root = process.env.VOICE_STUB_ROOT;
const mode = process.env.VOICE_STUB_MODE;
fs.writeFileSync(`${root}/pid`, String(process.pid));
fs.writeFileSync(`${root}/env`, JSON.stringify(Object.keys(process.env)));
const send = value => process.stdout.write(`${JSON.stringify(value)}\n`);
const note = (method, params) => send({ method, params });
const threadId = "voice_thread";
const readArgs = { project: null, statuses: null, openOnly: true, query: null, ids: null, cursor: null, limit: null, refresh: null };
let toolAnswered = () => {};
if (mode === "replay") {
  let consumed = 0;
  setInterval(() => {
    const file = `${root}/replay`;
    if (!fs.existsSync(file)) return;
    const text = fs.readFileSync(file, "utf8");
    // The test may still be appending the last row.
    const rows = text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean);
    for (const row of rows.slice(consumed)) send(JSON.parse(row));
    consumed = rows.length;
  }, 10);
}
readline.createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  fs.appendFileSync(`${root}/wire`, `${line}\n`);
  if (!message.method) { toolAnswered(message.id); return; }
  let result = {};
  if (message.method === "account/read") result = { account: { type: mode === "auth" ? "apiKey" : "chatgpt", planType: "pro", email: "withheld" }, requiresOpenaiAuth: true };
  // A test that drops no-windows gets a reading with no percentage window, as a workspace member's can be.
  if (message.method === "account/rateLimits/read") result = { rateLimits: { primary: fs.existsSync(`${root}/no-windows`) ? null : { usedPercent: mode === "limit" ? 100 : 10, resetsAt: 2000000000, windowDurationMins: 300 }, secondary: null, planType: "pro" } };
  if (message.method === "thread/start") result = { thread: { id: threadId } };
  if (message.method === "thread/realtime/stop" && mode?.startsWith("hangup-timeout")) {
    // Establish the inherited stdout before acknowledging stop: the Viewer
    // may close the lease as soon as it reads that reply.
    const holder = spawn(process.execPath, ["-e", `
      const fs = require("node:fs");
      const root = process.env.VOICE_STUB_ROOT;
      setInterval(() => { if (!fs.existsSync(root) || fs.existsSync(root + "/release-holder")) process.exit(0); }, 10);
      setTimeout(() => process.exit(0), 12000);
    `], { detached: true, stdio: ["ignore", "inherit", "inherit"] });
    holder.unref();
    fs.writeFileSync(`${root}/holder-pid`, String(holder.pid));
    if (message.id !== undefined) send({ id: message.id, result });
    // No closed notification: the provider must confirm process reaping.
    return;
  }
  if (message.id !== undefined) send({ id: message.id, result });
  if (message.method === "thread/realtime/start") {
    fs.writeFileSync(`${root}/ack`, "ready");
    if (mode === "error" || mode === "limit") note("thread/realtime/error", { threadId, message: "exceeded retry limit, last status: 429 Too Many Requests" });
    else {
      const timer = setInterval(() => {
        if (!fs.existsSync(`${root}/sdp`)) return;
        clearInterval(timer);
        note("thread/realtime/started", { threadId });
        const answer = { method: "thread/realtime/sdp", params: { threadId, sdp: "v=0\r\nanswer\r\n" } };
        if (mode === "sdp-error") process.stdout.write(`${JSON.stringify(answer)}\n${JSON.stringify({ method: "thread/realtime/error", params: { threadId, message: "connection failed" } })}\n`);
        else send(answer);
        // Notifications a test drops as notify-<n>.json reach the call in name order, each once.
        const relay = setInterval(() => {
          if (!fs.existsSync(root) || process.stdin.readableEnded) { clearInterval(relay); return; }
          for (const name of fs.readdirSync(root).filter(name => /^notify-\d+\.json$/.test(name)).sort()) {
            const file = `${root}/${name}`;
            send(JSON.parse(fs.readFileSync(file, "utf8")));
            fs.renameSync(file, `${file}.sent`);
          }
        }, 10);
        if (mode === "hangup-timeout-closed" || mode === "hangup-timeout-overflow") {
          const trigger = setInterval(() => {
            if (!fs.existsSync(`${root}/notify-close`)) return;
            clearInterval(trigger);
            if (mode === "hangup-timeout-closed") note("thread/realtime/closed", { threadId, reason: "requested" });
            else for (let index = 0; index < 1025; index++) note("thread/realtime/itemAdded", { threadId, item: { type: "handoff_request", handoff_id: `handoff_${index}` } });
          }, 10);
        }
        if (mode === "timers") {
          const asks = [{ action: "set", minutes: 15, label: "tea", timer: null }, { action: "set", minutes: 20, label: null, timer: null }, { action: "list", minutes: null, label: null, timer: null }, { action: "cancel", minutes: null, label: null, timer: "tea" }];
          const ask = index => send({ id: `timer_${index}`, method: "item/tool/call", params: { threadId, turnId: `turn_${index}`, callId: `timer_call_${index}`, tool: "timer", arguments: asks[index] } });
          // The first ask waits until the test says the tools are attached, and each next one for the answer before it.
          toolAnswered = id => { const next = Number(String(id).replace("timer_", "")) + 1; if (String(id).startsWith("timer_") && next < asks.length) ask(next); };
          const ready = setInterval(() => { if (!fs.existsSync(`${root}/tools-attached`)) return; clearInterval(ready); ask(0); }, 10);
        }
        if (mode === "tools") {
          for (let index = 0; index < 2; index++) setTimeout(() => {
            note("thread/realtime/itemAdded", { threadId, item: { type: "handoff_request", handoff_id: `handoff_${index}`, input_transcript: "Read the open tasks on the board" } });
            send({ id: `request_${index}`, method: "item/tool/call", params: { threadId, turnId: `turn_${index}`, callId: `call_${index}`, tool: "list_tasks", arguments: readArgs } });
          }, 40 + index * 100);
          setTimeout(() => send({ id: "end_request", method: "item/tool/call", params: { threadId, turnId: "turn_1", callId: "end_call", tool: "end_conversation", arguments: {} } }), 240);
        }
      }, 10);
    }
  }
  if (message.method === "thread/realtime/stop") note("thread/realtime/closed", { threadId, reason: "requested" });
});
