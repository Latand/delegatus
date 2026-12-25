import { codexAttentionActions } from "./codexAttentionActions";
import { describe, expect, test } from "bun:test";
import { CodexPinnedProtocol } from "@/lib/accounts/codexPinnedProtocol";
import { decodeCodexServerRequest, encodeCodexServerResponse, resolveCodexAttentionResponse } from "./codexServerRequests";

const command = "item/commandExecution/requestApproval";
const permission = "item/permissions/requestApproval";
const question = "item/tool/requestUserInput";
const identity = { threadId: "thread", turnId: "turn", itemId: "item" };
const approval = { ...identity, startedAtMs: 1, command: "echo example" };
const questions = { ...identity, isBlocking: true, questions: [
  { id: "first", header: "First", question: "Which?", isOther: false, isSecret: false, options: [{ label: "A", description: "First choice" }] },
  { id: "second", header: "Second", question: "Why?", isOther: true, isSecret: false, options: null },
] };

test.each(["0.174.0", "0.175.0", "0.177.1", "0.178.0", "0.179.0", "0.180.0"])("%s dynamic tool callbacks negotiate only the advertised reply format", version => {
  const legacy = new CodexPinnedProtocol("0.173.0");
  const current = new CodexPinnedProtocol(version);
  const method = "item/tool/call";
  const params = { threadId: "thread", turnId: "turn", callId: "call", namespace: null, tool: "wait_for_check", arguments: {} };
  const negotiated = { ...params, supportedResultFormat: "structuredContent" };
  const contentItems = { success: true, contentItems: [{ type: "inputText", text: "completed" }] };
  const structured = { success: true, structuredContent: { code: 0, terminal: true } };
  const refusal = { success: false, errorMessage: "invalid log" };
  for (const value of [contentItems, structured, refusal, { success: false, structuredContent: null }]) {
    expect(encodeCodexServerResponse(current, method, value, negotiated)).toEqual(value);
  }
  for (const paramsWithoutOffer of [params, { ...params, supportedResultFormat: null }]) {
    expect(encodeCodexServerResponse(current, method, contentItems, paramsWithoutOffer)).toEqual(contentItems);
    expect(() => encodeCodexServerResponse(current, method, structured, paramsWithoutOffer)).toThrow("did not offer structured");
  }
  expect(encodeCodexServerResponse(legacy, method, contentItems, params)).toEqual(contentItems);
  expect(() => encodeCodexServerResponse(legacy, method, structured, params)).toThrow("result");
  expect(() => decodeCodexServerRequest(legacy, 1, method, negotiated)).toThrow("supportedResultFormat");
  expect(() => decodeCodexServerRequest(current, 1, method, { ...params, supportedResultFormat: "future" })).toThrow("supportedResultFormat");
  for (const invalid of [
    { success: true },
    { ...contentItems, structuredContent: null },
    { ...structured, errorMessage: "ambiguous" },
    { ...refusal, success: true },
    { ...refusal, errorMessage: 42 },
    { ...structured, invented: true },
  ]) {
    expect(() => encodeCodexServerResponse(current, method, invalid, negotiated)).toThrow("result");
  }
});

test.each(["0.168.0", "0.169.0", "0.170.0", "0.171.0", "0.172.0", "0.173.0", "0.174.0", "0.175.0", "0.177.1", "0.178.0", "0.179.0", "0.180.0"])("%s human command approvals retain the offered decisions across decoding and answering", version => {
  const protocol = new CodexPinnedProtocol(version);
  const params = { ...approval, kind: "humanCommand", availableDecisions: ["decline", "cancel"] };
  const decoded = decodeCodexServerRequest(protocol, "human-approval", command, params);
  expect(decoded).toMatchObject({ id: "human-approval", params });
  const actions = codexAttentionActions(command, params);
  expect(actions.map(action => action.response)).toEqual([{ decision: "decline" }, { decision: "cancel" }]);
  for (const action of actions) expect(encodeCodexServerResponse(protocol, command, action.response, decoded.params)).toEqual(action.response);
  expect(() => encodeCodexServerResponse(protocol, command, { decision: "accept" }, params)).toThrow("not offered");
  expect(() => decodeCodexServerRequest(new CodexPinnedProtocol("0.166.0"), 1, command, params)).toThrow("server-params.kind");
  expect(() => decodeCodexServerRequest(protocol, 1, command, { ...params, kind: "unknownCommand" })).toThrow("server-params.kind");
});

