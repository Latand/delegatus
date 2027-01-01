/* What a source file says in its own code, told apart from the text it carries.
 *
 * The transcript rule matches a line that opens with a role and a colon. In
 * code that line can be a property key, a type member, a parameter or an
 * argument label. This blanks only the names whose syntax proves one of those,
 * so the rule still reads comments, strings, templates, JSX text, and prose
 * that merely happens to parse. Prose, commit messages, unknown kinds and
 * files that do not parse keep every word. */

import { extname } from "node:path";
import { withoutUnsupportedApiCredentials } from "../src/lib/environmentIsolation";

const scriptKinds: Readonly<Record<string, "TS" | "TSX" | "JS" | "JSX">> = {
  ".cjs": "JS", ".cts": "TS", ".js": "JS", ".jsx": "JSX", ".mjs": "JS", ".mts": "TS", ".ts": "TS", ".tsx": "TSX",
};

const roleName = /^_*(?:assistant|prompt|transcript|user)$/i;

// A name is blanked only where a class, a function signature or a dict display
// proves it: at module level a spoken line parses as an annotation. The input
// is read, never run. Names inside f-strings stay, as their positions are
// unreliable before Python 3.12. AST columns count UTF-8 bytes.
const pythonBlankNames = `
import ast, sys
data = sys.stdin.buffer.read()
if b"\\r" in data.replace(b"\\r\\n", b"\\n"):
    sys.exit(1)
lines = data.split(b"\\n")
def blank(node, name):
    line, start, name = lines[node.lineno - 1], node.col_offset, name.encode("utf-8")
    end = start + len(name)
    if line[start:end] != name:
        sys.exit(1)
    lines[node.lineno - 1] = line[:start] + b"k" * len(name) + line[end:]
pending = [(ast.parse(data.decode("utf-8")), False)]
while pending:
    node, declares = pending.pop()
    if type(node).__name__ in ("JoinedStr", "TemplateStr"):
        continue
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
        declares = True
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
        a = node.args
        for arg in [*a.posonlyargs, *a.args, a.vararg, *a.kwonlyargs, a.kwarg]:
            if arg and arg.annotation:
                blank(arg, arg.arg)
    if isinstance(node, ast.AnnAssign) and declares and isinstance(node.target, ast.Name):
        blank(node.target, node.target.id)
    if isinstance(node, ast.Dict):
        for key in node.keys:
            if isinstance(key, ast.Name):
                blank(key, key.id)
    pending.extend((child, declares) for child in ast.iter_child_nodes(node))
sys.stdout.buffer.write(b"\\n".join(lines))
`;

function pythonWithoutCodeNames(text: string): string | undefined {
  const result = Bun.spawnSync({
    cmd: ["python3", "-I", "-c", pythonBlankNames],
    env: withoutUnsupportedApiCredentials(process.env),
    stdin: Buffer.from(text), stdout: "pipe", stderr: "ignore", timeout: 10_000,
  });
  return result.exitCode === 0 ? result.stdout.toString() : undefined;
}

