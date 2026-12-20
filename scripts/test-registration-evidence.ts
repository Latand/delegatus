import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const printer = ts.createPrinter({ removeComments: true });
const scriptExtension = /\.[cm]?[jt]sx?$/;
const MAX_SOURCE_FILES = 64;
const MAX_INPUTS = 1024;

function isRegistration(node: ts.Node): node is ts.CallExpression {
  if (!ts.isCallExpression(node) || (ts.isCallExpression(node.parent) && node.parent.expression === node)) return false;
  let expression = ts.isCallExpression(node.expression) ? node.expression.expression : node.expression;
  const methods: string[] = [];
  while (ts.isPropertyAccessExpression(expression)) {
    methods.push(expression.name.text);
    expression = expression.expression;
  }
  return ts.isIdentifier(expression) && /^(?:test|it)$/.test(expression.text)
    && methods.every(method => /^(?:each|skip|only|todo|failing|skipIf|todoIf|if)$/.test(method));
}

function bindingDeclaration(node: ts.BindingElement): ts.VariableDeclaration | ts.ParameterDeclaration {
  let owner = node.parent.parent;
  while (ts.isBindingElement(owner)) owner = owner.parent.parent;
  return owner;
}

function isReference(node: ts.Identifier) {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
  if ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent)) && parent.name === node) return false;
  return true;
}

/**
 * Collect the call and its selected runtime declarations without evaluating
 * the test or its imports. Bind each source in isolation so TypeScript can
 * resolve lexical scopes without loading the checkout's whole program.
 */
