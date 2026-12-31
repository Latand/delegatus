/* What a source file says in its own code, told apart from the text it carries.
 *
 * The transcript rule matches a line that opens with a role and a colon. In
 * code that line is a property key, a type member or a parameter. In a comment,
 * a string, a template or JSX text it can be a pasted dialogue. This blanks the
 * names written in code so the rule reads the rest. Prose, commit messages,
 * unknown kinds and files that do not parse keep every word. */

import { extname } from "node:path";
import { withoutUnsupportedApiCredentials } from "../src/lib/environmentIsolation";

const scriptKinds: Readonly<Record<string, "TS" | "TSX" | "JS" | "JSX">> = {
  ".cjs": "JS", ".cts": "TS", ".js": "JS", ".jsx": "JSX", ".mjs": "JS", ".mts": "TS", ".ts": "TS", ".tsx": "TSX",
};

// `ast.parse` refuses anything that is not Python; `tokenize` then separates
// names from strings and comments. The input is read, never run.
const pythonBlankNames = `
import ast, io, sys, tokenize
text = sys.stdin.buffer.read().decode("utf-8")
tree = ast.parse(text)
# A module-level annotation with no value is how a single spoken line parses.
spoken = {(n.lineno, n.col_offset) for n in tree.body if isinstance(n, ast.AnnAssign) and n.value is None}
lines = io.StringIO(text).readlines()
for token in tokenize.generate_tokens(io.StringIO(text).readline):
    if token.type == tokenize.NAME and token.start not in spoken:
        row, start, end = token.start[0] - 1, token.start[1], token.end[1]
        lines[row] = lines[row][:start] + "k" * (end - start) + lines[row][end:]
sys.stdout.buffer.write("".join(lines).encode("utf-8"))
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
  const visit = (node: import("typescript").Node): void => {
    // A statement label is how a single spoken line parses, so it stays.
    if (ts.isIdentifier(node) && !ts.isLabeledStatement(node.parent)) units.fill("k", node.getStart(source), node.end);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return units.join("");
}

/** The text with its code names blanked, line for line. Undefined means the
    text cannot be read as source, and the rule applies to all of it. */
export function withoutCodeNames(path: string, text: string): string | undefined {
  const extension = extname(path).toLowerCase();
  try {
    if (extension === ".py") return pythonWithoutCodeNames(text);
    const kind = scriptKinds[extension];
    return kind && scriptWithoutCodeNames(path, text, kind);
  } catch {
    return undefined;
  }
}