function scriptWithoutCodeNames(path: string, text: string, kind: "TS" | "TSX" | "JS" | "JSX"): string | undefined {
  // Loaded on first use: only a source file the rule already matched needs it.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const ts = require("typescript") as typeof import("typescript");
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind[kind]);
  // The parser accepts type syntax in JavaScript; only a program refuses it.
  const program = ts.createProgram({
    rootNames: [path], options: { allowJs: true, jsx: ts.JsxEmit.Preserve, noLib: true, noResolve: true, types: [] },
    host: {
      getSourceFile: name => name === path ? source : undefined, fileExists: name => name === path, readFile: () => undefined,
      writeFile: () => {}, getDefaultLibFileName: () => "", getCurrentDirectory: () => "", getCanonicalFileName: name => name,
      useCaseSensitiveFileNames: () => true, getNewLine: () => "\n",
    },
  });
  if (program.getSourceFile(path) !== source || program.getSyntacticDiagnostics(source).length) return undefined;
  const units = text.split("");
  // Labels, conditional operands and every other identifier stay: spoken lines
  // parse as those with no delimiter around them.
  const declares = (name: import("typescript").Node, owner: import("typescript").Node): boolean =>
    ((ts.isPropertyAssignment(owner) || ts.isPropertySignature(owner) || ts.isPropertyDeclaration(owner)
      || ts.isParameter(owner) || ts.isNamedTupleMember(owner)) && owner.name === name)
    || (ts.isBindingElement(owner) && owner.propertyName === name);
  const visit = (node: import("typescript").Node): void => {
    const name = ts.isComputedPropertyName(node.parent) ? node.parent : node;
    const literalRole = ts.isNoSubstitutionTemplateLiteral(node) && name !== node && roleName.test(node.text);
    if ((ts.isIdentifier(node) || literalRole) && declares(name, name.parent)) {
      // A template key can continue over several lines, and each line stays.
      for (let at = node.getStart(source); at < node.end; at++) if (!/[\r\n]/.test(units[at])) units[at] = "k";
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(source, visit);
  return units.join("");
}

const swiftWords = (words: string) => new Set(words.split(" "));
const swiftPrefix = swiftWords("try await some any inout let var borrowing consuming isolated sending");
// Words that may stand beside a name in a statement, outside any parenthesis.
const swiftStatement = swiftWords("actor as associatedtype async await any break case catch class continue convenience "
  + "default defer deinit didSet do dynamic else enum extension fallthrough fileprivate final for func get guard if import in "
  + "indirect infix init inout internal is isolated lazy let mutating nonisolated nonmutating open operator optional override "
  + "package postfix precedencegroup prefix private protocol public repeat required rethrows return set some static struct "
  + "subscript switch throw throws try typealias unowned var weak where while willSet");
// Reserved words that are never a value.
const swiftReserved = swiftWords("break case catch class continue default defer deinit do else enum extension fallthrough "
  + "for func guard if import in init operator protocol repeat rethrows return struct subscript switch throw throws typealias "
  + "where while");
const swiftNumber = /^(?:0x[\da-fA-F_]+|0b[01_]+|0o[0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)(?![\p{L}\p{N}_]|\.\d)/u;

/** The end of the string literal at `start`, past its interpolations. */
function swiftStringEnd(text: string, start: number): number {
  const [opening, hashes, quotes] = /^(#*)("""|")/.exec(text.slice(start, start + 40))!;
  let at = start + opening.length;
  if (quotes.length === 3 && !/^[ \t]*\r?\n/.test(text.slice(at, at + 200))) throw new Error("not a Swift string");
  while (at < text.length) {
    if (text.startsWith(quotes + hashes, at)) return at + quotes.length + hashes.length;
    if (quotes.length === 1 && text[at] === "\n") break;
    if (!text.startsWith(`\\${hashes}`, at)) { at++; continue; }
    at += 1 + hashes.length;
    if (text[at++] !== "(") continue;
    for (let depth = 1; depth > 0;) {
      if (at >= text.length || text[at] === "\n" || text[at] === "/") throw new Error("unread interpolation");
      if (/^#*"/.test(text.slice(at, at + 8))) { at = swiftStringEnd(text, at); continue; }
      depth += text[at] === "(" ? 1 : text[at] === ")" ? -1 : 0;
      at++;
    }
  }
  throw new Error("unterminated Swift string");
}

/** The length of a generic clause such as `<Seat, [String: Int]>`, or 0. */
function swiftGenericLength(rest: string): number {
  let depth = 0;
  for (let at = 0; at < rest.length; at++) {
    if (rest.startsWith("->", at)) { at++; continue; }
    if (rest[at] === "<") depth++;
    else if (rest[at] === ">" && --depth === 0) {
      return /[\p{L}\p{N}_]\s+[\p{L}\p{N}_]/u.test(rest.slice(0, at).replace(/\b(?:any|some)\s+/g, ""))
        || /^[\p{L}\p{N}_"]/u.test(rest.slice(at + 1)) ? 0 : at + 1;
    } else if (!/[\p{L}\p{N}_\s.,:?&@[\]()>]/u.test(rest[at])) return 0;
  }
  return 0;
}

type SwiftFrame = {
  close: string;
  names: boolean; // Names before a colon are labels or keys here.
  signature: boolean;
  list: boolean; // Parentheses or brackets that hold comma-separated values.
  availability: boolean;
  ternaries: number; // Question marks that await their colon.
  cast: boolean; // The item names a type after `as` or `is`.
  pair: boolean; // The bracketed item has its key.
  pairs?: boolean; // The bracket is a dictionary, as its first item showed.
};

/* No Swift parser is available here. This reads the tokens and blanks argument
   labels, parameter names and keys of a dictionary display: a name that opens
   an item, before a colon. Every item must be a complete value: each operator
   has its operands and each colon a role. It throws on anything Swift would
   refuse or this does not know, such as two words side by side, and the rule
   then reads the whole file. */
function swiftWithoutCodeNames(text: string): string {
  const refuse = (): never => { throw new Error("not read as Swift"); };
  const units = text.split("");
  const open = (close: string, more: Partial<SwiftFrame> = {}): SwiftFrame =>
    ({ close, names: false, signature: false, list: false, availability: false, ternaries: 0, cast: false, pair: false, ...more });
  const frames: SwiftFrame[] = [open("")];
  let at = 0, last = "", lastEnd = 0;
  let operand = false; // The last token ends a value or a type.
  let needs = false; // The last token is an operator that awaits its right side.
  let opensItem = false; // Nothing but attributes since the item began.
  let labelled = false; // The last token is a label that awaits its colon.
  let signature = false; // A `func`, `init`, `subscript` or `case` awaits its parenthesis.
  let secondName = false; // `for user: Account` names one parameter twice.
  const endItem = (frame: SwiftFrame) => {
    if (!operand || frame.ternaries) refuse();
    if (frame.close === "]") {
      if (frame.pairs !== undefined && frame.pairs !== frame.pair) refuse();
      frame.pairs = frame.pair;
    }
    frame.pair = frame.cast = false;
  };
  while (at < text.length) {
    const rest = text.slice(at, at + 400);
    const space = /^\s+/.exec(rest);
    if (space) { at += space[0].length; continue; }
    if (rest.startsWith("//")) { const end = text.indexOf("\n", at); at = end < 0 ? text.length : end; continue; }
    if (rest.startsWith("/*")) {
      let depth = 1; at += 2;
      while (depth > 0) {
        if (at >= text.length) refuse();
        const pair = text.slice(at, at + 2);
        if (pair === "/*") { depth++; at += 2; } else if (pair === "*/") { depth--; at += 2; } else at++;
      }
      continue;
    }
    const frame = frames.at(-1)!;
    const inList = frame.list;
    const newline = text.slice(lastEnd, at).includes("\n");
    const beside = operand && (inList || !newline);
    const start = at;
    const attached = start === lastEnd;
    const first: boolean = opensItem;
    const awaited = needs;
    opensItem = needs = false;
    if (labelled && rest[0] !== ":") refuse();
    if (!inList && newline && operand) signature = false;
    if (/^#*"/.test(rest)) {
      if (beside) refuse();
      at = swiftStringEnd(text, at); operand = true; last = "string";
    } else if (/^\d/.test(rest)) {
      const version = frame.availability || last === "." ? /^\d+(?:\.\d+)*(?![\p{L}\p{N}_])/u.exec(rest) : null;
      if (beside && !(frame.availability && /^(?:macOS|iOS|tvOS|watchOS|visionOS|macCatalyst|swift)$/.test(last))) refuse();
      at += (version ?? swiftNumber.exec(rest) ?? refuse())[0].length; operand = true; last = "number";
    } else if (/^(?:[@#]?[\p{L}_$]|`)/u.test(rest)) {
      const word = /^(?:`[\p{L}_][\p{L}\p{N}_]*`|[@#]?[\p{L}_$][\p{L}\p{N}_$]*)/u.exec(rest)?.[0] ?? refuse();
      at += word.length;
      const after = text.slice(at, at + 200);
      const reference = inList && first ? /^(?:[\p{L}_][\p{L}\p{N}_]*:)+(?=\))/u.exec(rest) : null;
      if (reference) { // `reply(user:)` names a function by its labels.
        at = start + reference[0].length; operand = true;
      } else if (inList && (first || secondName) && /^\s*:/.test(after)) {
        if (frame.names) units.fill("k", start, at);
        operand = labelled = true;
      } else if (inList && last === "}" && !newline && /^:\s*\{/.test(after)) {
        at++; operand = false; needs = true; // A further trailing closure.
      } else if (/^[@#]/.test(word)) {
        if (beside) refuse();
        operand = inList && word[0] === "#"; opensItem = first && word[0] === "@";
      } else if (inList && !frame.signature && last !== "." && /^(?:as|is)$/.test(word)) {
        if (!operand) refuse();
        if (word === "as" && /^[?!]/.test(after)) at++;
        operand = false; frame.cast = true;
      } else if (inList && /^(?:\)|async)$/.test(last) && /^(?:async|throws)$/.test(word)) operand = false;
      else if (last !== "." && (inList ? swiftPrefix : swiftStatement).has(word)) {
        if (inList && beside) refuse();
        operand = false;
        if (/^(?:func|init|subscript|case)$/.test(word)) signature = true;
        if (/^(?:try|as|init)$/.test(word) && /^[?!]/.test(after)) at++;
      } else {
        const external = inList && first && (frame.signature || word === "_") && /^\s+[\p{L}_`][\p{L}\p{N}_`]*\s*:/u.test(after);
        if (beside || (inList && !external && last !== "." && swiftReserved.has(word))) refuse();
        operand = !external; secondName = external; last = external ? "external" : word; lastEnd = at;
        continue;
      }
      secondName = false; last = word;
    } else if (/^[([{]/.test(rest)) {
      const called = attached && (operand || /^(?:init|subscript|[@#].+)$/.test(last));
      // A value beside a value: `ok (sure)` is no argument.
      if (inList && operand && !called && rest[0] !== "{") refuse();
      const captures = rest[0] === "[" && last === "{";
      frames.push(rest[0] === "(" ? open(")", { list: true, names: called, signature, availability: /^[@#](?:un)?available$/.test(last) })
        // A bracket on its own can be prose, so only a place that takes a
        // value proves a dictionary display.
        : rest[0] === "[" ? open("]", { list: !captures, names: !operand && (inList ? frame.names : /^(?:=|return)$/.test(last)) })
          : open("}"));
      if (rest[0] !== "[") signature = false;
      at++; operand = false; last = rest[0]; opensItem = frames.at(-1)!.list;
    } else if (/^[)\]}]/.test(rest)) {
      if (frame.close !== rest[0]) refuse();
      if (inList && !/^[([,]$/.test(last)) endItem(frame);
      if (awaited || frame.ternaries) refuse();
      frames.pop();
      at++; operand = rest[0] === "}" ? frames.at(-1)!.list : inList; last = rest[0];
    } else if (rest[0] === ",") {
      if (inList) endItem(frame); else if (awaited) refuse();
      at++; operand = false; last = ","; opensItem = inList;
    } else if (rest[0] === ";") {
      if (inList || awaited) refuse();
      at++; operand = signature = false; last = ";";
    } else if (rest[0] === ":") {
      at++;
      if (labelled) labelled = false;
      else if (frame.ternaries) { if (!operand) refuse(); frame.ternaries--; needs = true; last = ":"; operand = false; lastEnd = at; continue; }
      else if (inList && (frame.close !== "]" || frame.pair || !operand)) {
        if (last !== "[" || !/^\s*\]/.test(text.slice(at, at + 200))) refuse();
        operand = true; last = ":"; lastEnd = at; continue; // The empty dictionary.
      }
      if (inList) { frame.pair = needs = true; frame.cast = false; } else signature = false;
      operand = false; last = ":";
    } else if (/^\.[\p{L}_`\d({[]/u.test(rest) || /^\\[.\p{L}]/u.test(rest)) {
      if (inList && operand && (rest[0] === "\\" || (!attached && !newline))) refuse();
      if (rest[0] === ".") signature = false;
      at++; operand = false; needs = true; last = ".";
    } else {
      const run = /^(?:\.\.[.<]|[-+*/%=<>!&|^~?]+)/.exec(rest)?.[0] ?? refuse();
      // A comment opens inside an operator run, and nothing may close one here.
      const operator = run.replace(/(?<=.)\/[/*].*$/, "");
      if (operator.includes("*/")) refuse();
      const generic = attached && operand && operator[0] === "<" ? swiftGenericLength(rest) : 0;
      if (generic) { at += generic; last = ">"; lastEnd = at; continue; }
      // A slash with no value before it opens a regular expression.
      if (operator.includes("/") && !beside) refuse();
      at += operator.length;
      const next = text.slice(at, at + 2);
      const left = attached && !/^[([{,;:]$/.test(last);
      const right = next[0] === "." ? !left : next !== "" && !/^(?:[\s)\]},;:]|\/[/*])/.test(next);
      const naming = /^(?:func|operator)$/.test(last);
      if (naming) operand = true;
      else if (left && operand && /^[?!]+$/.test(operator)) {
        // `name?` alone is a type or the start of a chain, never an argument.
        if (frame.names && frame.close === ")" && !frame.signature && !frame.cast && operator.includes("?") && !/^[.([]/.test(next)) refuse();
      } else if (operator === "...") {
        if (left && !right && inList && operand) { if (frame.names && !frame.signature && frame.close === ")") refuse(); }
        else { if (inList && operand !== (left === right)) refuse(); operand = false; needs = true; }
      } else if (operator === "->") {
        if (inList && !operand && !/^(?:async|throws)$/.test(last)) refuse();
        operand = false; needs = true;
      } else if (inList && !operand && !left && !right && /^[(,:]$/.test(last) && /^\s*[,)]/.test(text.slice(at, at + 200))
        && (frame.availability ? operator === "*" : /^(?:[-+*%<>]|[=!<>]=|&&|\|\|)$/.test(operator))) {
        operand = true; // An operator passed as a function, or any platform.
      } else {
        if (operator === "?") { if (left || right || !operand) refuse(); frame.ternaries++; }
        if (inList) {
          if (/^(?:[-+*/%&|^]|<<|>>)?=$/.test(operator) && !(operator === "=" && frame.signature)) refuse();
          // Spaces on both sides or none make it binary; space only before, a prefix.
          if (operator !== "=" && left && !right) refuse();
          if (operand !== (operator === "=" || left === right)) refuse();
        } else if (operator === "=") signature = false;
        operand = false; needs = true;
      }
      last = operator;
    }
    lastEnd = at;
  }
  if (frames.length > 1 || needs || frames[0].ternaries) refuse();
  return units.join("");
}

/** The text with its code names blanked, line for line. Undefined means the
    text cannot be read as source, and the rule applies to all of it. */
export function withoutCodeNames(path: string, text: string): string | undefined {
  const extension = extname(path).toLowerCase();
  const kind = scriptKinds[extension];
  try {
    const source = extension === ".py" ? pythonWithoutCodeNames(text)
      : extension === ".swift" ? swiftWithoutCodeNames(text)
        : kind && scriptWithoutCodeNames(path, text, kind);
    // Callers take lines by number, so a shifted line would hide another.
    const breaks = (value: string) => value.replace(/[^\r\n]/g, "");
    return source !== undefined && breaks(source) === breaks(text) ? source : undefined;
  } catch {
    return undefined;
  }
}