export function registrationFingerprints(root: string, file: string, source: string, lines: ReadonlySet<number>) {
  const result = new Map<number, string>();
  const rootPath = path.resolve(root);
  const realRoot = realpathSync(rootPath);
  const configPath = path.join(rootPath, "tsconfig.json");
  const config = existsSync(configPath) ? ts.readConfigFile(configPath, ts.sys.readFile).config : undefined;
  // Keep the config-relative base for paths without baseUrl. File enumeration
  // is unnecessary because the checker binds only the selected source.
  const options = config ? ts.parseJsonConfigFileContent(config, { ...ts.sys, readDirectory: () => [] }, rootPath).options : {};
  const resolutionCache = ts.createModuleResolutionCache(rootPath, value => value, options);
  const bindingOptions: ts.CompilerOptions = { noResolve: true, noLib: true, types: [], allowJs: true, target: ts.ScriptTarget.Latest };
  const readModule = (filename: string, text?: string) => {
    const ast = ts.createSourceFile(filename, text ?? readFileSync(filename, "utf8"), ts.ScriptTarget.Latest, true);
    const host = { ...ts.createCompilerHost(bindingOptions), getSourceFile: (name: string) => name === filename ? ast : undefined };
    const checker = ts.createProgram([filename], bindingOptions, host).getTypeChecker();
    return { ast, checker };
  };
  const entry = readModule(file, source);
  const modules = new Map([[file, entry]]);
  const relative = (filename: string) => path.relative(rootPath, filename).split(path.sep).join("/");
  const registrations: ts.CallExpression[] = [];
  const findCalls = (node: ts.Node) => {
    if (isRegistration(node)) registrations.push(node);
    ts.forEachChild(node, findCalls);
  };
  findCalls(entry.ast);
  const lineOf = (position: number) => entry.ast.getLineAndCharacterOfPosition(position).line + 1;
  const calls = registrations.map(node => ({ node, start: lineOf(node.getStart(entry.ast)), end: lineOf(node.end) }));

  for (const line of lines) {
    const containing = calls.filter(call => call.start <= line && line <= call.end);
    const starting = containing.filter(call => call.start === line);
    const candidates = starting.length ? starting : containing;
    if (candidates.length !== 1) continue;

    const inputs = new Set<string>();
    const declarations = new Set<ts.Node>();
    const namespaceMembers = new Map<ts.Node, Set<string | undefined>>();
    let complete = true;
    const add = (input: unknown) => {
      inputs.add(JSON.stringify(input));
      if (inputs.size > MAX_INPUTS) complete = false;
    };
    const visitImport = (from: ts.SourceFile, specifier: ts.Expression, selected: string | undefined, rowInput: boolean) => {
      if (!ts.isStringLiteralLike(specifier)) { complete = false; return; }
      const request = specifier.text;
      if (!rowInput) {
        add(["callback import", relative(from.fileName), request, selected]);
        return;
      }
      const resolved = ts.resolveModuleName(request, from.fileName, options, ts.sys, resolutionCache).resolvedModule;
      const target = resolved?.resolvedFileName ?? path.resolve(path.dirname(from.fileName), request);
      if (resolved?.isExternalLibraryImport) {
        add(["external", request, selected]);
        return;
      }
      if (!resolved && !request.startsWith(".") && !existsSync(target)) {
        // A missing bare package can still be supplied by Bun (e.g. bun:test).
        add(["external", request, selected]);
        return;
      }
      if (!target.startsWith(rootPath + path.sep) || !existsSync(target)
        || !realpathSync(target).startsWith(realRoot + path.sep)) { complete = false; return; }
      add(["import", relative(target), selected]);
      if (target.endsWith(".json") && selected === "default") {
        add(["json", readFileSync(target, "utf8")]);
        return;
      }
      if (!selected || !scriptExtension.test(target) || /\.d\.[cm]?ts$/.test(target)) { complete = false; return; }
      let imported = modules.get(target);
      if (!imported) {
        if (modules.size >= MAX_SOURCE_FILES) { complete = false; return; }
        imported = readModule(target);
        modules.set(target, imported);
      }
      const symbol = imported.checker.getSymbolAtLocation(imported.ast);
      const exported = symbol && imported.checker.getExportsOfModule(symbol).find(member => member.name === selected);
      if (!exported) { complete = false; return; }
      visitSymbol(exported, rowInput);
    };
    const visitSymbol = (symbol: ts.Symbol, rowInput: boolean, namespaceMember?: string) => {
      for (const binding of symbol.declarations ?? []) {
        const node = ts.isBindingElement(binding) ? bindingDeclaration(binding) : binding;
        if (ts.isParameter(node)) {
          if (rowInput) complete = false;
          continue;
        }
        if (ts.isNamespaceImport(node)) {
          let members = namespaceMembers.get(node);
          if (!members) { members = new Set(); namespaceMembers.set(node, members); }
          if (members.has(namespaceMember)) continue;
          members.add(namespaceMember);
        } else {
          if (declarations.has(node)) continue;
          declarations.add(node);
        }
        const ast = node.getSourceFile();
        if (ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isNamespaceImport(node)) {
          const clause = ts.isImportSpecifier(node) ? node.parent.parent : ts.isNamespaceImport(node) ? node.parent : node;
          const selected = ts.isImportSpecifier(node) ? (node.propertyName ?? node.name).text
            : ts.isNamespaceImport(node) ? namespaceMember : "default";
          if (ts.isImportDeclaration(clause.parent)) visitImport(ast, clause.parent.moduleSpecifier, selected, rowInput);
          else complete = false;
        } else if (ts.isExportSpecifier(node)) {
          const declaration = node.parent.parent;
          if (declaration.moduleSpecifier) visitImport(ast, declaration.moduleSpecifier, (node.propertyName ?? node.name).text, rowInput);
          else {
            const local = modules.get(ast.fileName)?.checker.getExportSpecifierLocalTargetSymbol(node);
            if (local) visitSymbol(local, rowInput, namespaceMember);
            else complete = false;
          }
        } else if (ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)
          || ts.isClassDeclaration(node) || ts.isEnumDeclaration(node) || ts.isExportAssignment(node)) {
          visitInput(node, rowInput);
          // A loop may register many tests at a single callsite.
          if (ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent)) {
            const loop = node.parent.parent;
            if (ts.isForOfStatement(loop) || ts.isForInStatement(loop)) visitInput(loop.expression, rowInput);
          }
        } else {
          complete = false;
        }
      }
    };
    const visitInput = (input: ts.Node, rowInput: boolean) => {
      const ast = input.getSourceFile();
      const checker = modules.get(ast.fileName)!.checker;
      add([relative(ast.fileName), printer.printNode(ts.EmitHint.Unspecified, input, ast)]);
      const visitReference = (node: ts.Node) => {
        if (!complete || ts.isTypeNode(node)) return;
        if (ts.isIdentifier(node) && isReference(node)) {
          const parent = node.parent;
          const symbol = ts.isShorthandPropertyAssignment(parent) && parent.name === node
            ? checker.getShorthandAssignmentValueSymbol(parent) : checker.getSymbolAtLocation(node);
          if (symbol?.declarations?.some(declaration => declaration.pos < input.pos || declaration.end > input.end)) {
            const member = ts.isPropertyAccessExpression(parent) && parent.expression === node ? parent.name.text : undefined;
            visitSymbol(symbol, rowInput, member);
          }
        }
        ts.forEachChild(node, visitReference);
      };
      visitReference(input);
    };
    const call = candidates[0]!.node;
    const factory = call.expression;
    if (ts.isCallExpression(factory) && ts.isPropertyAccessExpression(factory.expression) && factory.expression.name.text === "each") {
      // The table and title establish which rows are registered. Callback
      // syntax and captures identify the assertion at the callsite. Imports
      // used by the callback can reach the application's entire module graph.
      add([relative(file), printer.printNode(ts.EmitHint.Unspecified, call, entry.ast)]);
      visitInput(factory, true);
      const [title, ...callback] = call.arguments;
      if (title) visitInput(title, true);
      for (const argument of callback) visitInput(argument, false);
    } else {
      visitInput(call, true);
    }
    if (complete) result.set(line, createHash("sha256").update(JSON.stringify([...inputs].sort())).digest("hex"));
  }
  return result;
}
