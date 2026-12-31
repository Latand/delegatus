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
  if ((source as unknown as { parseDiagnostics?: readonly unknown[] }).parseDiagnostics?.length !== 0) return undefined;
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
    if ((ts.isIdentifier(node) || literalRole) && declares(name, name.parent)) units.fill("k", node.getStart(source), node.end);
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

/* No Swift parser is available here. This reads the tokens and blanks argument
   labels and parameter names: a name right after "(" or "," of a call or a
   signature, before a colon. It throws on anything Swift would refuse or this
   does not know, such as two words side by side, and the rule then reads the
   whole file. */
function swiftWithoutCodeNames(text: string): string {
  type Frame = { close: string; names: boolean; signature: boolean; listsCaptures: boolean };
  const refuse = (): never => { throw new Error("not read as Swift"); };
  const units = text.split("");
  const frames: Frame[] = [];
  let at = 0, last = "", lastEnd = 0;
  let operand = false; // The last token ends a value or a type.
  let signature = false; // A `func`, `init`, `subscript` or `case` awaits its parenthesis.
  let secondName = false; // `for user: Account` names one parameter twice.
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
    const frame = frames.at(-1);
    const inList = frame !== undefined && frame.close !== "}" && !frame.listsCaptures;
    const newline = text.slice(lastEnd, at).includes("\n");
    const beside = operand && (inList || !newline);
    const start = at;
    const value = (end: number) => { if (beside) refuse(); at = end; operand = true; };
    if (/^#*"/.test(rest)) {
      value(swiftStringEnd(text, at)); last = "string";
    } else if (/^\d/.test(rest)) {
      const platform = /^(?:macOS|iOS|tvOS|watchOS|visionOS|swift)$/.test(last);
      if (platform) operand = false;
      if (beside && !platform) refuse();
      at += /^\d\w*(?:\.\d\w*)*/.exec(rest)![0].length; operand = true; last = "number";
    } else if (/^(?:[@#]?[\p{L}_$]|`)/u.test(rest)) {
      const word = /^(?:`[\p{L}_][\p{L}\p{N}_]*`|[@#]?[\p{L}_$][\p{L}\p{N}_$]*)/u.exec(rest)?.[0] ?? refuse();
      const first = last === "(" || last === ",";
      at += word.length;
      const labels = inList && (first || secondName) && /^\s*:/.test(text.slice(at, at + 200));
      if (labels) {
        if (frame.names) units.fill("k", start, at);
        operand = true;
      } else if (/^[@#]/.test(word)) {
        if (beside) refuse();
        operand = false;
      } else if (inList && !frame.signature && last !== "." && /^(?:as|is)$/.test(word)) {
        if (!operand) refuse();
        operand = false;
      } else if (inList && last === ")" && /^(?:async|throws)$/.test(word)) operand = false;
      else if (last !== "." && (inList ? swiftPrefix : swiftStatement).has(word)) {
        if (inList && beside) refuse();
        operand = false;
        if (/^(?:func|init|subscript|case)$/.test(word)) signature = true;
      } else {
        const external = inList && frame.signature && first && /^\s+[\p{L}_`][\p{L}\p{N}_`]*\s*:/u.test(text.slice(at, at + 200));
        if (beside && last !== "captures") refuse();
        operand = !external; secondName = external; last = external ? "external" : word; lastEnd = at;
        continue;
      }
      secondName = false; last = word;
    } else if (/^[([{]/.test(rest)) {
      const open = rest[0];
      const attached = start === lastEnd && (operand || last === "init" || last.startsWith("@") || last.startsWith("#") || text[start - 1] === ">" || text[start - 1] === "?");
      frames.push({
        close: open === "(" ? ")" : open === "[" ? "]" : "}", names: open === "(" && attached,
        signature: open === "(" && signature, listsCaptures: open === "[" && last === "{",
      });
      if (open !== "[") signature = false;
      at++; operand = false; last = open;
    } else if (/^[)\]}]/.test(rest)) {
      const closed = frames.pop();
      if (closed?.close !== rest[0]) refuse();
      at++; operand = rest[0] !== "}" && !closed!.listsCaptures; last = closed!.listsCaptures ? "captures" : rest[0];
    } else if (/^[,:;]/.test(rest)) {
      at++; operand = false; last = rest[0];
    } else if (/^\.(?:[\p{L}_`\d({[]|\.)/u.test(rest) || /^\\[.\p{L}]/u.test(rest)) {
      at += /^\.+/.exec(rest)?.[0].length ?? 1; operand = false; last = ".";
    } else {
      const operator = /^[-+*/%=<>!&|^~?]+/.exec(rest)?.[0] ?? refuse();
      // A slash with no value before it opens a regular expression.
      if (operator.includes("/") && !beside) refuse();
      if (operator === "=" && inList && !frame.signature) refuse();
      at += operator.length;
      // Attached to a value, these close it: `name!`, `String?`, `Box<Seat>`.
      if (!(start === lastEnd && operand && /^[?!>]+$/.test(operator) && !/^[\p{L}\p{N}"]/u.test(text.slice(at, at + 1)))) operand = false;
      last = operator;
    }
    lastEnd = at;
  }
  if (frames.length) refuse();
  return units.join("");
}

/** The text with its code names blanked, line for line. Undefined means the
    text cannot be read as source, and the rule applies to all of it. */
export function withoutCodeNames(path: string, text: string): string | undefined {
  const extension = extname(path).toLowerCase();
  try {
    if (extension === ".py") return pythonWithoutCodeNames(text);
    if (extension === ".swift") return swiftWithoutCodeNames(text);
    const kind = scriptKinds[extension];
    return kind && scriptWithoutCodeNames(path, text, kind);
  } catch {
    return undefined;
  }
}
