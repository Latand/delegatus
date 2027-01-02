import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { admitTextAuthor, parseMessageOrigin, storedTextAuthor, withContributors } from "./messageOrigin";

test("an order requires an explicit author and an explicit membership decision", () => {
  expect(() => admitTextAuthor(undefined as never, null)).toThrow("requires an author");
  expect(() => admitTextAuthor({ kind: "operator" }, undefined as never)).toThrow("requires an author");
  for (const member of [null, "m_member"]) {
    const source = { kind: "agent" as const, conversationId: "conversation_sender" };
    const author = admitTextAuthor(source, member);
    expect(parseMessageOrigin(JSON.parse(JSON.stringify(author)))).toEqual(author);
    expect(admitTextAuthor(author, member ? null : "m_member")).toEqual(author);
  }
  expect(storedTextAuthor()).toEqual({ kind: "operator" });
  const marked = { kind: "operator", teammate: true } as const;
  expect(storedTextAuthor(marked, "m_other")).toEqual(marked);
  expect(storedTextAuthor({} as never)).toEqual(marked);
  expect(withContributors(storedTextAuthor(), [marked])).toEqual(marked);
  expect(storedTextAuthor(undefined, "m_member").teammateId).toBe("m_member");
});

// Audit the admission boundaries in every production module. Inspect the
// argument itself, so an unrelated origin elsewhere cannot satisfy the check.
const writes = new Map([
  ["beginSpawnRequestAsync", "promptOrigin"], ["beginSpawnRequest", "promptOrigin"],
  ["beginOrchestratorSeatIntent", "mandateOrigin"], ["beginDeputy", "author"],
  ["enqueueStructuredMessage", "origin"], ["holdDelivery", "origin"], ["holdDeliveryOffLoop", "origin"],
  ["spawnAgent", "promptOrigin"],
]);
const forwards = new Set([
  // Transport adapters forward the complete admitted request unchanged.
  "agent/spawnCommand.ts:beginSpawnRequestAsync:request",
  "agent/registry.ts:holdDelivery:...holdAdmission",
  "runtime/structuredMessageDelivery.ts:holdDeliveryOffLoop:commandInput(request, conversation.engine)",
  "orchestrator/seatCommand.ts:enqueueStructuredMessage:message",
  "orchestrator/deputySweep.ts:enqueueStructuredMessage:deputySeatNoteRequest(deputy, clientMessageId, text)",
  "pipelines/engine.ts:spawnAgent:input",
  "src/app/api/conversation-host/legatusSeatMessage.ts:enqueueStructuredMessage:message",
  "src/app/api/conversation-host/handlers.ts:enqueueStructuredMessage:request",
  "src/app/api/conversation-host/dependencies.ts:enqueueStructuredMessage:...args",
  // MCP submits a request to the authenticated spawn route.
  "mcp/bindings.ts:spawnAgent:args",
  // The synchronous compatibility API allocates an identity without a prompt.
  "agent/registry.ts:beginSpawnRequest:{ engine, cwd, launchProfile }",
]);