test.each(["0.170.0", "0.171.0", "0.172.0", "0.173.0", "0.174.0", "0.175.0", "0.177.1", "0.178.0", "0.179.0", "0.180.0"])("%s MCP elicitations decode with the registration scope its CLI sends", version => {
  const protocol = new CodexPinnedProtocol(version);
  const elicitation = "mcpServer/elicitation/request";
  const params = { serverName: "docs", threadId: "thread", turnId: "turn", mode: "url", message: "Open the page", url: "https://example.invalid", elicitationId: "elicitation" };
  expect(decodeCodexServerRequest(protocol, 1, elicitation, params)).toMatchObject({ params });
  const form = { serverName: "docs", threadId: "thread", turnId: null, mode: "form", message: "Pick one", requestedSchema: { type: "object", properties: {} } };
  expect(decodeCodexServerRequest(protocol, 4, elicitation, form)).toMatchObject({ params: form });
  // Fields stay closed: an unknown field, a field from another mode, or a
  // missing shared field is still refused.
  expect(() => decodeCodexServerRequest(protocol, 5, elicitation, { ...params, invented: true })).toThrow("server-params");
  expect(() => decodeCodexServerRequest(protocol, 6, elicitation, { ...form, url: "https://example.invalid" })).toThrow("server-params");
  const unnamed: Record<string, unknown> = { ...params };
  delete unnamed.serverName;
  expect(() => decodeCodexServerRequest(protocol, 7, elicitation, unnamed)).toThrow("server-params");
  const scoped = () => decodeCodexServerRequest(protocol, 2, elicitation, { ...params, environmentId: "remote" });
  if (version === "0.170.0") expect(scoped).toThrow("server-params");
  else expect(scoped()).toMatchObject({ params: { environmentId: "remote" } });
  // The CLI stopped asking for the client's clock in 0.171.0.
  expect(protocol.hasMethod("ServerRequest", "currentTime/read")).toBe(version === "0.170.0");
  if (version !== "0.170.0") expect(() => decodeCodexServerRequest(protocol, 3, "currentTime/read", { threadId: "thread" })).toThrow("absent");
});

