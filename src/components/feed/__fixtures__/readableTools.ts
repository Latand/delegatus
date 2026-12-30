/* Synthetic transcript lines for the parser tests of readable calls (issue
   #475): cwd, exit code, duration, end time and a split stderr. No fixture
   carries a real path, secret, or host value. */

const codexLine = (payload: Record<string, unknown>, timestamp = "2026-07-10T10:00:00Z") =>
  JSON.stringify({ type: "response_item", timestamp, payload });

/** Codex exec_command (cwd via the `workdir` arg) → result with a Wall time
    preamble, an exit code, and an explicitly delimited stderr tail. */
export function codexExecStderrLines(): string[] {
  return [
    codexLine({
      type: "function_call",
      call_id: "call-x",
      name: "exec_command",
      arguments: JSON.stringify({ cmd: "make", workdir: "/workspace/build" }),
    }),
    codexLine(
      {
        type: "function_call_output",
        call_id: "call-x",
        output: "Script completed\nWall time 2.5 seconds\nProcess exited with code 0\nOutput:\nbuilt target app\n[stderr]\nwarning: deprecated flag",
      },
      "2026-07-10T10:00:03Z",
    ),
  ];
}

/** A plain Claude Bash call whose command carries a `cd … &&` cwd prefix and a
    non-zero exit result. */
export function claudeExecFailLines(): string[] {
  return [
    JSON.stringify({ type: "assistant", timestamp: "2026-07-10T10:00:00Z", message: { content: [{ type: "tool_use", id: "b1", name: "Bash", input: { command: "cd /workspace/app && bun test" } }] } }),
    JSON.stringify({ type: "user", timestamp: "2026-07-10T10:00:02Z", message: { content: [{ type: "tool_result", tool_use_id: "b1", content: [{ type: "text", text: "1 fail\nexited with code 2" }], is_error: true }] } }),
  ];
}

/** Hand-assembled CLI 0.155 shapes; no values copied from a rollout. */
export function currentCodexToolLines(): string[] {
  const response = (payload: object) => JSON.stringify({ type: "response_item", timestamp: "2026-09-20T10:00:00Z", payload });
  const item = (item: object) => JSON.stringify({ type: "event_msg", payload: { type: "item_completed", turn_id: "turn-demo", item, started_at_ms: 1789898400000, completed_at_ms: 1789898400240 } });
  return [
    response({ type: "custom_tool_call", name: "exec", call_id: "wrapper", input: 'text(await tools.exec_command({cmd:"git status --short",workdir:"/workspace/build"})); text(await tools.web__run({search_query:[{q:"release guide"}]}));' }),
    item({ type: "CommandExecution", id: "exec-shell", command: ["/usr/bin/zsh", "-lc", "git status --short"], cwd: "/workspace/build", stdout: " M src/demo.ts", exit_code: 0, status: "completed", duration: { secs: 0, nanos: 240000000 } }),
    item({ type: "Extension", id: "exec-web", kind: "web.search", query: "release guide", action: { type: "search", queries: ["release guide"] }, results: [{ title: "Release guide", url: "https://example.org/guide", snippet: "Prepare the release." }] }),
    response({ type: "custom_tool_call_output", call_id: "wrapper", output: "Script completed\nWall time 0.24 seconds\nOutput:\n M src/demo.ts" }),
    item({ type: "Reasoning", id: "reason-a", summary_text: [], raw_content: [] }),
    item({ type: "Reasoning", id: "reason-b", summary_text: [], raw_content: [] }),
    item({ type: "FileChange", id: "exec-patch", status: "completed", changes: { "src/demo.ts": { type: "update", unified_diff: "@@ -1 +1 @@\n-old\n+new\n" } } }),
    item({ type: "McpToolCall", id: "exec-mcp", server: "catalog", tool: "lookup", arguments: { clientRequestId: "request-demo", query: "release notes", limit: 3 }, status: "completed", result: { content: [{ type: "text", text: "Found three releases" }] } }),
    response({ type: "function_call", namespace: "collaboration", name: "followup_task", call_id: "follow", arguments: JSON.stringify({ target: "auditor", message: "Check retry behaviour and report failures" }) }),
    item({ type: "SubAgentActivity", id: "follow", kind: "interacted", agent_thread_id: "agent-demo", agent_path: "/agents/auditor" }),
    response({ type: "function_call_output", call_id: "follow", output: "" }),
    item({ type: "SubAgentActivity", id: "agent-end", kind: "completed", agent_thread_id: "agent-demo", agent_path: "/agents/auditor" }),
  ];
}