function missingAuthors(file: string, text: string) {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const errors: string[] = [];
  const aliases = new Map<string, string>();
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) for (const binding of bindings.elements) {
      if (binding.propertyName) aliases.set(binding.name.text, binding.propertyName.text);
    }
  }
  const fail = (node: ts.Node, kind: string, field: string) => {
    const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
    errors.push(`${file}:${line} ${kind} requires ${field}`);
  };
  const has = (obj: ts.Node | undefined, field: string) => obj && ts.isObjectLiteralExpression(obj)
    && obj.properties.some(p => p.name?.getText(tree).replace(/["']/g, "") === field
      && (ts.isShorthandPropertyAssignment(p) || ts.isPropertyAssignment(p) && !["undefined", "null"].includes(p.initializer.getText(tree))));
  function valueOf(node: ts.Node | undefined, field: string) {
    if (!node || !ts.isObjectLiteralExpression(node)) return;
    const property = node.properties.find(p => p.name?.getText(tree).replace(/["']/g, "") === field);
    if (property && ts.isPropertyAssignment(property)) return property.initializer;
  }
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText(tree);
      const name = aliases.get(callee) ?? callee;
      if (name === "createPipelineFromRequest") {
        const options = node.arguments[2];
        const briefer = valueOf(options, "briefer");
        const kind = valueOf(briefer, "kind");
        if (kind && ts.isStringLiteral(kind) && kind.text === "operator") fail(node, name, "authenticated briefer");
      }
      if (name === "patchPipeline" && !file.startsWith("src/components/")) {
        const request = node.arguments[1];
        const action = valueOf(request, "action");
        // Account and tier changes, close, delete and retries carry no new text.
        const writesText = !action || !ts.isStringLiteral(action)
          || ["add-stage", "update-draft", "resolve-decision"].includes(action.text)
          || action.text === "override-stage" && has(request, "prompt");
        const actor = node.arguments[3]?.getText(tree);
        if (writesText && (!actor || actor === "undefined" || actor === "null")) fail(node, name, "actor");
      }
      const field = writes.get(name);
      if (field) {
        const arg = node.arguments[name.startsWith("holdDelivery") && node.arguments.length > 1 ? 6 : 0];
        const value = arg?.getText(tree);
        const object = arg && ts.isObjectLiteralExpression(arg) ? arg : undefined;
        const spreads = object?.properties.filter(ts.isSpreadAssignment).map(p => p.expression.getText(tree)) ?? [];
        // A successor only resumes a host. Its first send is admitted separately.
        const resume = file === "runtime/structuredRecovery.ts" && name === "beginSpawnRequestAsync"
          && has(object, "purpose") && !has(object, "prompt");
        // These wrappers attach a dispatch guard or add controller evidence
        // to an already attributed request. A new caller needs its own proof.
        const carried = name === "beginOrchestratorSeatIntent" && file === "orchestrator/seatCommand.ts"
          && spreads.some(expr => expr.startsWith("seatOrder("))
          || name === "spawnAgent" && file === "pipelines/engine.ts" && spreads.includes("spawnInput")
          || name === "enqueueStructuredMessage" && !has(object, "text") && (
            spreads.includes("request") && ["runtime/structuredDeliveryController.ts", "monitor/seatQuotaRecovery.ts"].includes(file)
            || spreads.includes("payload") && file === "projects/start.ts");
        const ask = object?.properties.find(p => p.name?.getText(tree) === "ask");
        const row = name === "beginDeputy" && ask && ts.isPropertyAssignment(ask) ? ask.initializer : object;
        if (!resume && !carried && !has(row, field) && !forwards.has(`${file}:${name}:${value}`)) fail(node, name, field);
      }
    }
    if (ts.isObjectLiteralExpression(node) && has(node, "launchProfile") && has(node, "requestDigest")
      && has(node, "launcher") && !has(node, "promptOrigin")) fail(node, "launch order", "promptOrigin");
    // The board builds local graph previews. Only server records are durable.
    if (!file.startsWith("src/components/") && ts.isVariableDeclaration(node) && node.initializer && node.type) {
      const type = node.type.getText(tree);
      if (type === 'Parameters<PipelinePorts["spawnAgent"]>[0]' && has(node.initializer, "prompt")
        && !has(node.initializer, "promptOrigin")) fail(node, "activation", "promptOrigin");
      if (type === "PipelineDecisionAnswer" && !has(node.initializer, "origin")) fail(node, type, "origin");
      if (type === "PipelineStage" && has(node.initializer, "prompt") && !has(node.initializer, "promptOrigin"))
        fail(node, type, "promptOrigin");
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(node.left) && node.left.name.text === "prompt") {
      const target = node.left.expression.getText(tree);
      const block = node.parent.parent;
      // An avatar request, installation report settings and two client
      // previews do not write an agent launch or a pipeline stage.
      const preview = ["mcp/bindings.ts:operation", "src/app/api/telegram/reports/route.ts:state",
        "src/components/pipelines/StagePlaceholderPane.tsx:next", "src/components/pipelines/pipelineModel.ts:body"]
        .includes(`${file}:${target}`);
      if (!preview && (!ts.isBlock(block) || !block.statements.some(statement => ts.isExpressionStatement(statement)
        && ts.isBinaryExpression(statement.expression) && statement.expression.left.getText(tree) === target + ".promptOrigin"
        && statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken))) fail(node, "prompt edit", "promptOrigin");
    }
    // The existing card-details join in stageInput is open under finding 5.
    // The MCP schema only describes the input, without storing it.
    if (ts.isPropertyAssignment(node) && node.name.getText(tree).replace(/["']/g, "") === "taskDetails"
      && !(file === "mcp/server.ts" && node.initializer.getText(tree) === "z.string().optional()"))
      fail(node, "taskDetails", "author");
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(node.left) && node.left.name.text === "taskDetails"
      && !(file === "pipelines/stageInput.ts" && node.left.expression.getText(tree) === "resolved"))
      fail(node, "taskDetails", "author");
    // The view redacts authors. The stored-record reader accepts older asks.
    if (file !== "orchestrator/deputyView.ts" && ts.isPropertyAssignment(node) && node.name.getText(tree) === "ask"
      && !(file === "orchestrator/deputies.ts" && node.initializer.getText(tree).includes("storedTextAuthor("))
      && has(node.initializer, "text") && has(node.initializer, "images") && !has(node.initializer, "author"))
      fail(node, "ask", "author");
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return errors;
}

test("new agent text writers must carry an author", () => {
  const errors: string[] = [];
  const candidates = new RegExp([...writes.keys(), "patchPipeline", "createPipelineFromRequest", "taskDetails", "PipelineDecisionAnswer", "PipelineStage", "requestDigest", "ask:", "\\.prompt\\s*="].join("|"));
  for (const path of new Bun.Glob("src/**/*.{ts,tsx,js,mjs}").scanSync(".")) {
    if (/\.(test|fixture|child)\.|\/(fixtures|test-helpers)\/|\/(registryTestFixtures|registryPerformanceDataset|receiptStoreProbeChild|testServer)\.ts$/.test(path)) continue;
    const source = readFileSync(path, "utf8");
    if (candidates.test(source)) errors.push(...missingAuthors(path.replace(/^src\/lib\//, ""), source));
  }
  expect(errors.sort()).toEqual([]);
}, 30000);

test.each([
  ['createPipelineFromRequest(input, ports, {briefer: {kind: "operator"}})', "createPipelineFromRequest requires authenticated briefer"],
  ['patchPipeline(id, {action: "update-draft", spec})', "patchPipeline requires actor"],
  ['pipeline.inputContext = { taskDetails: text }', "taskDetails requires author"],
])("reject an unattributed writer: %s", (source, error) => {
  expect(missingAuthors("writer.ts", source)).toEqual(["writer.ts:1 " + error]);
});