describe.each(["0.154.0", "0.159.0", "0.162.1", "0.163.0", "0.164.0", "0.165.0", "0.166.0", "0.167.0", "0.168.0", "0.169.0", "0.170.0", "0.171.0", "0.172.0", "0.173.0", "0.174.0", "0.175.0", "0.177.1", "0.178.0", "0.179.0", "0.180.0"])("Codex %s request boundary", version => {
  const protocol = new CodexPinnedProtocol(version);
  test("decodes the complete request and refuses missing identity or malformed ingress", () => {
    expect(decodeCodexServerRequest(protocol, 7, command, approval)).toMatchObject({ id: 7, params: identity });
    for (const field of ["threadId", "turnId", "itemId", "startedAtMs"]) {
      const missing: Record<string, unknown> = { ...approval };
      delete missing[field];
      expect(() => decodeCodexServerRequest(protocol, 7, command, missing)).toThrow("server-params");
    }
    expect(() => decodeCodexServerRequest(protocol, Number.MAX_SAFE_INTEGER + 1, command, approval)).toThrow("safe integer");
    expect(() => decodeCodexServerRequest(protocol, "7", command, { ...approval, unexpected: true })).toThrow("server-params");
    expect(() => decodeCodexServerRequest(protocol, 7, "future/request", {})).toThrow("absent");
  });

  test("enforces offered decisions including session grants, cancel and exact amendments", () => {
    for (const decision of ["accept", "acceptForSession", "decline", "cancel"]) {
      expect(encodeCodexServerResponse(protocol, command, { decision }, { ...approval, availableDecisions: [decision] })).toEqual({ decision });
      expect(() => encodeCodexServerResponse(protocol, command, { decision }, { ...approval, availableDecisions: [] })).toThrow("not offered");
    }
    const amendment = ["echo", "example"];
    const decision = { acceptWithExecpolicyAmendment: { execpolicy_amendment: amendment } };
    const params = { ...approval, proposedExecpolicyAmendment: amendment, availableDecisions: [decision] };
    expect(encodeCodexServerResponse(protocol, command, { decision }, params)).toEqual({ decision });
    expect(() => encodeCodexServerResponse(protocol, command, { decision }, approval)).toThrow("amendment was not offered");
    const network = { host: "example.test", action: "allow" };
    const networkDecision = { applyNetworkPolicyAmendment: { network_policy_amendment: network } };
    expect(encodeCodexServerResponse(protocol, command, { decision: networkDecision }, { ...approval, proposedNetworkPolicyAmendments: [network] })).toEqual({ decision: networkDecision });
    expect(() => encodeCodexServerResponse(protocol, command, { decision: networkDecision }, approval)).toThrow("network amendment");
    for (const decision of ["accept", "acceptForSession", "decline", "cancel"]) {
      expect(encodeCodexServerResponse(protocol, "item/fileChange/requestApproval", { decision }, { ...identity, startedAtMs: 1 })).toEqual({ decision });
    }
  });

  test("every offered UI action encodes against its request, including legacy denial and proposed policy rules", () => {
    const params = { ...approval, proposedExecpolicyAmendment: ["echo"], proposedNetworkPolicyAmendments: [{ host: "example.test", action: "allow" }] };
    const actions = codexAttentionActions(command, params);
    expect(actions.map(action => action.kind)).toContain("execpolicy");
    expect(actions.map(action => action.kind)).toContain("network");
    for (const action of actions) expect(encodeCodexServerResponse(protocol, command, action.response, params)).toEqual(action.response);
    const legacy = { conversationId: "thread", callId: "call", command: ["echo"], cwd: "/workspace", parsedCmd: [] };
    for (const action of codexAttentionActions("execCommandApproval", legacy)) {
      expect(encodeCodexServerResponse(protocol, "execCommandApproval", action.response, legacy)).toEqual(action.response);
    }
    expect(() => encodeCodexServerResponse(protocol, "execCommandApproval", { decision: "approved_mcp_policy_amendment" }, legacy)).toThrow("did not offer");
  });

  test("requires exact question IDs, preserves free text and refuses unoffered choices", () => {
    const answers = { first: { answers: ["A"] }, second: { answers: ["A free answer"] } };
    expect(encodeCodexServerResponse(protocol, question, { answers }, questions)).toEqual({ answers });
    expect(() => encodeCodexServerResponse(protocol, question, { answers: { first: answers.first } }, questions)).toThrow("exactly");
    expect(() => encodeCodexServerResponse(protocol, question, { answers: { ...answers, extra: answers.first } }, questions)).toThrow("exactly");
    expect(() => encodeCodexServerResponse(protocol, question, { answers: { ...answers, first: { answers: ["B"] } } }, questions)).toThrow("not offered");
    expect(() => decodeCodexServerRequest(protocol, 1, question, { ...questions, questions: [questions.questions[0], questions.questions[0]] })).toThrow("unique");
  });

  test.each(["", " \t\n"])("refuses a blank prompt %j before projection can drop its question", blank => {
    const params = { ...questions, questions: [
      { ...questions.questions[0]!, question: blank },
      questions.questions[1]!,
    ] };
    expect(() => decodeCodexServerRequest(protocol, 1, question, params)).toThrow("question prompts must be nonempty");
  });

  test.each(["", " \t\n"])("refuses a list of blank labels %j when custom answers are forbidden", blank => {
    const choice = { ...questions.questions[0]!, options: [{ label: blank, description: "Offered choice" }] };
    const params = { ...questions, questions: [choice] };
    expect(() => decodeCodexServerRequest(protocol, 1, question, params)).toThrow("no visible choices or custom answer");

    const answer = { answers: { first: { answers: ["Custom choice"] } } };
    for (const offered of [{ ...choice, isOther: true }, { ...choice, options: null }, { ...choice, options: [] }]) {
      const decoded = decodeCodexServerRequest(protocol, 1, question, { ...params, questions: [offered] });
      expect(encodeCodexServerResponse(protocol, question, answer, decoded.params)).toEqual(answer);
    }
  });

  test("grants only requested permission scopes", () => {
    const permissions = { network: { enabled: true }, fileSystem: { read: ["/workspace/input"], write: ["/workspace/output"] } };
    const params = { ...approval, command: undefined, cwd: "/workspace", permissions };
    delete (params as Record<string, unknown>).command;
    for (const scope of ["turn", "session"]) {
      expect(encodeCodexServerResponse(protocol, permission, { permissions, scope }, params)).toEqual({ permissions, scope });
      expect(encodeCodexServerResponse(protocol, permission, { permissions: {}, scope }, params)).toEqual({ permissions: {}, scope });
    }
    expect(() => encodeCodexServerResponse(protocol, permission, { permissions, scope: "forever" }, params)).toThrow("result");
    expect(() => encodeCodexServerResponse(protocol, permission, { permissions: { fileSystem: { read: null, write: ["/"] } }, scope: "turn" }, params)).toThrow("exceeds");
    expect(() => encodeCodexServerResponse(protocol, permission, { permissions: { network: { enabled: true } }, scope: "session" }, { ...params, permissions: {} })).toThrow("exceeds");
  });

  test("compact references retain exact values and refuse forged or incomplete selections", () => {
    const digest = "request-digest";
    const reference = (selection: Record<string, unknown>) => ({ codexResponse: { requestDigest: digest, ...selection } });
    const params = { ...identity, startedAtMs: 1, cwd: "/workspace", permissions: { fileSystem: { read: Array.from({ length: 110 }, (_, i) => `/workspace/${"p".repeat(70)}${i}`) } } };
    for (const [actionIndex, scope] of ["turn", "session"].entries()) {
      const expanded = resolveCodexAttentionResponse(permission, params, reference({ actionIndex }), digest);
      expect(expanded).toEqual({ permissions: params.permissions, scope });
      expect(encodeCodexServerResponse(protocol, permission, expanded, params)).toEqual(expanded);
    }
    const selection = reference({ answers: [{ options: [0] }, { custom: "  full custom text  " }] });
    const expanded = resolveCodexAttentionResponse(question, questions, selection, digest);
    expect(expanded).toEqual({ answers: { first: { answers: ["A"] }, second: { answers: ["  full custom text  "] } } });
    expect(encodeCodexServerResponse(protocol, question, expanded, questions)).toEqual(expanded);
    expect(() => resolveCodexAttentionResponse(permission, params, reference({ actionIndex: 0 }), "other-request")).toThrow("does not match");
    for (const actionIndex of [-1, 0.5, 3]) expect(() => resolveCodexAttentionResponse(permission, params, reference({ actionIndex }), digest)).toThrow("not offered");
    for (const answers of [[], [{ options: [9] }, { custom: "x" }], [{ options: [-1] }, { custom: "x" }], [{ options: [0], custom: "x" }, { custom: "x" }]]) {
      expect(() => resolveCodexAttentionResponse(question, questions, reference({ answers }), digest)).toThrow();
    }
    const forbidden = resolveCodexAttentionResponse(question, questions, reference({ answers: [{ custom: "not offered" }, { custom: "x" }] }), digest);
    expect(() => encodeCodexServerResponse(protocol, question, forbidden, questions)).toThrow("not offered");
  });
});
