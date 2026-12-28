import { withoutUnsupportedApiCredentials } from "../src/lib/environmentIsolation";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { domainToASCII } from "node:url";
import { inflateSync } from "node:zlib";
import { readSafeRegularFile } from "./privacy-safe-path";

import { compilePrivacyLiterals } from "./privacy-literal-matcher";
import { preparedPrivacyText } from "./privacy-text-preparation";
import { privacyMarkupSpans, stripPrivacyHtml } from "./privacy-markup";
import { fingerprintNegativeCache } from "./privacy-fingerprint-cache";
import { canonicalSensitiveText, decodeSensitiveText } from "../src/lib/privacy/canonicalText";
import { mailboxPattern } from "../src/lib/privacy/mailbox";
import { privacyGeneratorRuntime } from "./privacy-generator-runtime";
import { staticSensitiveClasses } from "../src/lib/privacy/staticDetectors";

export { canonicalSensitiveText };

import {
  compactSensitiveText,
  fingerprintKey,
  fingerprintOfNormalizedValue,
  parseKnownValues,
  type KnownValue,
  type KnownValueFingerprint,
} from "./generate-privacy-known-value-fingerprints";

export { compactSensitiveText } from "./generate-privacy-known-value-fingerprints";

export type FindingClass =
  | "configuration_error"
  | "credential"
  | "email_address"
  | "home_path"
  | "inspection_error"
  | "known_value"
  | "media_live_source"
  | "private_network"
  | "provenance_invalid"
  | "provenance_missing"
  | "resource_identifier"
  | "tool_unavailable"
  | "transcript_content"
  | "unsafe_path";

type ProvenanceAsset = {
  classification?: unknown;
  description?: unknown;
  expectedFindingClasses?: unknown;
  generator?: unknown;
  generatorRuntime?: unknown;
  generatorSha256?: unknown;
  generatorVersion?: unknown;
  path?: unknown;
  sha256?: unknown;
  source?: unknown;
  sourceDigests?: unknown;
};

const allowedClassifications = new Set([
  "adversarial-synthetic",
  "redacted-placeholder",
  "synthetic",
]);
const adversarialFindingClasses = new Set<FindingClass>([
  "credential",
  "email_address",
  "home_path",
  "private_network",
  "resource_identifier",
  "transcript_content",
]);
const rasterExtensions = new Set([".bmp", ".jpeg", ".jpg", ".png", ".tif", ".tiff", ".webp"]);
const animatedExtensions = new Set([".avi", ".gif", ".m4v", ".mkv", ".mov", ".mp4", ".webm"]);
const audioExtensions = new Set([".mp3", ".wav"]);
const textExtensions = new Set([
  ".cjs", ".conf", ".css", ".csv", ".env", ".graphql", ".htm", ".html", ".ini", ".js", ".json",
  ".jsx", ".lock", ".md", ".mdx", ".mjs", ".properties", ".sh", ".svg", ".toml", ".ts", ".tsx",
  ".txt", ".xml", ".yaml", ".yml", ".zsh",
]);
const textBasenames = new Set(["CODEOWNERS", "Dockerfile", "LICENSE", "Makefile", "README"]);
const maxPublicationBytes = 32 * 1024 * 1024;
const supportedGeneratorRuntime = "bun-1.3.3";
// Reviewed public forms, stored without publication-sensitive literals.
// Identity normalization preserves case, punctuation and every raw code point.
// Entries require explicit operator approval; see docs/privacy-publication.md.
const approvedPublicCatalog = {
  normalization: "raw-utf8-v1",
  fingerprints: [
    { length: 68, sha256: "94fe8e32240db05f76805011538984216bb3ed169fa6f1213fd8eef2d334e39e" },
    { length: 35, sha256: "744b51cb35fea38e73df605c1b64cd2aa5f233402516e094478901cb8f0015ae" },
    { length: 27, sha256: "c5204f10f9eec435f271546178b18888798ea7f2eff2ae2b594c481bc2a72488" },
  ],
} as const;
const approvedPublicCandidateBoundary = /(^|[\t\n\v\f\r "'`(\[=:])(?=[a-z])/g;

// These predicates run on raw source, before decoding or NFKC can erase a
// neighbouring character. Quotes and balanced source wrappers must also have
// positive boundaries outside them; a quoted fragment cannot hide adjacency.
const approvedPublicLeftBoundary = /^[\t\n\v\f\r "'`(\[=:]$/;
const approvedPublicRightBoundary = /^[\t\n\v\f\r "'`)\],;]$/;

const approvedRawOuterLeft = /^[\t\n\v\f\r "'`(\[=:,{]$/;
const approvedRawOuterRight = /^[\t\n\v\f\r "'`)\],;:}>]$/;
const publicGroupClosing: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };

function approvedRawBoundaries(text: string, start: number, end: number): boolean {
  if ((start > 0 && !approvedPublicLeftBoundary.test(text[start - 1]))
    || (end < text.length && !approvedPublicRightBoundary.test(text[end]))) return false;
  const quote = text[start - 1];
  if ((quote === '"' || quote === "'" || quote === "`") && text[end] === quote) {
    return (start === 1 || approvedRawOuterLeft.test(text[start - 2]))
      && (end + 1 === text.length || approvedRawOuterRight.test(text[end + 1]));
  }
  return true;
}

function approvedRawGroupBoundaries(text: string, start: number, end: number | undefined, unsafeClosingSuffixStarts: ReadonlySet<number>, named: boolean): boolean {
  // The raw graph supplies the complete call/index/group span,
  // including other arguments and every enclosing wrapper. All of its edges
  // remain raw; normalization cannot turn a neighbour into an approved one.
  const before = start - 1;
  if (named && end === undefined) return false;
  // An unmatched closer cannot terminate ownership before a URI continuation.
  if (end !== undefined && unsafeClosingSuffixStarts.has(end)) return false;
  return (before < 0 || approvedRawOuterLeft.test(text[before]))
    && (end === undefined || end === text.length || approvedRawOuterRight.test(text[end]));
}

function approvedPublicBoundaryView(text: string, marker: string): { error: boolean; text: string } {
  const enclosingParenthesis = new RegExp(`\\(\\s*(${marker}\\d+${marker})\\s*\\)`, "g");
  let projected = text.normalize("NFKC");
  // These projections only remove syntax. Repeating them handles nested
  // wrappers, while the bound fails closed for pathological nesting.
  for (let pass = 0; pass < 16; pass += 1) {
    const next = projected
      .replaceAll(/\\(?:\r\n|[\n\r\u2028\u2029])/g, "")
      .replaceAll(/\$\{(?:[\s(]|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*[\r\n\u2028\u2029])*["'`]([^"'`]*?)["'`](?:[\s)]|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*[\r\n\u2028\u2029])*\}/g, "$1")
      .replaceAll(/["'`](?:[\s)]|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*[\r\n\u2028\u2029])*\+(?:[\s(]|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*[\r\n\u2028\u2029])*["'`]/g, "")
      .replaceAll(enclosingParenthesis, (match: string, value: string, offset: number, source: string) =>
        source[offset - 1] === "]" ? match : value);
    if (next === projected) return { error: false, text: projected };
    projected = next;
  }
  return { error: true, text: projected };
}

function replaceApprovedPublicValues(
  text: string,
  replace: (match: string, delimiter: string, offset: number) => string,
): string {
  const parts: string[] = [];
  let cursor = 0;
  for (const boundary of text.matchAll(approvedPublicCandidateBoundary)) {
    const offset = boundary.index;
    const delimiter = boundary[0];
    const start = offset + delimiter.length;
    if (offset < cursor) continue;
    // Longest first: an origin prefix must never mask a discovery URL tail.
    for (const fingerprint of approvedPublicCatalog.fingerprints) {
      const end = start + fingerprint.length;
      if (end > text.length || !approvedRawBoundaries(text, start, end)) continue;
      const value = text.slice(start, end);
      // Hash raw UTF-8 only after the strict raw boundary check. No decoding,
      // NFKC, case folding or compact normalization can create approval.
      if (createHash("sha256").update(value).digest("hex") !== fingerprint.sha256) continue;
      parts.push(text.slice(cursor, offset), replace(text.slice(offset, end), delimiter, offset));
      cursor = end;
      break;
    }
  }
  parts.push(text.slice(cursor));
  return parts.join("");
}

function maskApprovedPublicValues(text: string): string {
  // Mask before any decoding, case folding or markup projection. Delimiters
  // exclude host continuations, userinfo, ports, paths, query/fragment tails,
  // encodings and non-ASCII characters. Obfuscated spellings stay inspectable.
  // An unambiguous marker preserves each candidate's location through whole
  // source projections. Collisions conservatively withhold all exemptions.
  const marker = String.fromCharCode(0xe000);
  if (text.includes(marker)) return text;
  // Opaque schemes have no //, and a scheme ending at whitespace can resume
  // after decoding. Retain schemes at token/assignment/wrapper boundaries;
  // property/type colons are recognized as source syntax below.
  function enclosingUriStart(token: string): number | undefined {
    let start = -1;
    let boundary = false;
    // Walk each scheme run once. Retrying a greedy scheme regex at every
    // character in a long identifier makes a token with no scheme quadratic.
    for (let index = 0; index < token.length; index += 1) {
      const character = token[index];
      if (/[a-z]/i.test(character) && start < 0) {
        start = index;
        boundary = index === 0 || /[=,([{<]/.test(token[index - 1]);
      }
      if (character === ":" && start >= 0
        && (boundary || (token[index + 1] === "/" && token[index + 2] === "/"))) return start;
      if (!/[a-z0-9+.-]/i.test(character)) start = -1;
    }
    return undefined;
  }
  type OperandGroup = { delimiter: string; control?: boolean; attached: boolean; indexed?: boolean; parent?: OperandGroup };
  const candidates: Array<{ start: number; end: number; allowed: boolean; interpolatedLiteral: boolean; opensComment: boolean; closesComment: boolean; sourceColonValue: boolean; propertyKey: boolean; sourceCommentTail: boolean; sourceOptionalCall: boolean; sourceOptionalIndex: boolean; group?: OperandGroup }> = [];
  // Delimiters such as '=' or '(' inside a string do not end its URI.
  // Treat '#' in entities, member access or a private declaration as syntax.
  // Unclosed block comments and quoted tokens consume their remaining span once;
  // retrying a closing-delimiter search at each inner opener is quadratic.
  // Combining regex literals with quotes/comments exceeds the CPU growth
  // bound for large unclosed tokens under Bun 1.4. Read the same alternatives at
  // each possible opener, advancing past every complete token once.
  const regexContext = /(?<=(?:^|[=(:,;!&|?{*%^~<>]|(?<!\+)\+|(?<!-)-|(?<![.#\p{L}\p{N}_$])(?<!\.(?:[\s\p{Default_Ignorable_Code_Point}]|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*[\r\n\u2028\u2029])*)(?:return|throw|case|yield|await|typeof|void|delete|in|instanceof|of|else|do)\b)(?:[\t\n\v\f\r ]|\/\*[\s\S]*?\*\/)*)/uy;
  const regexBodyPart = /\\[^\r\n]|[^/\\\[\r\n]+/uy;
  function regexClassEnd(source: string, start: number): number | null {
    for (let index = start + 1; index < source.length; index += 1) {
      if (source[index] === "]") return index + 1;
      if (source[index] === "\r" || source[index] === "\n") return index;
      if (source[index] === "\\") {
        if (index + 1 === source.length || source[index + 1] === "\r" || source[index + 1] === "\n") return null;
        index += 1;
      }
    }
    return source.length;
  }
  const regexEnd = /\/[a-z]*|(?=[\r\n]|$)/uy;
  function regexToken(source: string, start: number): RegExpExecArray | null {
    const bodyStart = start + 1;
    if (source[bodyStart] === "/" || source[bodyStart] === "*") return null;
    let end = bodyStart;
    while (end < source.length) {
      if (source[end] === "[") {
        const classEnd = regexClassEnd(source, end);
        if (classEnd === null) break;
        end = classEnd;
      } else {
        regexBodyPart.lastIndex = end;
        const found = regexBodyPart.exec(source);
        if (!found) break;
        end += found[0].length;
      }
    }
    if (end === bodyStart) return null;
    regexEnd.lastIndex = end;
    const ending = regexEnd.exec(source);
    if (!ending) return null;
    return Object.assign([source.slice(start, end + ending[0].length)] as RegExpExecArray, { index: start, input: source });
  }
  const otherLiteral = /\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n\u2028\u2029]*|(?<![.&])#(?!(?:[xX][0-9a-fA-F]+|[0-9]+);|[\p{L}_$][\p{L}\p{N}_$]*\s*[=(;?.\[])[^\r\n]*|(?<![\p{L}\p{N}_$])--[^\r\n]*|"(?:\\(?:[\s\S]|$)|[^"\\\r\n\0])*(?:"|(?=[\r\n\0]|$))|(?<![\p{L}\p{N}_])(?:[uUrRbBfF]{1,2})?'(?:\\(?:[\s\S]|$)|[^'\\\r\n\0])*(?:'|(?=[\r\n\0]|$))|`(?:\\(?:[\s\S]|$)|[^`\\\0])*(?:`|(?=\0|$))/uy;
  const rawLiteral = /"(?:\\[\s\S]|[^"\\\r\n\0])*(?:"|(?=[\r\n\0]|$))|(?<![\p{L}\p{N}_])'(?:\\[\s\S]|[^'\\\r\n\0])*(?:'|(?=[\r\n\0]|$))|`(?:\\[\s\S]|[^`\\\0])*(?:`|(?=\0|$))/uy;
  function* literalMatches(source = text, comments = true): Generator<RegExpExecArray, undefined, number | undefined> {
    const openers = /\/|#|--|"|(?<![\p{L}\p{N}_])(?:[uUrRbBfF]{1,2})?'|`/gu;
    for (let opener = openers.exec(source); opener; opener = openers.exec(source)) {
      let token: RegExpExecArray | null = null;
      if (opener[0] === "/") {
        regexContext.lastIndex = opener.index;
        if (regexContext.test(source)) {
          token = regexToken(source, opener.index);
        }
      }
      if (!token) {
        const other = comments ? otherLiteral : rawLiteral;
        other.lastIndex = opener.index;
        token = other.exec(source);
      }
      if (token) {
        openers.lastIndex = token.index + token[0].length;
        const restart = yield token;
        if (restart !== undefined) openers.lastIndex = restart;
      } else {
        openers.lastIndex = opener.index + 1;
      }
    }
    return undefined;
  }
  const literals = literalMatches();
  let literal = literals.next().value;
  let previousLiteralEnd = 0;
  let syntaxCursor = 0;
  let previousSyntax = "";
  let precedingSyntax = "";
  let pendingAttachment = false;
  let compoundDepth: number | undefined;
  let lineStart = true;
  let uriCursor = 0;
  let tokenHierarchicalUri = false;
  let tokenOpaqueUri = false;
  let tokenEmail = false;
  let schemeRun = false;
  let schemeAtBoundary = false;
  // Candidates arrive in source order. Cache prefix classifications while
  // advancing once; a long unquoted token never needs another backwards scan.
  function advanceUriPrefix(end: number): void {
    while (uriCursor < end) {
      const index = uriCursor++;
      const character = text[index];
      if (/[\s"'`\0]/.test(character)) {
        tokenHierarchicalUri = tokenOpaqueUri = tokenEmail = schemeRun = false;
        continue;
      }
      if (character === "@") tokenEmail = true;
      if (/[a-z]/i.test(character) && !schemeRun) {
        schemeRun = true;
        schemeAtBoundary = index === 0 || /[\s"'`\0=,([{<]/.test(text[index - 1]);
      }
      if (character === ":" && schemeRun) {
        tokenOpaqueUri ||= schemeAtBoundary;
        tokenHierarchicalUri ||= text[index + 1] === "/" && text[index + 2] === "/";
      }
      if (!/[a-z0-9+.-]/i.test(character)) schemeRun = false;
    }
  }
  const operandGroups: OperandGroup[] = [];
  const closedGroups: OperandGroup[] = [];
  function skipSourceTrivia(before: number): number {
    for (;;) {
      while (before >= 0 && /[\s\p{Default_Ignorable_Code_Point}]/u.test(text[before])) before -= 1;
      const commentStart = rawTriviaEnds.get(before);
      if (commentStart === undefined) return before;
      before = commentStart - 1;
    }
  }
  function precedingSourceWord(before: number): string {
    before = skipSourceTrivia(before);
    const end = before + 1;
    while (before >= 0 && end - before <= 12 && /[A-Za-z]/.test(text[before])) before -= 1;
    if (before >= 0 && /[\p{L}\p{N}_$]/u.test(text[before])) return "";
    if (/[.#]/.test(text[skipSourceTrivia(before)] ?? "")) return "";
    return text.slice(before + 1, end);
  }
  // Retain enclosing operand context without rereading completed literals.
  // Comma/conditional operands are deliberately not evaluated for exemptions.
  function advanceSyntax(end: number): void {
    while (syntaxCursor < end) {
      const character = text[syntaxCursor++];
      if (/\s/.test(character)) {
        if (/[\r\n\u2028\u2029]/.test(character)) lineStart = true;
        continue;
      }
      // A new statement after a completed RHS ends root compound ownership.
      // Operators and conditional branches on the next line keep that RHS.
      if (lineStart && compoundDepth !== undefined && operandGroups.length <= compoundDepth
        && /[\p{L}\p{N}_$'"`)\]}]/u.test(previousSyntax) && /[\p{L}_$]/u.test(character)
        && !/^(?:as|satisfies|in|instanceof)\b/.test(text.slice(syntaxCursor - 1, syntaxCursor + 12))) compoundDepth = undefined;
      lineStart = false;
      if (character === "/") {
        // Classified regexes/comments are opaque literal spans. An remaining
        // slash is ambiguous source syntax (including control-flow regexes);
        // withhold the enclosing operand's exemption before any delimiter or
        // comment-looking bytes can disconnect it from a later continuation.
        const operandBefore = /[\p{L}\p{N}_$'"`)\]}]/u.test(previousSyntax)
          || (previousSyntax === "+" && precedingSyntax === "+")
          || (previousSyntax === "-" && precedingSyntax === "-");
        const regexContext = !operandBefore || closedGroups.some((group) => group.control)
          || /^(?:return|throw|case|yield|await|typeof|void|delete|in|instanceof|of|else|do)$/.test(precedingSourceWord(syntaxCursor - 2));
        if (regexContext) {
          const root = operandGroups[0];
          if (root) root.attached = true;
          for (const group of closedGroups) group.attached = true;
        }
      }
      if (character === "\\" && /[)\]}]/.test(text[syntaxCursor] ?? "")) {
        // A regex after comment/control-flow trivia can remain in this raw
        // syntax view. Its escaped closer must retain the surrounding operand.
        const group = operandGroups.at(-1);
        if (group) group.attached = true;
        syntaxCursor += 1;
        continue;
      }
      // Optional access keeps the receiver/operand across both characters.
      // Named properties transform a receiver like ordinary member access;
      // calls and indexes retain its ownership until their own suffix is read.
      const optionalStart = character === "?" && text[syntaxCursor] === ".";
      const optionalEnd = character === "." && previousSyntax === "?";
      if (optionalStart || optionalEnd) {
        if (optionalStart && previousSyntax === "'") pendingAttachment = true;
        if (optionalEnd && !/^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*[\r\n])*[([]/.test(text.slice(syntaxCursor))) {
          for (const group of closedGroups) group.attached = true;
        }
        precedingSyntax = previousSyntax;
        previousSyntax = character;
        continue;
      }
      if (/[)\]}]/.test(character)) {
        const group = operandGroups.at(-1);
        if (group && publicGroupClosing[group.delimiter] === character) {
          operandGroups.pop();
          closedGroups.push(group);
        } else if (group) {
          const root = operandGroups[0];
          root.attached = true;
        }
      } else {
        // An operator still attaches its operand when a callee name lies
        // before '('. A closed attached operand can itself be the callee of
        // the next call, as in an immediately invoked arrow function.
        pendingAttachment ||= closedGroups.some((group) => group.attached);
        if (/[+%*&^~|]/.test(character)
          || (previousSyntax === "<" && /[<>]/.test(character))) pendingAttachment = true;
        if (character === "." && previousSyntax === "'") pendingAttachment = true;
        if (character === "=") {
          pendingAttachment = /[+%.*]/.test(previousSyntax)
            || (previousSyntax === "<" && precedingSyntax === "<");
          if (pendingAttachment) compoundDepth ??= operandGroups.length;
        } else if (/[\0;,:?]/.test(character)) {
          pendingAttachment = false;
          if (/[\0;]/.test(character)
            || (character === "," && compoundDepth !== undefined && operandGroups.length <= compoundDepth)) compoundDepth = undefined;
        }
        if (/[+%.*&^~|<]/.test(character)) {
          for (const group of closedGroups) group.attached = true;
        }
        const control = character === "(" ? /^(?:if|while|for|with|switch|catch)$/.test(precedingSourceWord(syntaxCursor - 2))
          : character === "{" && closedGroups.some((group) => group.control);
        const calledGroups = /[([]/.test(character) ? closedGroups.slice() : [];
        closedGroups.length = 0;
        if (character === "\0") operandGroups.length = 0;
        else if (/[([{]/.test(character)) {
          const parent = operandGroups.at(-1);
          const group: OperandGroup = { delimiter: character, control, attached: parent?.attached === true || pendingAttachment || compoundDepth !== undefined
            || (/[+%.*&^~|<]/.test(previousSyntax) && !(previousSyntax === "." && precedingSyntax === "?"))
            || (previousSyntax === ">" && precedingSyntax === "<")
            || (previousSyntax === "$" && /[\p{L}\p{N}_./@)\]}-]/u.test(precedingSyntax))
            || operandGroups.length >= 16, indexed: character === "[" && calledGroups.length > 0, parent };
          // Keep returned/indexed literals connected to subsequent operands
          // so a suffix can revoke those literals' exemptions too.
          for (const callee of calledGroups) {
            // Invoking a computed property can transform its receiver. Its
            // literals are attached even if the argument has no explicit '+'.
            if (character === "(" && callee.indexed) callee.attached = true;
            callee.parent = group;
          }
          operandGroups.push(group);
          pendingAttachment = false;
        }
      }
      precedingSyntax = previousSyntax;
      previousSyntax = character;
    }
  }
  const rawTriviaEnds = new Map<number, number>();
  function completeLiteral(): void {
    if (!literal) return;
    if ((literal[0].startsWith("/*") && literal[0].endsWith("*/"))
      || (literal[0].startsWith("//") && text[literal.index - 1] !== ":")
      || /^(?:#|--)/.test(literal[0])) {
      rawTriviaEnds.set(literal.index + literal[0].length - 1, literal.index);
    }
    advanceSyntax(literal.index);
    syntaxCursor = literal.index + literal[0].length;
    if (!/^(?:\/[/*]|#|--)/.test(literal[0])) {
      previousLiteralEnd = syntaxCursor;
      previousSyntax = "'";
      precedingSyntax = "";
      lineStart = false;
      pendingAttachment = false;
      closedGroups.length = 0;
    }
    literal = literals.next().value;
  }
  let previousCommentStart = -1;
  let previousCommentCandidateEnd = 0;
  let openingCommentContentStart = -1;
  function rawInterpolationGroups(segment: string, start: number): boolean {
    // The raw template is opaque to the outer graph. Validate its expression's
    // wrappers separately, leaving comment contents opaque in this pass too.
    for (const token of segment.matchAll(/\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*[\r\n\u2028\u2029]|[()]/g)) {
      const index = start + token.index;
      if (token[0] === "(" && index > 0 && !approvedRawOuterLeft.test(text[index - 1])) return false;
      if (token[0] === ")" && index + 1 < text.length && !approvedRawOuterRight.test(text[index + 1])) return false;
    }
    return true;
  }
  const marked = replaceApprovedPublicValues(text, (match: string, delimiter: string, offset: number) => {
    const index = candidates.length;
    const end = offset + match.length;
    // A quoted value must occupy its entire literal. URI punctuation inside
    // that literal is a continuation, even when it also delimits source code.
    const quoted = /^["'`]$/.test(delimiter);
    const start = offset + delimiter.length;
    while (literal && literal.index + literal[0].length <= start) {
      completeLiteral();
    }
    advanceSyntax(literal ? Math.min(literal.index, start) : start);
    const inComment = literal !== undefined && /^(?:\/[/*]|#|--)/.test(literal[0])
      && literal.index <= start && literal.index + literal[0].length >= end;
    const unclosedComment = inComment && literal !== undefined && literal[0].startsWith("/*") && !literal[0].endsWith("*/");
    const commentLiteral = inComment && quoted && text[end] === delimiter;
    const closesComment = inComment && literal !== undefined && literal[0].startsWith("/*")
      && /^\s*\*\/$/.test(text.slice(end + (commentLiteral ? 1 : 0), literal.index + literal[0].length));
    if (inComment && literal !== undefined && previousCommentStart !== literal.index) {
      previousCommentStart = literal.index;
      previousCommentCandidateEnd = literal.index;
      const opening = /^\/\*+[\s*]*/.exec(literal[0]);
      openingCommentContentStart = opening ? literal.index + opening[0].length : -1;
    }
    const opensComment = inComment && start - (commentLiteral ? 1 : 0) === openingCommentContentStart;
    const insideLiteral = literal !== undefined && !inComment && literal.index < start && literal.index + literal[0].length >= end;
    const wholeLiteral = literal !== undefined && insideLiteral && literal.index + literal[0].search(/["'`]/) === start - 1 && literal.index + literal[0].length === end + 1;
    const expressionOffset = quoted && !wholeLiteral && insideLiteral && literal?.[0][0] === "`"
      ? text.slice(literal.index, offset).lastIndexOf("${") : -1;
    const expressionStart = literal !== undefined && expressionOffset >= 0 ? literal.index + expressionOffset : -1;
    const expressionPrefix = expressionStart >= 0 ? text.slice(expressionStart + 2, offset) : "";
    const expressionSuffix = expressionStart >= 0
      ? /^["'`](?:[\t\n\v\f\r )]|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*[\r\n\u2028\u2029])*\}/.exec(text.slice(end)) : null;
    const interpolatedLiteral = literal !== undefined && insideLiteral && literal[0][0] === "`" && expressionStart > literal.index
      && /^(?:[\t\n\v\f\r (]|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*[\r\n\u2028\u2029])*$/.test(expressionPrefix)
      && expressionSuffix !== null
      && rawInterpolationGroups(expressionPrefix, expressionStart + 2)
      && rawInterpolationGroups(expressionSuffix[0], end);
    // Unsupported expressions must not grant an exemption to a fragment.
    // A neighbouring '+' also covers typed operands that the projection
    // intentionally does not attempt to parse as a TypeScript expression.
    // Previous completed literals fence local syntax: their contents cannot
    // form a token next to this literal. Each inter-literal span is read once.
    const inspectLiteral = quoted && (wholeLiteral || interpolatedLiteral || commentLiteral);
    const prefixStart = interpolatedLiteral ? expressionStart + 2
      : commentLiteral ? Math.max(previousCommentStart, previousCommentCandidateEnd - 1)
        : Math.max(0, previousLiteralEnd - 1);
    const prefix = inspectLiteral ? (commentLiteral && opensComment ? delimiter : text.slice(prefixStart, start)) : "";
    if (commentLiteral) previousCommentCandidateEnd = end + 1;
    const literalPrefix = prefix.slice(0, -1).replace(/(?:\\(?:\r\n|[\n\r\u2028\u2029]))+$/, "");
    const stringPrefix = /(?:^|[\s=(:,\[{])[uUrRbBfF]{1,2}$/.test(literalPrefix);
    const literalTail = inspectLiteral && !closesComment ? text.slice(end + 1).replace(/^(?:\\(?:\r\n|[\n\r\u2028\u2029]))+/, "") : "";
    const assertion = /^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*[\r\n])*(?:as|satisfies)\s+(?:const|string)\b(?=(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*[\r\n])*(?:[;,\])}:+.!%]|$))/.exec(literalTail);
    const expressionTail = literalTail.slice(assertion?.[0].length ?? 0);
    const tailStart = (expressionTail[0] ?? "").normalize("NFKC");
    const propertyKey = /^\s*:/.test(expressionTail) && /[,{]\s*["']$/.test(prefix);
    const sourceCommentTail = inspectLiteral && /^(?:\s|[)\]}])*(?:\/\*|\/\/)/.test(literalTail);
    const sourceOptionalCall = inspectLiteral && /\?\.\s*\(\s*$/.test(literalPrefix);
    const sourceOptionalIndex = inspectLiteral && /^\s*\]\s*\?\.\s*\[/.test(expressionTail);
    const expressionFragment = inspectLiteral && (
      operandGroups.at(-1)?.attached === true
      || (!stringPrefix && /[\p{L}\p{N}_./@$\\)\]}-]/u.test((literalPrefix.at(-1) ?? "").normalize("NFKC")))
      || /(?<!=)>(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*[\r\n\u2028\u2029])*["'`]$/.test(prefix)
      || /["'`](?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*[\r\n]|#[^\r\n]*[\r\n]|--[^\r\n]*[\r\n])*(?:[uUrRbBfF]{1,2})?["'`]$/.test(prefix)
      || /^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*[\r\n]|#[^\r\n]*[\r\n]|--[^\r\n]*[\r\n])*(?:[uUrRbBfF]{1,2})?["'`]/.test(expressionTail)
      || /^[\p{L}\p{N}_./@"'`%&#?$=\\\[{-]/u.test(tailStart)
      || (!propertyKey && tailStart === ":")
      || /(?:[+%*&^~]|(?<!\?)\.{1,2}|\|{2}|<<|<>)(?:[\s(]|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*[\r\n\u2028\u2029]|#[^\r\n]*[\r\n]|--[^\r\n]*[\r\n])*(?:[uUrRbBfF]{1,2})?["'`]$/.test(prefix)
      || /^(?:[\s)]|\/\*[\s\S]*?\*\/|\/\/[^\r\n\u2028\u2029]*[\r\n\u2028\u2029]|#[^\r\n]*[\r\n]|--[^\r\n]*[\r\n])*(?:[+!.%*&^~]|\|{2}|<<|<>|(?:as|satisfies)\b)/.test(expressionTail));
    // A bare URL can also contain source-shaped delimiters. Its scheme or
    // email prefix still belongs to the same whitespace-delimited token.
    advanceUriPrefix(offset);
    const typedTail = inspectLiteral ? literalPrefix.trimEnd() : "";
    let typedAssignment = false;
    if (typedTail.endsWith("=")) {
      // A matching declaration cannot cross an earlier '=' or statement end.
      // Restrict the scan to that final span instead of retrying every prefix.
      const boundary = Math.max(typedTail.lastIndexOf("=", typedTail.length - 2), typedTail.lastIndexOf(";")) + 1;
      typedAssignment = /\b(?:const|let|var)\s+[\p{L}_$][\p{L}\p{N}_$]*\s*:[^=;]*=$/u.test(typedTail.slice(boundary));
    }
    const sourceColonValue = inspectLiteral && /(?:[{,]\s*[\p{L}_$][\p{L}\p{N}_$]*\s*:\s*(?:[\[{]\s*)*|\b(?:const|let|var)\s+[\p{L}_$][\p{L}\p{N}_$]*\s*:\s*)$/u.test(literalPrefix);
    const uriPrefix = !/[\s\0]/.test(delimiter)
      && (tokenHierarchicalUri
        || (!typedAssignment && !sourceColonValue && tokenOpaqueUri)
        || tokenEmail || text[offset - 1] === ".");
    const matchingClose = (delimiter === "(" && text[end] === ")")
      || (delimiter === "[" && text[end] === "]");
    const wrapperTail = matchingClose && !(delimiter === "[" && text[end + 1] === "(")
      && !/^(?:[)\]}>;,]*(?:$|\s))/.test(text.slice(end + 1));
    const continued = wrapperTail || (/^[;,"'`\]}>)]$/.test(text[end] ?? "") && !matchingClose
      && end + 1 < text.length && !approvedPublicRightBoundary.test(text[end + 1]));
    // Bare operands (for example here-doc bodies) also inherit their enclosing
    // attachment; source quotes are not required to retain that ownership.
    candidates.push({ start, end, interpolatedLiteral, opensComment, closesComment, sourceColonValue, propertyKey, sourceCommentTail, sourceOptionalCall, sourceOptionalIndex, group: operandGroups.at(-1),
      allowed: approvedRawBoundaries(text, start, end) && !unclosedComment && (inComment || (!pendingAttachment && compoundDepth === undefined)) && (quoted
        ? text[end] === delimiter && !uriPrefix && !expressionFragment && (wholeLiteral || interpolatedLiteral || commentLiteral)
        : !continued && !insideLiteral && !uriPrefix) });
    return `${delimiter}${marker}${index}${marker}`;
  });
  // Later checks only withhold approval. With no eligible candidate, keep
  // the original text without building raw ownership and decoded projections.
  if (!candidates.some((candidate) => candidate.allowed)) return text;
  while (literal) completeLiteral();
  advanceSyntax(text.length);
  // Validate raw wrapper spans independently of source comments and URI
  // syntax. In particular, the // in a bare HTTPS origin must never hide a
  // closing delimiter or the character outside it. Quoted contents are
  // opaque; enclosing groups still belong to every value inside the quote.
  const rawComments = [...rawTriviaEnds].map(([last, start]) => ({ start, end: last + 1 }));
  function* rawQuoteMatches(): Generator<RegExpMatchArray> {
    let start = 0;
    // A comment's unmatched quote ends at that comment, so it cannot swallow
    // the next real call. Keep quotes within comments for their own raw spans.
    for (const comment of [...rawComments, { start: text.length, end: text.length }]) {
      for (const end of [comment.start, comment.end]) {
        const segment = text.slice(start, end);
        const quotes = literalMatches(segment, false);
        let next = quotes.next();
        while (!next.done) {
          const quote = next.value;
          if (quote[0].startsWith("/")) {
            // Segmentation fences unmatched comment quotes, but cannot turn a
            // property after that comment into a statement-start keyword.
            regexContext.lastIndex = start + quote.index;
            if (!regexContext.test(text) || !regexToken(text, start + quote.index)) {
              next = quotes.next(quote.index + 1);
              continue;
            }
          }
          quote.index += start;
          yield quote;
          next = quotes.next();
        }
        start = end;
      }
    }
  }
  const rawQuotes = rawQuoteMatches();
  let rawQuote = rawQuotes.next().value;
  let containingRawQuote: { start: number; end: number; quote: string; tagged: boolean } | undefined;
  let rawCursor = 0;
  type RawGroup = { delimiter: string; start: number; envelopeStart: number; end?: number; attached: boolean; parent?: RawGroup };
  const rawGroups: RawGroup[] = [];
  // Resolve closing runs once. Rechecking every nested group's remaining
  // suffix would rescan a long run of delimiters quadratically.
  const unsafeClosingSuffixStarts = new Set<number>();
  for (const run of text.matchAll(/[)\]}]+/g)) {
    const after = run.index + run[0].length;
    if (after === text.length || approvedRawOuterRight.test(text[after])) continue;
    for (let offset = 0; offset < run[0].length; offset += 1) unsafeClosingSuffixStarts.add(run.index + offset);
  }
  const completedRawGroups = new Map<number, RawGroup>();
  const candidateRawGroups = new Map<(typeof candidates)[number], RawGroup>();
  let rawCommentCursor = 0;
  let rawCommentFrame: { end: number; depth: number; completed: Map<number, RawGroup> } | undefined;
  const rawEncodedTriviaStarts = new Map<number, number | null>();
  function encodedTriviaStart(end: number): number | null {
    if (text[end] !== ";") return null;
    const cached = rawEncodedTriviaStarts.get(end);
    if (cached !== undefined) return cached;
    let start = end;
    while (start > 0 && !/[\t\n\v\f\r "'`()\[\]{},=]/.test(text[start - 1])) start -= 1;
    const token = text.slice(start, end + 1);
    const decoded = decodeSensitiveText(token, true, undefined, true);
    // Decoding can only withhold approval here. Keep encoded separators from
    // making a call look standalone after the normal inspection views decode it.
    const result = decoded.error || (decoded.text !== token && /[\s\p{Default_Ignorable_Code_Point}]$/u.test(decoded.text))
      ? start : null;
    rawEncodedTriviaStarts.set(end, result);
    return result;
  }
  function skipRawTrivia(before: number): { before: number; disallowedTrivia: boolean } {
    // Trivia belongs inside the raw callee span. Its Unicode bytes stay intact;
    // the callee's outer neighbours still use the strict ASCII boundary rules.
    let disallowedTrivia = false;
    for (;;) {
      while (before >= 0 && /[\s\p{Default_Ignorable_Code_Point}]/u.test(text[before])) {
        disallowedTrivia ||= text.charCodeAt(before) > 0x7f;
        before -= 1;
      }
      let commentStart = rawTriviaEnds.get(before);
      // A source-shaped block comment may also occur inside a prose/line
      // comment. Its closing bytes still separate a raw callee from its group.
      // Prefer the lexical block span when available; cache a nested span once.
      if (text[before] === "/" && text[before - 1] === "*"
        && (commentStart === undefined || !text.startsWith("/*", commentStart))) {
        const blockStart = text.lastIndexOf("/*", before - 1);
        if (blockStart >= 0 && (commentStart === undefined || blockStart > commentStart)) {
          commentStart = blockStart;
          rawTriviaEnds.set(before, blockStart);
        }
      }
      if (commentStart === undefined) {
        const encodedStart = encodedTriviaStart(before);
        if (encodedStart === null) return { before, disallowedTrivia };
        disallowedTrivia = true;
        before = encodedStart - 1;
        continue;
      }
      before = commentStart - 1;
    }
  }
  function rawCalleeBefore(start: number): { before: number; disallowedTrivia: boolean } {
    const initial = skipRawTrivia(start - 1);
    let { before, disallowedTrivia } = initial;
    for (;;) {
      const end = before;
      while (before >= 0 && /[A-Za-z0-9_$?.]/.test(text[before])) before -= 1;
      if (before === end) return { before, disallowedTrivia };
      const member = /^[?.]$/.test(text[before + 1]);
      const previous = skipRawTrivia(before);
      // Trivia inside member access belongs to the callee too. An unrelated
      // preceding identifier remains outside this raw call/index envelope.
      if (!member && text[previous.before] !== ".") return { before, disallowedTrivia };
      disallowedTrivia ||= previous.disallowedTrivia;
      before = previous.before;
    }
  }
  // A Markdown link with an unquoted HTTP destination puts the rest of its
  // physical line inside // in the JavaScript lexical view. Inline code in
  // that prose cannot be an executable tag. Do not generalize this to links
  // containing quotes, escapes, comments or a subsequent physical line.
  const markdownProseTemplateStarts = new Set<number>();
  for (const prose of text.matchAll(/^[\t ]*(?:[\p{L}\p{N}_-][\p{L}\p{N}_ -]*:[\t ]*)?\[[\p{L}\p{N}_ -]+\]\(https?:\/\/[-a-zA-Z0-9.:/_?=&%#]+\)(?:[\t ]+[\p{L}\p{N}_-]+)*[\t ]+`/gmu)) {
    markdownProseTemplateStarts.add(prose.index + prose[0].length - 1);
  }
  function advanceRawGroups(end: number): void {
    while (rawCursor < end) {
      if (rawCommentFrame && rawCursor >= rawCommentFrame.end) {
        rawGroups.length = rawCommentFrame.depth;
        rawCommentFrame = undefined;
      }
      const comment = rawComments[rawCommentCursor];
      if (comment && rawCursor === comment.start) {
        rawCommentFrame = { end: comment.end, depth: rawGroups.length, completed: new Map() };
        rawCommentCursor += 1;
      }
      if (rawQuote && rawCursor === rawQuote.index) {
        const template = rawQuote[0][0] === "`";
        let tagged = false;
        if (template) {
          const calleeSpan = rawCalleeBefore(rawQuote.index);
          const completed = rawCommentFrame?.completed ?? completedRawGroups;
          const callee = completed.get(calleeSpan.before);
          const preceding = skipRawTrivia(rawQuote.index - 1);
          // Tag ownership depends on the immediately preceding expression,
          // after trivia, in every statement/keyword context. Looking before
          // the tag for an operand introducer loses ownership at control flow,
          // export and commented keywords. Ambiguous expression endings also
          // withhold approval; this is a publication lexer, not an evaluator.
          const finalUnit = text.charCodeAt(preceding.before);
          const expressionEnd = text.slice(preceding.before - (finalUnit >= 0xdc00 && finalUnit <= 0xdfff ? 1 : 0), preceding.before + 1);
          // A slash can end an unflagged regex. When source context cannot
          // distinguish it from division, neither interpretation grants prose.
          tagged = !markdownProseTemplateStarts.has(rawQuote.index)
            && (callee !== undefined || /[$_\u200c\u200d\p{ID_Continue})\]}>'"`!/]/u.test(expressionEnd));
          // A call or computed receiver used as a tag transforms its result.
          // Keep that ownership attached to values in its completed arguments.
          if (callee) callee.attached = true;
        }
        containingRawQuote = { start: rawQuote.index, end: rawQuote.index + rawQuote[0].length, quote: rawQuote[0][0], tagged };
        rawCursor += rawQuote[0].length;
        rawQuote = rawQuotes.next().value;
        continue;
      }
      const character = text[rawCursor++];
      if (character === "\\" && /[)\]}]/.test(text[rawCursor] ?? "")) {
        // Escaped regex closers cannot close their enclosing call/group.
        const group = rawGroups.at(-1);
        if (group) group.attached = true;
        rawCursor += 1;
        continue;
      }
      if (/[([{]/.test(character)) {
        const start = rawCursor - 1;
        const calleeSpan = /[([]/.test(character) ? rawCalleeBefore(start) : { before: start - 1, disallowedTrivia: false };
        const { before } = calleeSpan;
        const completed = rawCommentFrame?.completed ?? completedRawGroups;
        const callee = completed.get(before);
        const namedCallee = before < skipRawTrivia(start - 1).before;
        const unicodeCallee = before >= 0 && text.charCodeAt(before) > 0x7f && /[\p{L}\p{N}]/u.test(text[before]);
        // A standalone group keeps its own opening edge (for example an arrow
        // callback body). Calls/indexes retain their named or returned callee.
        const envelopeStart = callee?.envelopeStart ?? (namedCallee || unicodeCallee ? before + 1 : start);
        rawGroups.push({ delimiter: character, start, envelopeStart, attached: calleeSpan.disallowedTrivia, parent: rawGroups.at(-1) });
      } else if (/[)\]}]/.test(character)) {
        // Source-comment delimiters cannot close a surrounding code group or
        // become a returned callee after the comment. Their own groups still
        // fence public occurrences inside the comment.
        if (rawCommentFrame && rawGroups.length <= rawCommentFrame.depth) continue;
        const group = rawGroups.at(-1);
        if (group) {
          if (publicGroupClosing[group.delimiter] !== character) {
            group.attached = true;
            // Revoke every enclosing operand through its root. Comment-owned
            // groups retain their own root without changing surrounding code.
            const root = rawGroups[rawCommentFrame?.depth ?? 0];
            if (root) root.attached = true;
            continue;
          }
          rawGroups.pop();
          group.end = rawCursor;
          (rawCommentFrame?.completed ?? completedRawGroups).set(rawCursor - 1, group);
        }
      }
    }
  }
  for (const candidate of candidates) {
    advanceRawGroups(candidate.start);
    if (containingRawQuote && candidate.start > containingRawQuote.start && candidate.start < containingRawQuote.end) {
      const ownQuote = text[candidate.start - 1];
      const quotedValue = /^["'`]$/.test(ownQuote) && text[candidate.end] === ownQuote;
      const completeValue = containingRawQuote.start === candidate.start - 1 && containingRawQuote.end === candidate.end + 1;
      const templateValue = containingRawQuote.quote === "`" && quotedValue && candidate.interpolatedLiteral;
      if ((!completeValue && !templateValue)
        || containingRawQuote.tagged
        || (containingRawQuote.start > 0 && !approvedRawOuterLeft.test(text[containingRawQuote.start - 1]))
        || (containingRawQuote.end < text.length && !approvedRawOuterRight.test(text[containingRawQuote.end]))) candidate.allowed = false;
    }
    const group = rawGroups.at(-1);
    if (group) candidateRawGroups.set(candidate, group);
  }
  advanceRawGroups(text.length);
  const rawAttachments = new Map<RawGroup, boolean>();
  for (const candidate of candidates) {
    const visited: RawGroup[] = [];
    let attached = false;
    for (let group = candidateRawGroups.get(candidate); group; group = group.parent) {
      const cached = rawAttachments.get(group);
      if (cached !== undefined) {
        attached = cached;
        break;
      }
      visited.push(group);
      if (group.attached || !approvedRawGroupBoundaries(text, group.envelopeStart, group.end, unsafeClosingSuffixStarts, group.envelopeStart !== group.start)) {
        attached = true;
        break;
      }
    }
    for (const group of visited) rawAttachments.set(group, attached);
    if (attached) candidate.allowed = false;
  }
  // The graph is final now. Memoize inherited attachment so a chain of calls
  // containing many approved literals is traversed once instead of per literal.
  const attachments = new Map<OperandGroup, boolean>();
  for (const candidate of candidates) {
    const visited: OperandGroup[] = [];
    let attached = false;
    for (let group = candidate.group; group; group = group.parent) {
      const cached = attachments.get(group);
      if (cached !== undefined) {
        attached = cached;
        break;
      }
      visited.push(group);
      if (group.attached) {
        attached = true;
        break;
      }
    }
    for (const group of visited) attachments.set(group, attached);
    if (attached) candidate.allowed = false;
  }
  const original = sensitiveTextViews(text);
  if (original.error || original.views.some((view) => view.includes(marker))) return text;
  const { error, views } = sensitiveTextViews(marked.replaceAll("\0", " "), marker);
  if (error) return text;
  // Process complete views once: splitting them at a candidate breaks link
  // parsing and repeated prefix/suffix projections have quadratic cost.
  const leftBoundary = approvedPublicLeftBoundary;
  const rightBoundary = approvedPublicRightBoundary;
  for (const view of views) {
    const normalized = view.normalize("NFKC");
    // Keep enclosing schemes across quoted payloads, including JSON. Blank
    // unrelated literal contents without introducing whitespace. A quoted
    // fragment joined to another payload directly or by concealed whitespace
    // retains its contents, so decoded quotes cannot erase a scheme or mailbox prefix.
    const markerOrCharacter = new RegExp(`${marker}\\d+${marker}|[\\s\\S]`, "g");
    let uriContext = normalized.replaceAll(/"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/g,
      (value, offset: number) => {
        let next = offset + value.length;
        let concealed = false;
        while (/[)\]}>]/.test(normalized[next] ?? "")) next += 1;
        const afterWrapper = next;
        while (next < normalized.length && /\s/.test(normalized[next])) {
          concealed ||= /[^\S ]/.test(normalized[next]);
          next += 1;
        }
        if ((next === afterWrapper || concealed) && !value.includes(marker)
          && (normalized[next] === marker || /["'`([{<]/.test(normalized[next] ?? ""))) return value.slice(1, -1);
        return value.replaceAll(markerOrCharacter, (part) => part.startsWith(marker) ? part : "\0");
      });
    const blankSyntax = (value: string) => value.replaceAll(/\S/g, "\0");
    // Remove just verified source colons. Any earlier enclosing scheme stays
    // inspectable, even when its payload resembles an object or a type.
    uriContext = uriContext
      .replaceAll(new RegExp(`(?<![\\p{L}\\p{N}_$])([\\p{L}_$][\\p{L}\\p{N}_$]*\\s*:\\s*)\\0*${marker}(\\d+)${marker}`, "gu"),
        (value, colon: string, index: string) => candidates[Number(index)].sourceColonValue
          ? blankSyntax(colon) + value.slice(colon.length) : value)
      .replaceAll(/[,{]\s*[\p{L}_$][\p{L}\p{N}_$]*\s*:\s*(?=[\[{\0])/gu, blankSyntax)
      .replaceAll(/\b(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*\s*:)/gu,
        (value, colon: string) => value.replace(colon, blankSyntax(colon)))
      .replaceAll(/\s+/g, (whitespace) => /[^\S ]/.test(whitespace) ? "" : whitespace);
    for (const token of uriContext.matchAll(/\S+/g)) {
      const scheme = enclosingUriStart(token[0]);
      const mailbox = token[0].indexOf("@");
      const owner = Math.min(scheme ?? Infinity, mailbox >= 0 ? mailbox : Infinity);
      if (!Number.isFinite(owner)) continue;
      for (const occurrence of token[0].matchAll(new RegExp(`${marker}(\\d+)${marker}`, "g"))) {
        // A later Markdown destination does not own an earlier link label.
        if (occurrence.index > owner) candidates[Number(occurrence[1])].allowed = false;
      }
    }
    for (const occurrence of normalized.matchAll(new RegExp(`${marker}(\\d+)${marker}`, "g"))) {
      const start = occurrence.index;
      const end = start + occurrence[0].length;
      // Look through the candidate's own quote and neighbouring quoted
      // fragments at direct adjacency or across concealed whitespace. Source
      // terminators and ordinary prose whitespace retain their existing boundaries.
      const ownQuote = /["'`]/.test(normalized[start - 1] ?? "") && normalized[start - 1] === normalized[end];
      let fragmentBefore = start - (ownQuote ? 2 : 1);
      let fragmentAfter = end + (ownQuote ? 1 : 0);
      const wrapperPairs: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">", '"': '"', "'": "'", "`": "`" };
      // Expand only complete wrappers enclosing this candidate. Unsupported
      // depth withholds its exemption, just like the source operand scanner.
      for (let depth = 0; ; depth += 1) {
        let left = fragmentBefore;
        let right = fragmentAfter;
        while (left >= 0 && /\s/.test(normalized[left])) left -= 1;
        while (right < normalized.length && /\s/.test(normalized[right])) right += 1;
        if (!wrapperPairs[normalized[left]] || wrapperPairs[normalized[left]] !== normalized[right]) break;
        if (depth >= 16) {
          candidates[Number(occurrence[1])].allowed = false;
          break;
        }
        fragmentBefore = left - 1;
        fragmentAfter = right + 1;
      }
      const beforeQuote = fragmentBefore;
      const afterQuote = fragmentAfter;
      while (fragmentBefore >= 0 && /\s/.test(normalized[fragmentBefore])) fragmentBefore -= 1;
      while (fragmentAfter < normalized.length && /\s/.test(normalized[fragmentAfter])) fragmentAfter += 1;
      const concealedBefore = /[^\S ]/.test(normalized.slice(fragmentBefore + 1, beforeQuote + 1));
      const concealedAfter = /[^\S ]/.test(normalized.slice(afterQuote, fragmentAfter));
      // Ignorable removal can leave no whitespace at all. Expanded source
      // quotes and wrappers must still expose the surrounding ownership.
      const joinedBefore = fragmentBefore === beforeQuote || concealedBefore;
      const joinedAfter = fragmentAfter === afterQuote || concealedAfter;
      if (joinedBefore) {
        while (/[\s"'`)\]}>]/.test(normalized[fragmentBefore] ?? "")) fragmentBefore -= 1;
      }
      const quotedSuffix = joinedAfter && /["'`([{<]/.test(normalized[fragmentAfter] ?? "");
      if (quotedSuffix) {
        while (/[\s"'`([{<]/.test(normalized[fragmentAfter] ?? "")) fragmentAfter += 1;
      }
      let fragmentPrefixRun = fragmentBefore;
      let fragmentSuffixRun = fragmentAfter;
      while (fragmentPrefixRun >= 0 && /[-_]/.test(normalized[fragmentPrefixRun])) fragmentPrefixRun -= 1;
      while (fragmentSuffixRun < normalized.length && /[-_]/.test(normalized[fragmentSuffixRun])) fragmentSuffixRun += 1;
      const uriSuffix = (quotedSuffix
        ? /[.@/:?#;,!$&*+=%()\\]/.test(normalized[fragmentAfter] ?? "")
        : /[.@/:?#!$&*+=%\\]/.test(normalized[fragmentAfter] ?? ""))
        || (fragmentSuffixRun > fragmentAfter && /[\p{L}\p{N}]/u.test(normalized[fragmentSuffixRun] ?? ""));
      const sourceSuffixBoundary = candidates[Number(occurrence[1])].closesComment
        || (normalized[fragmentAfter] === ":" && candidates[Number(occurrence[1])].propertyKey)
        || (normalized[fragmentAfter] === "/" && candidates[Number(occurrence[1])].sourceCommentTail)
        || (normalized.slice(fragmentAfter, fragmentAfter + 2) === "?."
          && candidates[Number(occurrence[1])].sourceOptionalIndex);
      // Verified optional-call/index syntax keeps standalone operands valid.
      // Decoded punctuation cannot introduce these source-only boundaries.
      const sourcePrefixBoundary = normalized[fragmentBefore] === "."
        && normalized[fragmentBefore - 1] === "?" && candidates[Number(occurrence[1])].sourceOptionalCall;
      if ((joinedBefore && (/[.@/]/.test(normalized[fragmentBefore] ?? "")
        || (fragmentPrefixRun < fragmentBefore && /[\p{L}\p{N}]/u.test(normalized[fragmentPrefixRun] ?? "")))
        && !(normalized[fragmentBefore] === "/" && candidates[Number(occurrence[1])].opensComment)
        && !sourcePrefixBoundary)
        || (joinedAfter && uriSuffix && !sourceSuffixBoundary)) {
        candidates[Number(occurrence[1])].allowed = false;
      }
      // Non-space whitespace can split an email/host/URI, including decoded
      // tabs and Unicode line separators. Ordinary spaces still delimit prose.
      let before = start - 1;
      let after = end;
      while (before >= 0 && /\s/.test(normalized[before])) before -= 1;
      while (after < normalized.length && /\s/.test(normalized[after])) after += 1;
      let prefixRun = before;
      let suffixRun = after;
      while (prefixRun >= 0 && /[-_]/.test(normalized[prefixRun])) prefixRun -= 1;
      while (suffixRun < normalized.length && /[-_]/.test(normalized[suffixRun])) suffixRun += 1;
      const splitBefore = /[^\S ]/.test(normalized.slice(before + 1, start));
      let previousToken = before;
      if (splitBefore && /[=:?#&;,]/.test(normalized[before] ?? "")) {
        while (previousToken >= 0 && !/\s/.test(normalized[previousToken])) previousToken -= 1;
      }
      const splitUriPrefix = previousToken < before
        && enclosingUriStart(normalized.slice(previousToken + 1, before + 1)) !== undefined;
      if ((start > 0 && !leftBoundary.test(normalized[start - 1]))
        || (end < normalized.length && !rightBoundary.test(normalized[end]))
        || (before >= 0 && (/[.@/]/.test(normalized[before])
          || (prefixRun < before && /[\p{L}\p{N}]/u.test(normalized[prefixRun] ?? ""))
          || (splitUriPrefix && /[=:?#&;,]/.test(normalized[before])))
          && splitBefore
          && !(normalized[before] === "/" && candidates[Number(occurrence[1])].opensComment))
        || (after < normalized.length && (/[.@/:?#;,!$&*+=%()\\]/.test(normalized[after])
          || (suffixRun > after && /[\p{L}\p{N}]/u.test(normalized[suffixRun] ?? "")))
          && /[^\S ]/.test(normalized.slice(end, after))
          // A verified closing comment delimiter supplies the source boundary.
          && !candidates[Number(occurrence[1])].closesComment)) {
        candidates[Number(occurrence[1])].allowed = false;
      }
    }
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const candidate of candidates) {
    parts.push(text.slice(cursor, candidate.start), candidate.allowed ? " " : text.slice(candidate.start, candidate.end));
    cursor = candidate.end;
  }
  parts.push(text.slice(cursor));
  return parts.join("");
}

type SafePathResult = {
  metadata?: ReturnType<typeof lstatSync>;
  status: "missing" | "safe" | "symlink";
};

type MediaKind = "animated" | "audio" | "png" | "raster";

function safePath(path: string): SafePathResult {
  const absolute = resolve(path);
  const root = parse(absolute).root;
  let current = root;
  let metadata: ReturnType<typeof lstatSync>;
  try {
    metadata = lstatSync(root);
  } catch {
    return { status: "missing" };
  }
  if (metadata.isSymbolicLink()) return { status: "symlink" };
  const segments = relative(root, absolute).split(sep).filter(Boolean);
  for (const segment of segments) {
    current = join(current, segment);
    try {
      metadata = lstatSync(current);
    } catch {
      return { status: "missing" };
    }
    if (metadata.isSymbolicLink()) return { status: "symlink" };
  }
  return { metadata, status: "safe" };
}

type PreparedKnownValue = Readonly<{
  exactOnly?: boolean;
  primary: string;
  fingerprintNeedle: string;
  fingerprint?: KnownValueFingerprint;
}>;

function loadKnownValues(): { error: boolean; fingerprints: KnownValueFingerprint[]; values: PreparedKnownValue[] } {
  let values: KnownValue[];
  try {
    const format = process.env.LLV_PRIVACY_KNOWN_VALUES_FORMAT ?? "plain";
    if (format !== "plain" && format !== "jsonl") throw new Error("invalid known-value format");
    const jsonLines = format === "jsonl";
    values = parseKnownValues(process.env.LLV_PRIVACY_KNOWN_VALUES ?? "", jsonLines);
    const file = process.env.LLV_PRIVACY_KNOWN_VALUES_FILE;
    if (file) values.push(...parseKnownValues(readSafeRegularFile(file).toString("utf8"), jsonLines));
    values = values.filter((entry) => entry.value.length >= 4);
  } catch {
    return { error: true, fingerprints: [], values: [] };
  }
  const fingerprints = new Map<string, KnownValueFingerprint>();
  const preparedValues: PreparedKnownValue[] = [];
  for (const value of values) {
    // Ordinary primary lookup historically lowercases without NFKC. Exact
    // lookup and fingerprint lookup have their own normalization policies.
    const primary = (value.exactOnly ? value.value.normalize("NFKC") : value.value).toLocaleLowerCase("en-US");
    const fingerprintNeedle = value.exactOnly ? primary : compactSensitiveText(value.value);
    const fingerprint = fingerprintOfNormalizedValue(fingerprintNeedle, value.exactOnly);
    if (fingerprint) fingerprints.set(fingerprintKey(fingerprint), fingerprint);
    preparedValues.push({ exactOnly: value.exactOnly, primary, fingerprint, fingerprintNeedle });
  }
  // Only the command supplies a default. Importers keep their existing
  // environment-driven policy, and an explicit empty value disables it.
  const fingerprintFile = process.env.LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE
    ?? (import.meta.main && process.argv.includes("--require-known-values")
      ? join(import.meta.dir, "privacy-known-value-fingerprints.json") : undefined);
  if (fingerprintFile) {
    try {
      const catalog = JSON.parse(readSafeRegularFile(fingerprintFile).toString("utf8")) as {
        fingerprints?: unknown;
        normalization?: unknown;
        schemaVersion?: unknown;
      };
      if (catalog.schemaVersion !== 1 || catalog.normalization !== "nfkc-lower-alnum-v1" || !Array.isArray(catalog.fingerprints)) {
        return { error: true, fingerprints: [], values: [] };
      }
      for (const candidate of catalog.fingerprints) {
        if (typeof candidate !== "object" || candidate === null) return { error: true, fingerprints: [], values: [] };
        const fingerprint = candidate as Partial<KnownValueFingerprint>;
        if (!Number.isSafeInteger(fingerprint.length) || (fingerprint.length ?? 0) < 4 || (fingerprint.length ?? 0) > 512) {
          return { error: true, fingerprints: [], values: [] };
        }
        if (typeof fingerprint.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint.sha256)) {
          return { error: true, fingerprints: [], values: [] };
        }
        if (fingerprint.exactOnly !== undefined && typeof fingerprint.exactOnly !== "boolean") {
          return { error: true, fingerprints: [], values: [] };
        }
        const valid = fingerprint as KnownValueFingerprint;
        fingerprints.set(fingerprintKey(valid), valid);
      }
    } catch {
      return { error: true, fingerprints: [], values: [] };
    }
  }
  return {
    error: false,
    fingerprints: [...fingerprints.values()],
    values: preparedValues,
  };
}

function compileKnownValues() {
  const known = loadKnownValues();
  return {
    error: known.error,
    hasFingerprints: known.fingerprints.length > 0,
    compactFingerprints: compileFingerprintPlan(known, false),
    exactFingerprints: compileFingerprintPlan(known, true),
    primary: compilePrivacyLiterals(known.values.filter(entry => !entry.exactOnly).map(entry => entry.primary)),
    exact: compilePrivacyLiterals(known.values.filter(entry => entry.exactOnly).map(entry => entry.primary)),
  };
}

let knownValues: ReturnType<typeof compileKnownValues>;
// A file finding is checked once during inspection and again while producing
// per-line notices. The prepared text is shared across those views; cache the
// config-specific match so fingerprint windows are not hashed twice.
const knownValueMatches = new WeakMap<object, boolean>();

function extensionMediaKind(path: string): MediaKind | undefined {
  const extension = extname(path).toLowerCase();
  if (extension === ".png") return "png";
  if (rasterExtensions.has(extension)) return "raster";
  if (animatedExtensions.has(extension)) return "animated";
  return undefined;
}

function signatureMediaKind(bytes: Buffer): MediaKind | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "png";
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "raster";
  const prefix = bytes.subarray(0, 12).toString("latin1");
  if (prefix.startsWith("ID3")
    || (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) return "audio";
  if (prefix.startsWith("RIFF") && prefix.slice(8, 12) === "WAVE") return "audio";
  if (prefix.startsWith("GIF87a") || prefix.startsWith("GIF89a")) return "animated";
  if (prefix.startsWith("BM")) return "raster";
  if (bytes.subarray(0, 4).equals(Buffer.from([0x49, 0x49, 0x2a, 0x00]))
    || bytes.subarray(0, 4).equals(Buffer.from([0x4d, 0x4d, 0x00, 0x2a]))) return "raster";
  if (prefix.startsWith("RIFF") && prefix.slice(8, 12) === "AVI ") return "animated";
  if (prefix.startsWith("RIFF") && prefix.slice(8, 12) === "WEBP") {
    const webpChunks = bytes.subarray(12).toString("latin1");
    return webpChunks.includes("ANIM") || webpChunks.includes("ANMF") ? "animated" : "raster";
  }
  if (bytes.length >= 8 && bytes.subarray(4, 8).toString("latin1") === "ftyp") return "animated";
  if (bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return "animated";
  return undefined;
}

function mediaKind(path: string, readContents: () => Buffer): MediaKind | undefined {
  try {
    const signature = signatureMediaKind(readContents());
    if (signature === "audio" && !audioExtensions.has(extname(path).toLowerCase())) return undefined;
    return signature ?? extensionMediaKind(path);
  } catch {
    return extensionMediaKind(path);
  }
}

function requestedPaths(arguments_: string[]): string[] | undefined {
  const separator = arguments_.indexOf("--paths");
  return separator === -1 ? undefined : arguments_.slice(separator + 1);
}

function argumentValue(arguments_: string[], flag: string): string | undefined {
  const index = arguments_.indexOf(flag);
  if (index === -1) return undefined;
  const value = arguments_[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function gitPaths(repository: string, arguments_: string[]): { error: boolean; paths: string[] } {
  const result = Bun.spawnSync({
    cmd: ["git", "-C", repository, ...arguments_],
    env: withoutUnsupportedApiCredentials(process.env),
    stderr: "pipe",
    stdout: "pipe",
  });
  if (result.exitCode !== 0) return { error: true, paths: [] };
  return {
    error: false,
    paths: result.stdout.toString().split("\0").filter(Boolean),
  };
}

type PublicationRange = { base: string; error: boolean; notices: string[] };

/** Resolve in the inspection repository, which may lag the trusted checkout. */
function publicationRange(repository: string, requestedBase: string): PublicationRange {
  const git = (args: string[], fetching = false) => Bun.spawnSync({
    cmd: ["git", "-C", repository, ...args],
    env: { ...withoutUnsupportedApiCredentials(process.env), GIT_TERMINAL_PROMPT: "0" },
    stdout: "pipe", stderr: "pipe", timeout: fetching ? 30_000 : 10_000,
  });
  const unreadable = (reason: string): PublicationRange => ({
    base: requestedBase, error: true, notices: [`publication_range: unreadable: ${reason}`],
  });
  const commit = (ref: string): string | undefined => {
    const result = git(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]);
    const hash = result.stdout.toString().trim();
    return result.exitCode === 0 && COMMIT_HASH.test(hash) ? hash : undefined;
  };
  const head = commit("HEAD");
  if (!head) return unreadable("candidate HEAD object unavailable");
  let base = commit(requestedBase);
  if (!base) {
    // CI supplies an immutable object id. Never interpret a supplied revision
    // expression as a fetch refspec, URL or option, or fetch in the trusted tree.
    if (!COMMIT_HASH.test(requestedBase)) return unreadable("requested base cannot be resolved as a commit");
    git(["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "origin", requestedBase], true);
    base = commit(requestedBase);
    if (!base) return unreadable("requested base object unavailable after fetch from origin");
  }
  const shallow = git(["rev-parse", "--is-shallow-repository"]);
  if (shallow.exitCode !== 0) return unreadable("cannot determine candidate history completeness");
  const shallowState = shallow.stdout.toString().trim();
  if (shallowState !== "true" && shallowState !== "false") {
    return unreadable("cannot determine candidate history completeness");
  }
  if (shallowState === "true") {
    // A readable merge base alone cannot prove a shallow branch's complete
    // commit set. Recover both sides before any message or identity read.
    const fetched = git(["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head",
      "--unshallow", "origin", base, head], true);
    if (fetched.exitCode !== 0) return unreadable("candidate history unavailable after fetch from origin");
    const recoveredShallow = git(["rev-parse", "--is-shallow-repository"]);
    if (recoveredShallow.exitCode !== 0) return unreadable("cannot verify candidate history completeness after fetch from origin");
    const recoveredState = recoveredShallow.stdout.toString().trim();
    if (recoveredState === "true") {
      return unreadable("candidate history remains shallow after fetch from origin");
    }
    if (recoveredState !== "false") return unreadable("cannot verify candidate history completeness after fetch from origin");
  }
  const result = git(["merge-base", "--all", base, head]);
  const bases = result.stdout.toString().trim().split("\n");
  if (result.exitCode !== 0 || !bases.every((hash) => COMMIT_HASH.test(hash))) {
    return unreadable("no readable common ancestor between base and candidate HEAD");
  }
  if (bases.length !== 1) return unreadable("multiple merge bases require an explicit ancestor base");
  const ancestor = git(["merge-base", "--is-ancestor", base, head]);
  if (ancestor.exitCode !== 0 && ancestor.exitCode !== 1) return unreadable("cannot verify base ancestry");
  return { base: bases[0], error: false, notices: ancestor.exitCode === 1
    ? [`publication_range: base is not an ancestor of HEAD; inspecting from merge-base ${bases[0]}`] : [] };
}

function changedPaths(arguments_: string[], repository: string, resolvedBase?: string): { error: boolean; paths: string[] } {
  const baseIndex = arguments_.indexOf("--base");
  const base = baseIndex === -1 ? "origin/main" : arguments_[baseIndex + 1];
  if (!base || base.startsWith("--")) return { error: true, paths: [] };
  const commands = [
    ["diff", "--name-only", "--diff-filter=ACMRT", "-z", `${resolvedBase ?? base}...HEAD`],
    ["diff", "--name-only", "--diff-filter=ACMRT", "-z"],
    ["diff", "--cached", "--name-only", "--diff-filter=ACMRT", "-z"],
    ["ls-files", "--others", "--exclude-standard", "-z"],
  ];
  const paths = new Set<string>();
  for (const command of commands) {
    const result = gitPaths(repository, command);
    if (result.error) return { error: true, paths: [] };
    for (const path of result.paths) paths.add(resolve(repository, path));
  }
  return { error: false, paths: [...paths] };
}

function spawnCommitInputGit(repository: string, args: string[], env: Record<string, string | undefined> = withoutUnsupportedApiCredentials(process.env), stdin?: Buffer) {
  return Bun.spawnSync({
    cmd: ["git", "--no-replace-objects", "--literal-pathspecs", "-C", repository, ...args],
    env, stdin, stdout: "pipe", stderr: "pipe",
  });
}

function commitInputGit(repository: string, args: string[], env?: Record<string, string | undefined>, stdin?: Buffer): Buffer {
  const result = spawnCommitInputGit(repository, args, env, stdin);
  if (result.exitCode !== 0) throw new Error("commit input unreadable");
  return result.stdout;
}

function isolatedCommitGitEnvironment(): Record<string, string | undefined> {
  const env = Object.fromEntries(Object.entries(withoutUnsupportedApiCredentials(process.env)).filter(([name]) => !name.startsWith("GIT_")));
  return { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
}

function commitDiffAttributes(repository: string, commit: string, paths: Buffer, scratch: string | undefined): Buffer {
  const args = ["-z", "diff", "--stdin"];
  if (!scratch) return commitInputGit(repository, ["check-attr", "--source", commit, ...args], undefined, paths);

  // Git 2.39 reads historical attributes through --cached. Share only the
  // isolated bare repository. Each tree gets its own fresh, complete index.
  const snapshot = join(scratch, "repository");
  const index = join(scratch, commit);
  const snapshotEnv = isolatedCommitGitEnvironment();
  if (!existsSync(snapshot)) {
    commitInputGit(scratch, ["clone", "--quiet", "--bare", "--shared", "--template=", "--", repository, snapshot], snapshotEnv);
  }
  try {
    commitInputGit(snapshot, ["read-tree", "--no-sparse-checkout", "--no-recurse-submodules", commit], { ...snapshotEnv, GIT_INDEX_FILE: index });
    // Attribute precedence outside the tree remains that of the inspection repository.
    const attributeEnv = { ...withoutUnsupportedApiCredentials(process.env), GIT_ATTR_SOURCE: undefined, GIT_INDEX_FILE: index };
    // Git 2.39 can hide committed attributes outside a cone-mode sparse
    // checkout even when the scratch index contains the complete tree.
    return commitInputGit(repository, ["-c", "core.sparseCheckout=false", "check-attr", "--cached", ...args], attributeEnv, paths);
  } finally {
    rmSync(index, { force: true });
  }
}

/** New-side text from changed hunks, including three context lines, without removed text or diff syntax. */
function addedHunks(patch: string): Array<{ line: number; text: string }> {
  const hunks: Array<{ line: number; text: string }> = [];
  let current: { line: number; lines: string[]; changed: boolean } | undefined;
  let oldRemaining = 0, newRemaining = 0;
  const finish = () => {
    if (oldRemaining !== 0 || newRemaining !== 0) throw new Error("incomplete commit hunk");
    if (current?.changed) hunks.push({ line: current.line, text: current.lines.join("\n") });
    current = undefined;
  };
  for (const line of patch.split("\n")) {
    const header = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      finish();
      oldRemaining = Number(header[1] ?? 1); newRemaining = Number(header[3] ?? 1);
      current = { line: Number(header[2]), lines: [], changed: false };
    } else if (current && (oldRemaining > 0 || newRemaining > 0)) {
      if (line.startsWith("\\ No newline at end of file")) continue;
      if (line[0] === " " || line[0] === "+") {
        current.lines.push(line.slice(1)); newRemaining -= 1;
        if (line[0] === "+") current.changed = true;
      }
      if (line[0] === " " || line[0] === "-") oldRemaining -= 1;
      if (line[0] === "-") current.changed = true;
      if (![" ", "+", "-"].includes(line[0]) || oldRemaining < 0 || newRemaining < 0) {
        throw new Error("invalid commit hunk");
      }
    }
  }
  finish();
  return hunks;
}

type CommitInput = { commit: string; path: string; blob: string } & (
  | { kind: "text"; hunks: Array<{ line: number; text: string }> }
  | { kind: "blob" | "unsafe" }
);

type CommitChange = {
  path: string;
  blob: string;
  oldBlob?: string;
  raw: string;
  kind: "unsafe" | "transition" | "binary" | "inspect";
};

function blobSizes(repository: string, changes: CommitChange[]): Map<string, number> {
  const ids = new Set<string>();
  for (const change of changes) {
    if (change.kind === "unsafe") continue;
    ids.add(change.blob);
    if (change.oldBlob) ids.add(change.oldBlob);
  }
  const sizes = new Map<string, number>();
  if (!ids.size) return sizes;
  const rows = commitInputGit(repository, ["cat-file", "--batch-check"], undefined, Buffer.from([...ids].join("\n") + "\n"))
    .toString().split("\n");
  if (rows.pop() !== "" || rows.length !== ids.size) throw new Error("invalid size count");
  let index = 0;
  for (const id of ids) {
    const row = rows[index++];
    // Defer a missing object to its place in the scan. Earlier findings must
    // survive, and an old blob is only needed if we actually diff the path.
    if (row === `${id} missing`) continue;
    const match = /^([a-f0-9]{40}) blob (0|[1-9]\d*)$/.exec(row);
    if (!match || match[1] !== id || !Number.isSafeInteger(Number(match[2]))) throw new Error("invalid blob size");
    sizes.set(id, Number(match[2]));
  }
  return sizes;
}

function classifyBlobs(repository: string, ids: Set<string>, sizes: Map<string, number>, binary: Map<string, boolean>) {
  if (!ids.size) return;
  const output = commitInputGit(repository, ["cat-file", "--batch"], undefined, Buffer.from([...ids].join("\n") + "\n"));
  let cursor = 0;
  for (const id of ids) {
    const size = sizes.get(id)!;
    const header = Buffer.from(`${id} blob ${size}\n`);
    if (!output.subarray(cursor, cursor + header.length).equals(header)) throw new Error("invalid blob header");
    cursor += header.length;
    const bytes = output.subarray(cursor, cursor + size);
    cursor += size;
    if (output[cursor++] !== 10) throw new Error("incomplete blob");
    let detected = signatureMediaKind(bytes) !== undefined || bytes.some(byte => byte < 32 && ![9, 10, 13].includes(byte));
    if (!detected) {
      try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { detected = true; }
    }
    binary.set(id, detected);
  }
  if (cursor !== output.length) throw new Error("trailing blob data");
}

const patchOptions = ["diff-tree", "--root", "--no-commit-id", "--no-renames", "-r",
  "--no-ext-diff", "--no-textconv", "--no-color", "--text", "--unified=3", "-p"];

function commitPatches(repository: string, endpoints: string[], text: CommitChange[]): Buffer[] | undefined {
  if (text.length < 2) return;
  const output = commitInputGit(repository, [...patchOptions, "--raw", "--no-abbrev", "-z", ...endpoints, "--",
    ...text.map(change => change.path)]);
  // Git emits a NUL-delimited raw list before the patches, in patch order.
  // Never unquote a displayed filename. A literal path can also select old
  // descendants when a directory becomes a file. Replay such paths singly.
  const prefix = Buffer.from(text.map(change => `${change.raw}\0${change.path}\0`).join("") + "\0");
  if (!output.subarray(0, prefix.length).equals(prefix)) return;
  let start = prefix.length;
  const patches: Buffer[] = [];
  // Every hunk body line has a leading marker. Only LF begins a new Git
  // record, even when the file contains CR or Unicode line separators.
  const marker = Buffer.from("diff --git ");
  while (start < output.length) {
    if (!output.subarray(start, start + marker.length).equals(marker)) return;
    const next = output.indexOf("\ndiff --git ", start);
    const end = next < 0 ? output.length : next + 1;
    patches.push(output.subarray(start, end));
    start = end;
  }
  return patches.length === text.length ? patches : undefined;
}

function* readChanges(repository: string, commit: string, endpoints: string[], changes: CommitChange[],
  binary: Map<string, boolean>): Generator<CommitInput> {
  const sizes = blobSizes(repository, changes);
  for (let start = 0; start < changes.length;) {
    // Limit both sides of each patch, counting copies separately. A single
    // large path still has the same size policy as the single-path reader.
    let end = start, bytes = 0, pathBytes = 0;
    const ids = new Set<string>();
    while (end < changes.length) {
      const { kind, blob, oldBlob, path } = changes[end];
      const size = kind === "unsafe" ? 0 : sizes.get(blob) ?? Infinity;
      bytes += size + (oldBlob ? sizes.get(oldBlob) ?? Infinity : 0);
      pathBytes += Buffer.byteLength(path) + 1;
      if (end > start && (bytes > 4 * 1024 * 1024 || pathBytes > 16 * 1024)) break;
      if (size > maxPublicationBytes) throw new Error("commit blob unavailable or too large");
      if (kind === "inspect" && !binary.has(blob)) ids.add(blob);
      end++;
    }
    classifyBlobs(repository, ids, sizes, binary);
    const batch = changes.slice(start, end);
    // Apply attribute promotions in traversal order. A later copy marked
    // -diff must not retroactively change the hunks of an earlier path.
    const text = batch.filter(({ kind, blob }) => {
      if (kind === "binary") binary.set(blob, true);
      return kind === "inspect" && !binary.get(blob);
    });
    const patches = commitPatches(repository, endpoints, text);
    let index = 0;
    for (const change of batch) {
      const { path, blob, kind } = change;
      const input = { commit, path, blob };
      if (change !== text[index]) {
        yield { ...input, kind: kind === "unsafe" ? "unsafe" : "blob" };
        continue;
      }
      const patch = patches?.[index] ?? commitInputGit(repository, [...patchOptions, ...endpoints, "--", path]);
      index++;
      yield { ...input, kind: "text", hunks: addedHunks(new TextDecoder("utf-8", { fatal: true }).decode(patch)) };
    }
    start = end;
  }
}

/** Read immutable commit objects. Checkout, index and untracked bytes cannot enter this selection. */
export function* commitInputs(repository: string, base: string): Generator<CommitInput> {
  const commits = commitInputGit(repository, ["rev-list", "--parents", `${base}..HEAD`]).toString().trim();
  if (!commits) return;
  const help = spawnCommitInputGit(repository, ["check-attr", "-h"]);
  const supportsSource = /(?:^|\s)--source[ =]/m.test(help.stdout.toString() + help.stderr.toString());
  const scratch = supportsSource ? undefined : mkdtempSync(join(tmpdir(), "llv-privacy-index-"));
  try {
    yield* readCommitRange(repository, commits, scratch);
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

function* readCommitRange(repository: string, commits: string, scratch: string | undefined): Generator<CommitInput> {
  const binary = new Map<string, boolean>();
  for (const row of commits.split("\n")) {
    const [commit, ...parents] = row.split(" ");
    if (![commit, ...parents].every(hash => COMMIT_HASH.test(hash))) throw new Error("invalid commit input");
    const endpoints = parents.length ? [parents[0], commit] : [commit];
    const options = ["diff-tree", "--root", "--no-commit-id", "--no-renames", "--no-abbrev", "--no-ext-diff", "--no-textconv", "-r", "-z"];
    // Git's combined diff selects paths whose result differs from every
    // parent, including octopus merges. A path inherited unchanged from a
    // parent is already covered: that parent is either in base or is scanned
    // separately in this complete base..HEAD traversal. Keep first-parent
    // hunks for the selected paths so new merge resolutions retain context.
    let mergePaths: Set<string> | undefined;
    if (parents.length > 1) {
      const paths = new TextDecoder("utf-8", { fatal: true }).decode(commitInputGit(repository,
        [...options, "--name-only", "-c", commit])).split("\0");
      if (paths.pop() !== "") throw new Error("unframed merge paths");
      mergePaths = new Set(paths);
      if (mergePaths.size === 0) continue;
    }
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(commitInputGit(repository, [...options, "--raw", ...endpoints])).split("\0");
    if (raw.pop() !== "") throw new Error("unframed commit paths");
    if (raw.length === 0) continue;
    const paths = raw.filter((path, index) => index % 2 === 1 && (!mergePaths || mergePaths.has(path)));
    const attributeOutput = commitDiffAttributes(repository, commit, Buffer.from(paths.map(path => `${path}\0`).join("")), scratch)
      .toString().split("\0");
    if (attributeOutput.pop() !== "" || attributeOutput.length % 3 !== 0) throw new Error("invalid commit attributes");
    const diffAttributes = new Map<string, string>();
    for (let index = 0; index < attributeOutput.length; index += 3) {
      if (attributeOutput[index + 1] !== "diff") throw new Error("invalid commit attribute name");
      diffAttributes.set(attributeOutput[index], attributeOutput[index + 2]);
    }
    const changes: CommitChange[] = [];
    for (let index = 0; index < raw.length; index += 2) {
      const metadata = /^:(\d{6}) (\d{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) [AMDT]$/.exec(raw[index]);
      const path = raw[index + 1];
      if (!metadata || !path) throw new Error("invalid commit path");
      if (mergePaths && !mergePaths.has(path)) continue;
      const [, oldMode, mode, oldBlob, blob] = metadata;
      if (mode === "000000") continue;
      const regular = mode === "100644" || mode === "100755";
      const oldWasRegular = oldMode === "100644" || oldMode === "100755";
      if (regular && oldWasRegular && oldBlob === blob) continue;
      // A symlink target materialized as a regular file needs a full scan,
      // even when the blob is unchanged. Do not promote its other copies.
      const kind = !regular ? "unsafe" : oldMode !== "000000" && !oldWasRegular ? "transition"
        : diffAttributes.get(path) === "unset" || extensionMediaKind(path) !== undefined ? "binary" : "inspect";
      changes.push({ path, blob, oldBlob: oldWasRegular && kind === "inspect" ? oldBlob : undefined, raw: raw[index], kind });
    }
    for (let index = 0; index < changes.length; index += 128) {
      yield* readChanges(repository, commit, endpoints, changes.slice(index, index + 128), binary);
    }
  }
}

function addFinding(findings: Map<FindingClass, number>, finding: FindingClass): void {
  findings.set(finding, (findings.get(finding) ?? 0) + 1);
}


function visibleMarkdownText(text: string, sourceOffsets?: number[]): string {
  let visible = "";
  const append = (start: number, end: number): void => {
    visible += text.slice(start, end);
    if (sourceOffsets) {
      for (let index = start; index < end; index += 1) sourceOffsets.push(index);
    }
  };
  let cursor = 0;
  while (cursor < text.length) {
    const labelStart = text[cursor] === "["
      ? cursor
      : (text[cursor] === "!" && text[cursor + 1] === "[" ? cursor + 1 : -1);
    if (labelStart === -1) {
      append(cursor, cursor + 1);
      cursor += 1;
      continue;
    }
    // No suffix can be a link label without a closing bracket. Consume the
    // remaining text once instead of retrying every unmatched '['.
    if (text.indexOf("]", labelStart + 1) < 0) {
      append(cursor, text.length);
      break;
    }
    let labelEnd = labelStart + 1;
    let labelDepth = 0;
    for (; labelEnd < text.length; labelEnd += 1) {
      if (text[labelEnd] === "\\" && labelEnd + 1 < text.length) {
        labelEnd += 1;
        continue;
      }
      if (text[labelEnd] === "[") labelDepth += 1;
      if (text[labelEnd] !== "]") continue;
      if (labelDepth === 0) break;
      labelDepth -= 1;
    }
    if (labelEnd >= text.length || text[labelEnd + 1] !== "(") {
      append(cursor, cursor + 1);
      cursor += 1;
      continue;
    }
    let destinationEnd = labelEnd + 2;
    let destinationDepth = 0;
    for (; destinationEnd < text.length; destinationEnd += 1) {
      if (text[destinationEnd] === "\\" && destinationEnd + 1 < text.length) {
        destinationEnd += 1;
        continue;
      }
      if (text[destinationEnd] === "(") {
        destinationDepth += 1;
        continue;
      }
      if (text[destinationEnd] !== ")") continue;
      if (destinationDepth === 0) break;
      destinationDepth -= 1;
    }
    if (destinationEnd >= text.length) {
      append(cursor, cursor + 1);
      cursor += 1;
      continue;
    }
    append(labelStart + 1, labelEnd);
    cursor = destinationEnd + 1;
  }
  return visible;
}

/**
 * The views of a text the gate reads: decoded source with and without JSON
 * escapes interpreted, each also projected without concealing Markdown.
 * Every view is scanned whole for generic privacy rules. Known-value matching alone
 * receives a separate source with approved public values masked before decoding.
 */
function sensitiveTextViews(text: string, publicMarker?: string): { error: boolean; views: string[]; sourceViews: string[] } {
  // Keep the original view: interpreting JSON escapes in arbitrary source can
  // change literal backslashes in paths or regular expressions. The additional
  // decoded view catches escaped strings without dropping that original input.
  const canonical = canonicalSensitiveText(text);
  const json = canonicalSensitiveText(text, true);
  const tokenCanonical = canonicalSensitiveText(text, false, true);
  const tokenJson = canonicalSensitiveText(text, true, true);
  const sourceViews = [...new Set([canonical.text, json.text])].map((view) => view.replaceAll("\0", "\n"));
  let boundaryError = false;
  // Keep escaped literals distinct from emphasis in the token-preserving view.
  const tokenSourceViews = [tokenCanonical.text, tokenJson.text].map((view) => view.replaceAll("\0", "\n"));
  const views = [...new Set([...sourceViews, ...tokenSourceViews])].flatMap((decoded) => {
    // Preserve candidate context before HTML stripping can erase a marker.
    const boundary = publicMarker ? approvedPublicBoundaryView(decoded, publicMarker) : { error: false, text: decoded };
    boundaryError ||= boundary.error;
    const visible = stripPrivacyHtml(visibleMarkdownText(boundary.text));
    const unformatted = visible.replaceAll(/[\[\]*_`~]/g, "");
    // Token prefixes need their delimiter after markup is removed.
    const tokenVisible = visible.replaceAll(/[\[\]*`~]/g, "");
    return [boundary.text, unformatted, ...(tokenVisible === unformatted ? [] : [tokenVisible])];
  });
  return { error: canonical.error || json.error || tokenCanonical.error || tokenJson.error || boundaryError, views, sourceViews };
}

function normalizedSensitiveText(text: string): { compact: string; error: boolean; exactSearchable: string; searchable: string } {
  const { error, views, sourceViews } = sensitiveTextViews(text);
  return {
    compact: views.map(compactSensitiveText).join("\0"),
    error,
    searchable: views.join("\n"),
    // Preserve separators and attributes; rendered markup projection can join
    // characters that were split in the publication source.
    exactSearchable: sourceViews.map((view) => view.normalize("NFKC").toLocaleLowerCase("en-US")).join("\0"),
  };
}

export function fingerprintWindowDigest(window: string): string {
  return Bun.CryptoHasher.hash("sha256", window, "hex");
}

/** Read every UTF-16 window, reusing only proven negative windows/blocks. */
export function matchesFingerprintWindows(text: string, length: number, hashes: ReadonlySet<string>): boolean {
  return scanFingerprintWindows(text, length, compileFingerprintHashes(hashes));
}

function compileFingerprintHashes(hashes: ReadonlySet<string>) {
  const byFirstByte = new Map<number, Buffer[]>();
  for (const hash of hashes) {
    // The original lookup compared lowercase hex strings exactly. Keep that
    // contract even for callers outside the validated fingerprint catalog.
    if (!/^[a-f0-9]{64}$/.test(hash)) continue;
    const bytes = Buffer.from(hash, "hex");
    const group = byFirstByte.get(bytes[0]) ?? [];
    group.push(bytes);
    byFirstByte.set(bytes[0], group);
  }
  return byFirstByte;
}

function scanFingerprintWindows(text: string, length: number, byFirstByte: Map<number, Buffer[]>): boolean {
  const lastStart = text.length - length;
  if (lastStart < 0) return false;
  const digest = Buffer.alloc(32);
  const rejected = new Set<string>();
  const blocks = new Set<string>();
  let blockCharacters = 0;
  const blockCacheCharacters = 16_000_000;
  const windowCapacity = Math.min(262_144, Math.floor(4_000_000 / length));
  let separator = text.indexOf("\0");
  for (let start = 0; start <= lastStart;) {
    // Restart block alignment after a view separator so repeated canonical
    // views reuse their interiors. Include length - 1 following characters:
    // windows crossing a separator or a block boundary are still read exactly.
    const end = Math.min(start + 16_384, lastStart + 1, separator < 0 ? Infinity : separator + 1);
    const block = text.slice(start, end + length - 1);
    if (!blocks.has(block)) {
      for (let index = 0; index < end - start; index += 1) {
        const window = block.slice(index, index + length);
        if (rejected.has(window)) continue;
        // The first byte only selects candidates; equality reads all 32 bytes.
        // Reusing this synchronous call's buffer avoids a hex string per window.
        Bun.CryptoHasher.hash("sha256", window, digest);
        if (byFirstByte.get(digest[0])?.some((hash) => hash.equals(digest))) return true;
        if (rejected.size === windowCapacity) rejected.clear();
        rejected.add(window);
      }
      if (blockCharacters + block.length > blockCacheCharacters) {
        blocks.clear();
        blockCharacters = 0;
      }
      blocks.add(block);
      blockCharacters += block.length;
    }
    if (end === separator + 1) separator = text.indexOf("\0", end);
    start = end;
  }
  return false;
}

const negativeFingerprintCache = fingerprintNegativeCache(import.meta.path, compileFingerprintHashes.toString() + scanFingerprintWindows.toString());

function compileFingerprintPlan(known: ReturnType<typeof loadKnownValues>, exactOnly: boolean) {
  const fingerprintsByLength = new Map<number, Set<string>>();
  const plaintext = new Map<string, string>();
  const rawValues: string[] = [];
  for (const entry of known.values) {
    if ((entry.exactOnly === true) !== exactOnly) continue;
    const value = entry.fingerprintNeedle;
    // UTF-8 is injective for well-formed UTF-16 without replacement bytes.
    // A lone surrogate can hash like U+FFFD, so those values retain hashing.
    if (!value.isWellFormed() || value.includes("\ufffd")) continue;
    const fingerprint = entry.fingerprint;
    if (fingerprint) plaintext.set(fingerprintKey(fingerprint), value);
  }
  for (const fingerprint of known.fingerprints) {
    if ((fingerprint.exactOnly === true) !== exactOnly) continue;
    // When verified plaintext behind a fingerprint is already supplied,
    // substring search covers precisely its windows without hashing each one.
    const raw = plaintext.get(fingerprintKey(fingerprint));
    if (raw !== undefined) {
      // The exact primary matcher already searches this identical literal.
      if (!exactOnly) rawValues.push(raw);
      continue;
    }
    const hashes = fingerprintsByLength.get(fingerprint.length) ?? new Set<string>();
    hashes.add(fingerprint.sha256);
    fingerprintsByLength.set(fingerprint.length, hashes);
  }
  const policy = JSON.stringify([exactOnly, [...fingerprintsByLength]
    .sort(([left], [right]) => left - right).map(([length, hashes]) => [length, [...hashes].sort()])]);
  return {
    raw: compilePrivacyLiterals(rawValues),
    hashed: new Map([...fingerprintsByLength].map(([length, hashes]) => [length, compileFingerprintHashes(hashes)])),
    policy,
  };
}

function matchesKnownFingerprint(text: string, plan: ReturnType<typeof compileFingerprintPlan>): boolean {
  if (plan.raw(text)) return true;
  if (plan.hashed.size === 0) return false;
  const cacheKey = negativeFingerprintCache?.key(text, plan.policy);
  if (cacheKey && negativeFingerprintCache?.has(cacheKey)) return false;
  for (const [length, hashes] of plan.hashed) {
    if (scanFingerprintWindows(text, length, hashes)) return true;
  }
  if (cacheKey) negativeFingerprintCache?.add(cacheKey);
  return false;
}

function crc32(input: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of input) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function metadataStrings(bytes: Buffer): string[] {
  if (bytes.length > 1024 * 1024) throw new Error("metadata limit exceeded");
  const strings: string[] = [...(bytes.toString("latin1").match(/[\x20-\x7e]{4,}/g) ?? [])];
  const utf8 = bytes.toString("utf8");
  if (!utf8.includes("\ufffd")) strings.push(utf8);
  for (const alignment of [0, 1]) {
    const end = bytes.length - ((bytes.length - alignment) % 2);
    if (end - alignment < 8) continue;
    const aligned = bytes.subarray(alignment, end);
    strings.push(aligned.toString("utf16le"));
    const swapped = Buffer.from(aligned);
    swapped.swap16();
    strings.push(swapped.toString("utf16le"));
  }
  return strings;
}

function internationalText(data: Buffer): string[] {
  const keywordEnd = data.indexOf(0);
  if (keywordEnd < 1 || keywordEnd + 4 > data.length) throw new Error("invalid iTXt keyword");
  const compressionFlag = data[keywordEnd + 1];
  const compressionMethod = data[keywordEnd + 2];
  if ((compressionFlag !== 0 && compressionFlag !== 1) || compressionMethod !== 0) {
    throw new Error("invalid iTXt compression");
  }
  const languageEnd = data.indexOf(0, keywordEnd + 3);
  if (languageEnd === -1) throw new Error("invalid iTXt language");
  const translatedEnd = data.indexOf(0, languageEnd + 1);
  if (translatedEnd === -1) throw new Error("invalid iTXt translation");
  const encodedText = data.subarray(translatedEnd + 1);
  const text = compressionFlag === 1
    ? inflateSync(encodedText, { maxOutputLength: 1024 * 1024 })
    : encodedText;
  return [
    data.subarray(0, keywordEnd).toString("latin1"),
    data.subarray(keywordEnd + 3, languageEnd).toString("ascii"),
    data.subarray(languageEnd + 1, translatedEnd).toString("utf8"),
    text.toString("utf8"),
  ];
}

function pngMetadata(bytes: Buffer): { animated?: boolean; error: boolean; liveSource?: boolean; text: string } {
  if (!bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) {
    return { error: true, text: "" };
  }
  const values: string[] = [];
  let animated = false;
  let liveSource = false;
  let offset = 8;
  let iendOffset = -1;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (length > 16 * 1024 * 1024 || end > bytes.length) return { error: true, text: "" };
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    const expectedCrc = bytes.readUInt32BE(offset + 8 + length);
    if (crc32(bytes.subarray(offset + 4, offset + 8 + length)) !== expectedCrc) {
      return { error: true, text: "" };
    }
    if (type === "acTL") {
      if (animated || data.length !== 8 || data.readUInt32BE(0) < 1) return { error: true, text: "" };
      animated = true;
    }
    if (type === "tEXt") {
      const separator = data.indexOf(0);
      if (separator > 0 && data.subarray(0, separator).toString("latin1") === "capture-source"
        && data.subarray(separator + 1).toString("latin1").startsWith("live-")) {
        liveSource = true;
      }
      values.push(data.toString("latin1"));
    }
    if (type === "iTXt") {
      try {
        const decoded = internationalText(data);
        values.push(...decoded);
        if (decoded[0] === "capture-source" && decoded[3].startsWith("live-")) liveSource = true;
      } catch {
        return { error: true, text: "" };
      }
    }
    if (type === "zTXt") {
      const separator = data.indexOf(0);
      if (separator === -1 || data[separator + 1] !== 0) return { error: true, text: "" };
      try {
        const keyword = data.subarray(0, separator).toString("latin1");
        const decoded = inflateSync(data.subarray(separator + 2), { maxOutputLength: 1024 * 1024 }).toString("latin1");
        values.push(keyword, decoded);
        if (keyword === "capture-source" && decoded.startsWith("live-")) liveSource = true;
      } catch {
        return { error: true, text: "" };
      }
    }
    if (type === "iCCP") {
      const separator = data.indexOf(0);
      if (separator < 1 || separator + 2 > data.length || data[separator + 1] !== 0) {
        return { error: true, text: "" };
      }
      try {
        values.push(data.subarray(0, separator).toString("latin1"));
        const profile = inflateSync(data.subarray(separator + 2), { maxOutputLength: 1024 * 1024 });
        values.push(...metadataStrings(profile));
      } catch {
        return { error: true, text: "" };
      }
    }
    if (type === "eXIf") {
      try {
        values.push(...metadataStrings(data));
      } catch {
        return { error: true, text: "" };
      }
    }
    offset = end;
    if (type === "IEND") {
      if (length !== 0) return { error: true, text: "" };
      iendOffset = end;
      break;
    }
  }
  if (iendOffset === -1) return { error: true, text: "" };
  if (iendOffset < bytes.length) {
    try {
      values.push(...metadataStrings(bytes.subarray(iendOffset)));
    } catch {
      return { error: true, text: "" };
    }
  }
  if (values.some((value) => value.includes("capture-source\0live-"))) liveSource = true;
  return { animated, error: false, liveSource, text: values.join("\n") };
}

function inspectMediaMetadata(readContents: () => Buffer, kind: MediaKind | undefined): Set<FindingClass> {
  if (kind !== "png" && kind !== "raster" && kind !== "animated") return new Set();
  try {
    const bytes = readContents();
    if (kind === "png") {
      const metadata = pngMetadata(bytes);
      if (metadata.error) return new Set(["inspection_error"]);
      const findings = sensitiveClasses(metadata.text);
      if (metadata.animated) findings.add("inspection_error");
      if (metadata.liveSource) findings.add("media_live_source");
      return findings;
    }
    if (bytes.length > 32 * 1024 * 1024) return new Set(["inspection_error"]);
    if (kind === "animated") {
      // Container tags can be UTF-8 even when adjacent frame bytes are binary.
      const strings: string[] = bytes.toString("utf8").match(/[^\x00-\x1f\x7f-\x9f\ufffd]{4,}/gu) ?? [];
      // ISO-BMFF metadata data boxes declare their encoding and byte extent.
      // Type 2 stores UTF-16. Scan both alignments and byte orders just as
      // for PNG metadata, without decoding any frame or launching a tool.
      if (bytes.toString("ascii", 4, 8) === "ftyp") {
        for (let pos = bytes.indexOf("data", 4); pos !== -1; pos = bytes.indexOf("data", pos + 4)) {
          if (pos + 12 > bytes.length || bytes.readUInt32BE(pos + 4) !== 2) continue;
          const size = bytes.readUInt32BE(pos - 4);
          if (size < 16 || size > bytes.length - pos + 4) continue;
          const end = pos - 4 + size;
          for (const text of metadataStrings(bytes.subarray(pos + 12, end))) strings.push(text);
          pos = end - 4;
        }
      }
      return sensitiveClasses(strings.join("\n"));
    }
    const printableMetadata = bytes.toString("latin1").match(/[\x20-\x7e]{4,}/g)?.join("\n") ?? "";
    return sensitiveClasses(printableMetadata);
  } catch {
    return new Set(["inspection_error"]);
  }
}

type EmailOccurrence = {
  address: string;
  domain: string;
  index: number;
  localPart: string;
};

// Only complete RAW package-version tokens earn this exemption. Detection
// keeps every view intact; source correspondence is checked per occurrence.
const packageVersionSource = String.raw`[0-9]+(?:\.[0-9]+){1,3}(?:[-+][0-9A-Za-z.-]+)?`;
const packageVersionBoundary = String.raw`(?=$|[\x09-\x0d "'\x60)\],;:\\])`;

const rawPackageVersion = new RegExp(`${packageVersionSource}${packageVersionBoundary}`, "y");

function isEscapedAsciiControlBoundary(text: string, offset: number): boolean {
  if (offset + 1 === text.length) return true;
  const escape = /^\\(?:([bfnrtv])|x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|u\{([0-9a-fA-F]{1,6})\})/.exec(text.slice(offset));
  if (!escape) return false;
  const simpleEscapes: Record<string, number> = { b: 0x08, f: 0x0c, n: 0x0a, r: 0x0d, t: 0x09, v: 0x0b };
  const codePoint = escape[1]
    ? simpleEscapes[escape[1]]
    : Number.parseInt(escape[2] ?? escape[3] ?? escape[4], 16);
  return codePoint <= 0x20 || codePoint === 0x7f;
}
const packageVersionFollowing = /^[\x09-\x0d "'`)\],;:\\]$/;

/* RFC 6761 reserves `.test` for exactly this and guarantees it can never
   resolve to anyone — the same reason `.invalid` is already skipped here.
   Flagging it made fixture addresses in test files indistinguishable from a
   real one, which teaches everybody to wave the gate through. */
function domainNamesNobody(domain: string): boolean {
  // Keep reserved fixture-domain handling separate from the unit exemption.
  let asciiDomain: string;
  try {
    asciiDomain = domainToASCII(domain);
  } catch {
    // Some runtimes throw for rejected IDNA input. It earns no exemption.
    return false;
  }
  if (!asciiDomain) return false;
  const lowered = asciiDomain.toLowerCase();
  return lowered === "example.com" || lowered === "example.net" || lowered === "example.org"
    || lowered.endsWith(".invalid") || lowered.endsWith(".test");
}

/* Exempt only one ASCII instance label (including systemd hex escapes) and
   one non-delegated unit type. The positive boundary makes this independent
   of which Unicode/IDNA continuations the mailbox matcher can consume. */
const systemdUnitDomain = /^(?:[A-Z0-9-]|\\x[0-9a-f]{2})+\.(?:service|socket|scope|slice|timer|mount|automount|path|device|swap)$/i;
const systemdUnitBoundary = /^[\x09-\x0d /"'`)\],;:]$/;

type EmailTextView = {
  text: string;
  source?: { text: string; offsets: number[]; raw: { text: string; offsets: number[] } };
};

function markdownEmailView(decoded: string, raw: { text: string; offsets: number[] }): EmailTextView {
  const offsets: number[] = [];
  const visible = visibleMarkdownText(decoded, offsets);
  const parts: string[] = [];
  const keptOffsets: number[] = [];
  const append = (start: number, end: number): void => {
    parts.push(visible.slice(start, end));
    for (let index = start; index < end; index += 1) keptOffsets.push(offsets[index]);
  };
  let start = 0;
  for (const span of privacyMarkupSpans(visible, true)) {
    append(start, span.start);
    start = span.end;
  }
  append(start, visible.length);
  return {
    text: parts.join(""),
    source: {
      text: decoded, offsets: keptOffsets,
      raw: { text: raw.text, offsets: keptOffsets.map((offset) => raw.offsets[offset]) },
    },
  };
}

function emailTextViews(text: string): EmailTextView[] {
  // Offset tracking is only needed if a complete decoded view can contain
  // an address. Check after decoding so encoded @ stays covered.
  if (![text, canonicalSensitiveText(text).text, canonicalSensitiveText(text, true).text]
    .some((view) => view.includes("@"))) return [];
  const views: EmailTextView[] = [{ text }];
  for (const preserveDefaultIgnorables of [true, false]) {
    const offsets = Array.from({ length: text.length }, (_, index) => index);
    const decodedText = decodeSensitiveText(text, preserveDefaultIgnorables, offsets).text;
    const decoded = preserveDefaultIgnorables ? decodedText : decodedText.replaceAll("\0", "\n");
    const raw = { text, offsets };
    views.push({ text: decoded, source: {
      text: decoded, offsets: Array.from({ length: decoded.length }, (_, index) => index), raw,
    } }, markdownEmailView(decoded, raw));
  }
  return views;
}

function rawPackageVersionEnd(text: string, domainStart: number, source?: EmailTextView["source"]): number | undefined {
  const start = domainStart - 1; // Include the @: an encoded separator earns no exemption.
  const rawStart = source ? source.raw.offsets[start] : start;
  if (rawStart === undefined || rawStart < 0) return undefined;
  const rawText = source ? source.raw.text : text;
  if (rawText[rawStart] !== "@") return undefined;
  rawPackageVersion.lastIndex = rawStart + 1;
  const version = rawPackageVersion.exec(rawText)?.[0];
  if (!version || version.endsWith(".")) return undefined;
  const end = start + 1 + version.length;
  if (text.slice(start, end) !== "@" + version) return undefined;
  if (source) {
    for (let i = start; i < end; i += 1) {
      if (source.raw.offsets[i] !== rawStart + i - start) return undefined;
    }
  }
  const following = text[end];
  if (following === "\\") {
    if (!isEscapedAsciiControlBoundary(text, end)) return undefined;
  } else if (following !== undefined && !packageVersionFollowing.test(following)
    && !(following === "." && (text[end + 1] === undefined || /^[\x09-\x0d ]$/.test(text[end + 1])))) {
    return undefined;
  }
  return end;
}

/** Every mailbox in the text that reaches a person, in the order they appear. */
function* emailOccurrences(text: string, source?: EmailTextView["source"]): Generator<EmailOccurrence> {
  const pattern = mailboxPattern();
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const following = text[pattern.lastIndex];
    const exemptVersionEnd = !match[1].startsWith('"')
      ? rawPackageVersionEnd(text, pattern.lastIndex - match[2].length, source)
      : undefined;
    if (exemptVersionEnd !== undefined) {
      pattern.lastIndex = exemptVersionEnd;
      continue;
    }
    // A quoted mailbox can contain another real address. Systemd names have
    // unquoted local parts, so that outer mailbox earns no unit exemption.
    if (!match[1].startsWith('"') && systemdUnitDomain.test(match[2])) {
      const boundary = following === undefined || systemdUnitBoundary.test(following);
      if (!source && boundary) continue;
      // Projection cannot create an exemption: the same source domain and
      // its original boundary must qualify too. A removed Markdown delimiter
      // may leave a sentence-ending period, never a domain continuation.
      if (source && (boundary || (following === "."
        && (text[pattern.lastIndex + 1] === undefined || /^[\x09-\x0d ]$/.test(text[pattern.lastIndex + 1]))))) {
        const sourceStart = source.offsets[pattern.lastIndex - match[2].length];
        const sourceEnd = source.offsets[pattern.lastIndex - 1] + 1;
        const sourceFollowing = source.text[sourceEnd];
        if (source.text.slice(sourceStart, sourceEnd) === match[2]
          && (sourceFollowing === undefined || systemdUnitBoundary.test(sourceFollowing))) continue;
      }
    }
    if (domainNamesNobody(match[2])) continue;
    yield { address: match[0], domain: match[2], index: match.index, localPart: match[1] };
  }
}

function hasEmailAddress(text: string, source?: EmailTextView["source"]): boolean {
  return emailOccurrences(text, source).next().done !== true;
}

// This dictionary phrase identifies a private label in identity syntax or
// when it is the entire publication, allowing its use inside ordinary prose.
// Keep its digest here rather than matching it globally inside ordinary prose.
const contextualIdentityDigest = "b829e805ab160bf10124b48da39c07eecc55bea7b9229820abbcc396ebf35cf1";
const contextualIdentityPatterns = [
  /(?:^|[^\p{L}\p{N}])(?:account(?:[_ -]?(?:id|name|label))?|id|label|user(?:[_ -]?(?:name|id))?|handle|host(?:name)?)[\s"'`]*[:=][\s"'`]*([\p{L}\p{N}._-]{4,512})(?![\p{L}\p{N}._-])/giu,
  /(?:^|[^\p{L}\p{N}])account[\s"'`]+([\p{L}\p{N}._-]{4,512})(?![\p{L}\p{N}._-])/giu,
  /(?:^|[/\\])accounts?[/\\](?:(?:claude|codex|copilot)[/\\])?([\p{L}\p{N}._-]{4,512})(?=$|[/\\\s"'`])/giu,
  /(?<![\p{L}\p{N}._-])@([\p{L}\p{N}._-]{4,512})(?![\p{L}\p{N}._-])/giu,
];
function matchesStandaloneIdentity(sourceViews: string): boolean {
  // Source views are already decoded and lowercased, separated by NUL rather
  // than line breaks. A label on one line of a larger publication stays prose.
  for (const source of sourceViews.split("\0")) {
    const standalone = source.trim();
    if (standalone.length === 10 && createHash("sha256").update(standalone).digest("hex") === contextualIdentityDigest) return true;
  }
  return false;
}

function matchesContextualIdentity(text: string, sourceViews: string): boolean {
  if (matchesStandaloneIdentity(sourceViews)) return true;
  for (const pattern of contextualIdentityPatterns) {
    for (const match of text.matchAll(pattern)) {
      const value = compactSensitiveText(match[1]);
      if (value.length === 10 && createHash("sha256").update(value).digest("hex") === contextualIdentityDigest) return true;
    }
  }
  return false;
}

export function sensitiveClasses(text: string): Set<FindingClass> {
  return inspectSensitiveText(text, true);
}

function inspectSensitiveText(text: string, checkKnownValue: boolean): Set<FindingClass> {
  const prepared = preparedPrivacyText(text, () => {
    const normalized = normalizedSensitiveText(text);
    const masked = maskApprovedPublicValues(text);
    return { normalized, known: masked === text ? normalized : normalizedSensitiveText(masked) };
  });
  const { normalized, known } = prepared;
  const findings = new Set<FindingClass>(prepared.staticFindings as readonly FindingClass[] | undefined);
  const { error, searchable: searchableText } = normalized;
  if (prepared.staticFindings === undefined) {
    if (error || known.error) findings.add("inspection_error");
    // Decode encoded boundaries without removing their default-ignorable code
    // points. Both the original and decoded characters must meet the unit rule.
    if (emailTextViews(text).some((view) => hasEmailAddress(view.text, view.source))) findings.add("email_address");
    for (const finding of staticSensitiveClasses(searchableText)) findings.add(finding);
    prepared.staticFindings = [...findings];
  }
  if (!checkKnownValue) return findings;
  let matchesKnownValue = knownValueMatches.get(prepared);
  if (matchesKnownValue === undefined) {
    const normalizedText = known.searchable.toLocaleLowerCase("en-US");
    matchesKnownValue = knownValues.primary(normalizedText) || knownValues.exact(known.exactSearchable)
      || matchesKnownFingerprint(known.compact, knownValues.compactFingerprints)
      || matchesKnownFingerprint(known.exactSearchable, knownValues.exactFingerprints)
      || matchesContextualIdentity(known.searchable, known.exactSearchable);
    knownValueMatches.set(prepared, matchesKnownValue);
  }
  if (matchesKnownValue) {
    findings.add("known_value");
  }
  return findings;
}

function isTextLikePath(path: string): boolean {
  return textExtensions.has(extname(path).toLowerCase()) || textBasenames.has(basename(path));
}

function inspectText(path: string, kind: MediaKind | undefined, readContents: () => Buffer): Set<FindingClass> {
  if (kind) return new Set();
  try {
    const contents = readContents();
    const utf8 = contents.toString("utf8");
    const views = [utf8];
    const startsUtf32LittleEndian = contents.subarray(0, 4).equals(Buffer.from([0xff, 0xfe, 0x00, 0x00]));
    const startsUtf32BigEndian = contents.subarray(0, 4).equals(Buffer.from([0x00, 0x00, 0xfe, 0xff]));
    const startsLittleEndian = !startsUtf32LittleEndian
      && contents.length >= 2
      && contents[0] === 0xff
      && contents[1] === 0xfe;
    const startsBigEndian = !startsUtf32BigEndian
      && contents.length >= 2
      && contents[0] === 0xfe
      && contents[1] === 0xff;
    let supportedEncoding = false;
    if (startsLittleEndian || startsBigEndian) {
      const payload = Buffer.from(contents.subarray(2));
      if (payload.length % 2 === 0) {
        if (startsBigEndian) payload.swap16();
        try {
          views.push(new TextDecoder("utf-16le", { fatal: true, ignoreBOM: true }).decode(payload));
          supportedEncoding = true;
        } catch {
          supportedEncoding = false;
        }
      }
    } else if (!startsUtf32LittleEndian && !startsUtf32BigEndian) {
      try {
        views[0] = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(contents);
        supportedEncoding = true;
      } catch {
        supportedEncoding = false;
      }
    }
    if (contents.includes(0) && !startsLittleEndian && !startsBigEndian) {
      for (const alignment of [0, 1]) {
        const end = contents.length - ((contents.length - alignment) % 2);
        if (end - alignment < 4) continue;
        const aligned = contents.subarray(alignment, end);
        views.push(aligned.toString("utf16le"));
        const swapped = Buffer.from(aligned);
        swapped.swap16();
        views.push(swapped.toString("utf16le"));
      }
    }
    const findings = sensitiveClasses(views.join("\n"));
    // Each decoded file view represents the whole publication. Keep that
    // boundary for standalone labels while retaining the existing joint scan.
    if (views.slice(1).some(view => matchesStandaloneIdentity(normalizedSensitiveText(view).exactSearchable))) {
      findings.add("known_value");
    }
    const textLike = isTextLikePath(path);
    const controlBytes = contents.reduce((count, byte) => {
      const allowedWhitespace = byte === 0x09 || byte === 0x0a || byte === 0x0d;
      return count + (byte < 0x20 && !allowedWhitespace ? 1 : 0);
    }, 0);
    const excessiveControlBytes = !startsLittleEndian
      && !startsBigEndian
      && controlBytes > 0
      && controlBytes * 8 > contents.length;
    const unsupportedBinary = !textLike && (!supportedEncoding || controlBytes > 0);
    const invalidTextEncoding = textLike && (!supportedEncoding || excessiveControlBytes);
    if (unsupportedBinary || invalidTextEncoding) findings.add("inspection_error");
    return findings;
  } catch {
    return new Set(["inspection_error"]);
  }
}

type ProvenanceResult = {
  expectedFindingClasses: Set<FindingClass>;
  status: "invalid" | "missing" | "valid";
};

type ReproducedAsset = {
  asset: ProvenanceAsset;
  sha256: string;
};

const reproducedCatalogs = new Map<string, Map<string, ReproducedAsset> | undefined>();

function pathIsWithin(root: string, candidate: string): boolean {
  const relation = relative(root, candidate);
  return relation === "" || (relation !== ".." && !relation.startsWith(`..${sep}`) && !isAbsolute(relation));
}

function canonicalPathIsWithin(root: string, candidate: string): boolean {
  if (safePath(root).status !== "safe" || safePath(candidate).status !== "safe") return false;
  return pathIsWithin(realpathSync(root), realpathSync(candidate));
}

function repositoryRelativePath(root: string, candidate: string): string | undefined {
  const relativePath = relative(resolve(root), resolve(candidate));
  if (relativePath === "" || relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    return undefined;
  }
  return relativePath.split(sep).join("/");
}

function collectReproducedAssets(root: string, directory: string, assets: Map<string, ReproducedAsset>): boolean {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!collectReproducedAssets(root, path, assets)) return false;
      continue;
    }
    if (!entry.isFile() || entry.name !== "privacy-manifest.json") continue;
    const manifest = JSON.parse(readFileSync(path, "utf8")) as { assets?: unknown; schemaVersion?: unknown };
    if (manifest.schemaVersion !== 2 || !Array.isArray(manifest.assets)) return false;
    for (const candidate of manifest.assets) {
      if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return false;
      const asset = candidate as ProvenanceAsset;
      if (typeof asset.path !== "string" || asset.path.length === 0 || isAbsolute(asset.path)) return false;
      const assetPath = resolve(dirname(path), asset.path);
      const key = repositoryRelativePath(root, assetPath);
      if (!key || assets.has(key) || !canonicalPathIsWithin(root, assetPath)) return false;
      const metadata = safePath(assetPath);
      if (metadata.status !== "safe" || !metadata.metadata?.isFile()) return false;
      assets.set(key, {
        asset,
        sha256: createHash("sha256").update(readFileSync(assetPath)).digest("hex"),
      });
    }
  }
  return true;
}

function reproduceTrustedGenerator(generatorBytes: Buffer): Map<string, ReproducedAsset> | undefined {
  const generatorHash = createHash("sha256").update(generatorBytes).digest("hex");
  if (reproducedCatalogs.has(generatorHash)) return reproducedCatalogs.get(generatorHash);
  const temporaryRoot = mkdtempSync(join(tmpdir(), "llv-privacy-generator-"));
  let catalog: Map<string, ReproducedAsset> | undefined;
  try {
    const scriptsDirectory = join(temporaryRoot, "scripts");
    mkdirSync(scriptsDirectory, { recursive: true });
    const isolatedGenerator = join(scriptsDirectory, "generate-privacy-placeholders.ts");
    writeFileSync(isolatedGenerator, generatorBytes);
    const generation = Bun.spawnSync({
      cmd: [privacyGeneratorRuntime(), isolatedGenerator],
      cwd: temporaryRoot,
      env: withoutUnsupportedApiCredentials(process.env),
      stderr: "pipe",
      stdout: "pipe",
    });
    if (generation.exitCode === 0) {
      const generatedAssets = new Map<string, ReproducedAsset>();
      if (collectReproducedAssets(temporaryRoot, temporaryRoot, generatedAssets)) catalog = generatedAssets;
    }
  } catch {
    catalog = undefined;
  } finally {
    rmSync(temporaryRoot, { force: true, recursive: true });
  }
  reproducedCatalogs.set(generatorHash, catalog);
  return catalog;
}

function matchesTrustedReproduction(
  path: string,
  generatorPath: string,
  asset: ProvenanceAsset,
  inspectionRoot: string | undefined,
): boolean {
  if (!repositoryRoot || !inspectionRoot || typeof asset.generatorSha256 !== "string") return false;
  const relativeGenerator = repositoryRelativePath(inspectionRoot, generatorPath);
  const relativeAsset = repositoryRelativePath(inspectionRoot, path);
  if (!relativeGenerator || !relativeAsset) return false;
  const trustedGeneratorPath = resolve(repositoryRoot, relativeGenerator);
  if (!canonicalPathIsWithin(repositoryRoot, trustedGeneratorPath)) return false;
  const trustedGenerator = safePath(trustedGeneratorPath);
  if (trustedGenerator.status !== "safe" || !trustedGenerator.metadata?.isFile()) return false;
  const trustedGeneratorBytes = readFileSync(trustedGeneratorPath);
  const trustedHash = createHash("sha256").update(trustedGeneratorBytes).digest("hex");
  if (trustedHash !== asset.generatorSha256) return false;
  const reproduced = reproduceTrustedGenerator(trustedGeneratorBytes)?.get(relativeAsset);
  return reproduced !== undefined
    && reproduced.sha256 === asset.sha256
    && isDeepStrictEqual(reproduced.asset, asset);
}

function assetExistsInTrustedBase(
  manifestPath: string,
  asset: ProvenanceAsset,
  inspectionRoot: string | undefined,
  trustedBase: string | undefined,
): boolean {
  if (!inspectionRoot || !trustedBase || trustedBase.startsWith("--")) return false;
  if (!canonicalPathIsWithin(inspectionRoot, manifestPath)) return false;
  const relativeManifest = relative(resolve(inspectionRoot), resolve(manifestPath));
  if (relativeManifest === "" || relativeManifest === ".." || relativeManifest.startsWith(`..${sep}`) || isAbsolute(relativeManifest)) {
    return false;
  }
  const result = Bun.spawnSync({
    cmd: ["git", "-C", inspectionRoot, "show", `${trustedBase}:${relativeManifest.split(sep).join("/")}`],
    env: withoutUnsupportedApiCredentials(process.env),
    stderr: "pipe",
    stdout: "pipe",
  });
  if (result.exitCode !== 0) return false;
  try {
    const manifest = JSON.parse(result.stdout.toString()) as { assets?: unknown; schemaVersion?: unknown };
    if (manifest.schemaVersion !== 2 || !Array.isArray(manifest.assets)) return false;
    const trustedAsset = manifest.assets.find((candidate) => {
      return typeof candidate === "object" && candidate !== null
        && (candidate as ProvenanceAsset).path === asset.path;
    });
    return trustedAsset !== undefined && isDeepStrictEqual(trustedAsset, asset);
  } catch {
    return false;
  }
}

function currentRepositoryRoot(): string | undefined {
  const result = Bun.spawnSync({
    cmd: ["git", "rev-parse", "--show-toplevel"],
    env: withoutUnsupportedApiCredentials(process.env),
    stderr: "pipe",
    stdout: "pipe",
  });
  if (result.exitCode !== 0) return undefined;
  const root = result.stdout.toString().trim();
  return root.length > 0 ? resolve(root) : undefined;
}

const repositoryRoot = currentRepositoryRoot();

function provenanceFor(path: string, readContents: () => Buffer, inspectionRoot = repositoryRoot, trustedBase?: string): ProvenanceResult {
  const manifestPath = join(dirname(path), "privacy-manifest.json");
  const invalid: ProvenanceResult = { expectedFindingClasses: new Set(), status: "invalid" };
  const manifestPathResult = safePath(manifestPath);
  if (manifestPathResult.status === "missing") return { expectedFindingClasses: new Set(), status: "missing" };
  if (manifestPathResult.status !== "safe" || !manifestPathResult.metadata?.isFile()) return invalid;
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      assets?: unknown;
      schemaVersion?: unknown;
    };
    if (manifest.schemaVersion !== 2 || !Array.isArray(manifest.assets)) return invalid;
    const asset = manifest.assets.find((candidate): candidate is ProvenanceAsset => {
      if (typeof candidate !== "object" || candidate === null) return false;
      return (candidate as ProvenanceAsset).path === basename(path);
    });
    if (!asset) return invalid;
    if (typeof asset.classification !== "string" || !allowedClassifications.has(asset.classification)) return invalid;
    if (typeof asset.description !== "string" || asset.description.trim().length < 12) return invalid;
    if (typeof asset.generator !== "string" || asset.generator.length === 0 || isAbsolute(asset.generator)) return invalid;
    const generatorPath = resolve(dirname(manifestPath), asset.generator);
    const provenanceRoot = inspectionRoot && canonicalPathIsWithin(inspectionRoot, path) ? inspectionRoot : dirname(manifestPath);
    if (!canonicalPathIsWithin(provenanceRoot, generatorPath)) return invalid;
    const generatorMetadata = safePath(generatorPath);
    if (generatorMetadata.status !== "safe" || !generatorMetadata.metadata?.isFile()) return invalid;
    const generatorBytes = readFileSync(generatorPath);
    if (asset.generatorRuntime !== supportedGeneratorRuntime) return invalid;
    const runtimeVersion = supportedGeneratorRuntime.slice("bun-".length);
    const escapedRuntimeVersion = runtimeVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const runtimeDeclaration = new RegExp(`\\bPRIVACY_GENERATOR_RUNTIME\\s*=\\s*["']${escapedRuntimeVersion}["']`);
    if (!runtimeDeclaration.test(generatorBytes.toString("utf8"))) return invalid;
    if (typeof asset.generatorVersion !== "string" || !/^[a-z0-9][a-z0-9._-]{2,63}$/i.test(asset.generatorVersion)) return invalid;
    const escapedVersion = asset.generatorVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const versionDeclaration = new RegExp(`\\bPRIVACY_GENERATOR_VERSION\\s*=\\s*["']${escapedVersion}["']`);
    if (!versionDeclaration.test(generatorBytes.toString("utf8"))) return invalid;
    if (typeof asset.generatorSha256 !== "string" || !/^[a-f0-9]{64}$/.test(asset.generatorSha256)) return invalid;
    const generatorHash = createHash("sha256").update(generatorBytes).digest("hex");
    if (generatorHash !== asset.generatorSha256) return invalid;
    const expectedSource = asset.classification === "redacted-placeholder" ? "redacted-live-capture" : "deterministic-generator";
    if (asset.source !== expectedSource) return invalid;
    if (typeof asset.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(asset.sha256)) return invalid;
    const actualHash = createHash("sha256").update(readContents()).digest("hex");
    if (actualHash !== asset.sha256) return invalid;
    if (!Array.isArray(asset.sourceDigests) || asset.sourceDigests.length === 0 || asset.sourceDigests.length > 16) return invalid;
    const sourceDigests = new Set<string>();
    for (const digest of asset.sourceDigests) {
      if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) || digest === actualHash) return invalid;
      sourceDigests.add(digest);
    }
    if (sourceDigests.size !== asset.sourceDigests.length) return invalid;
    if (asset.classification !== "adversarial-synthetic") {
      if (asset.expectedFindingClasses !== undefined) return invalid;
      if (!matchesTrustedReproduction(path, generatorPath, asset, inspectionRoot)) return invalid;
      return { expectedFindingClasses: new Set(), status: "valid" };
    }
    if (!assetExistsInTrustedBase(manifestPath, asset, inspectionRoot, trustedBase)) return invalid;
    const fixtureDirectory = dirname(path).split(/[\\/]/).some((segment) => /(?:^|-)fixtures?$/.test(segment));
    if (!fixtureDirectory || !Array.isArray(asset.expectedFindingClasses) || asset.expectedFindingClasses.length === 0) return invalid;
    const expectedFindingClasses = new Set<FindingClass>();
    for (const finding of asset.expectedFindingClasses) {
      if (typeof finding !== "string" || !adversarialFindingClasses.has(finding as FindingClass)) return invalid;
      expectedFindingClasses.add(finding as FindingClass);
    }
    if (expectedFindingClasses.size !== asset.expectedFindingClasses.length) return invalid;
    return { expectedFindingClasses, status: "valid" };
  } catch {
    return invalid;
  }
}

/**
 * Hashes a complete vendor directory as an ordered stream of relative paths,
 * portable executable-bit state, byte lengths, and file bytes. The directory
 * is rejected when any entry is a symlink or a non-file/non-directory node,
 * so a trusted digest authenticates the complete tree shape and contents.
 */
export function trustedVendorRootDigest(root: string): string | null {
  const rootResult = safePath(root);
  if (rootResult.status !== "safe" || !rootResult.metadata?.isDirectory()) return null;
  const files: Array<{ executable: boolean; relativePath: string }> = [];
  const pending = [""];
  try {
    while (pending.length > 0) {
      const relativeDirectory = pending.pop()!;
      const directory = join(root, relativeDirectory);
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const relativeEntry = join(relativeDirectory, entry.name);
        const absoluteEntry = join(root, relativeEntry);
        const entryResult = safePath(absoluteEntry);
        if (entryResult.status !== "safe") return null;
        if (entry.isDirectory() && entryResult.metadata?.isDirectory()) {
          pending.push(relativeEntry);
        } else if (entry.isFile() && entryResult.metadata?.isFile()) {
          files.push({ executable: (Number(entryResult.metadata.mode) & 0o111) !== 0, relativePath: relativeEntry });
        } else {
          return null;
        }
      }
    }
    if (files.length === 0) return null;
    const digest = createHash("sha256");
    files.sort((left, right) => left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0);
    for (const file of files) {
      const bytes = readFileSync(join(root, file.relativePath));
      const portablePath = file.relativePath.split(sep).join("/");
      digest.update("file\0");
      digest.update(portablePath);
      digest.update("\0");
      digest.update(file.executable ? "x" : "-");
      digest.update("\0");
      digest.update(String(bytes.length));
      digest.update("\0");
      digest.update(bytes);
      digest.update("\0");
    }
    return digest.digest("hex");
  } catch {
    return null;
  }
}

export function trustedVendorRootMatches(root: string, expectedDigest: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(expectedDigest)) return false;
  return trustedVendorRootDigest(root) === expectedDigest;
}

/**
 * The reviewed chigwell/telegram-mcp v3.2.22 tree plus the issue #1059 patches
 * that remove invite-link mutation tools from the read-only registry and cap
 * dialog pagination. This digest is trusted scanner policy: candidate content
 * cannot update it.
 */
export const TRUSTED_TELEGRAM_VENDOR_ROOT_DIGEST = "8f3238a84139bff7ef88f522c60affc5880183f9f23048a39e124191c5e6619d";
export const TRUSTED_TELEGRAM_VENDOR_EXEMPT_FINDING_CLASSES: ReadonlySet<FindingClass> = new Set(["credential", "home_path"]);

const trustedTelegramVendor = {
  digest: TRUSTED_TELEGRAM_VENDOR_ROOT_DIGEST,
  exemptFindingClasses: TRUSTED_TELEGRAM_VENDOR_EXEMPT_FINDING_CLASSES,
  relativeRoot: "vendor/telegram-mcp",
};

function trustedVendorExemptions(path: string, inspectionRoot: string | undefined): ReadonlySet<FindingClass> {
  if (!inspectionRoot) return new Set();
  const vendorRoot = join(inspectionRoot, ...trustedTelegramVendor.relativeRoot.split("/"));
  if (!canonicalPathIsWithin(vendorRoot, path)) return new Set();
  return trustedVendorRootMatches(vendorRoot, trustedTelegramVendor.digest)
    ? trustedTelegramVendor.exemptFindingClasses
    : new Set();
}

function inspectFileContents(path: string, kind: MediaKind | undefined, readContents: () => Buffer): Set<FindingClass> {
  return new Set([
    ...inspectMediaMetadata(readContents, kind), ...inspectText(path, kind, readContents),
  ]);
}

export function inspectPaths(
  paths: string[],
  configurationError = false,
  requireKnownValues = false,
  inspectionRoot = repositoryRoot,
  trustedBase?: string,
  attributionNotices?: string[],
  inspectContents = inspectFileContents,
): Map<FindingClass, number> {
  const findings = new Map<FindingClass, number>();
  if (knownValues.error || configurationError || (requireKnownValues && !knownValues.hasFingerprints)) {
    addFinding(findings, "configuration_error");
  }
  for (const path of paths) {
    const pathResult = safePath(path);
    if (pathResult.status === "symlink" || (pathResult.status === "safe" && !pathResult.metadata?.isFile())) {
      addFinding(findings, "unsafe_path");
      continue;
    }
    if (pathResult.status === "missing" || !pathResult.metadata) {
      addFinding(findings, "inspection_error");
      continue;
    }
    if (pathResult.metadata.size > maxPublicationBytes) {
      addFinding(findings, "inspection_error");
      continue;
    }
    let contents: Buffer | undefined;
    const readContents = () => contents ??= readFileSync(path);
    const kind = mediaKind(path, readContents);
    const pathFindings = new Set(inspectContents(path, kind, readContents));
    if (kind && kind !== "audio") {
      const provenance = provenanceFor(path, readContents, inspectionRoot, trustedBase);
      if (provenance.status === "missing") pathFindings.add("provenance_missing");
      if (provenance.status === "invalid") pathFindings.add("provenance_invalid");
      if (provenance.status === "valid" && provenance.expectedFindingClasses.size > 0) {
        const actualAdversarial = new Set([...pathFindings].filter((finding) => adversarialFindingClasses.has(finding)));
        const matches = actualAdversarial.size === provenance.expectedFindingClasses.size
          && [...actualAdversarial].every((finding) => provenance.expectedFindingClasses.has(finding));
        if (matches) {
          for (const finding of provenance.expectedFindingClasses) pathFindings.delete(finding);
        } else {
          pathFindings.add("provenance_invalid");
        }
      }
    }
    const vendorExemptions = trustedVendorExemptions(path, inspectionRoot);
    for (const finding of vendorExemptions) pathFindings.delete(finding);
    for (const finding of pathFindings) addFinding(findings, finding);
    if (!attributionNotices || !pathFindings.size) continue;
    const repositoryPath = relative(inspectionRoot ?? resolve("."), path).split(sep).join("/");
    if (!repositoryPath || repositoryPath.startsWith("../") || isAbsolute(repositoryPath)) continue;
    const linesByClass = new Map<FindingClass, number[]>();
    if (!kind) {
      try {
        const lines = readContents().toString("utf8").split(/\r?\n/);
        for (const [index, line] of lines.entries()) {
          for (const finding of inspectSensitiveText(line, pathFindings.has("known_value"))) {
            if (!pathFindings.has(finding)) continue;
            const locations = linesByClass.get(finding);
            if (locations) locations.push(index + 1);
            else linesByClass.set(finding, [index + 1]);
          }
        }
      } catch { linesByClass.clear(); /* Retain path-only notices. */ }
    }
    const pathDigest = createHash("sha256").update(repositoryPath).digest("hex");
    for (const finding of pathFindings) {
      const lines = linesByClass.get(finding) ?? [];
      if (lines.length) {
        attributionNotices.push(...lines.map((line) => `file-sha256:${pathDigest}:${line} ${finding}`));
      } else {
        attributionNotices.push(`file-sha256:${pathDigest} ${finding}`);
      }
    }
  }
  return findings;
}

function inspectCommitAdditions(repository: string, base: string, requireKnownValues: boolean, notices: string[]): Map<FindingClass, number> {
  const findings = inspectPaths([], false, requireKnownValues, repository, base, notices);
  let scratch: string | undefined, snapshot: string | undefined, snapshotCommit: string | undefined;
  // Cache detector results, never provenance: a copied blob still needs the
  // manifest and generator at its own path and commit. Kinds can depend on the
  // extension, so an opaque blob renamed to an image cannot inherit a text pass.
  const content = new Map<string, Set<FindingClass>>();
  const snapshotEnv = isolatedCommitGitEnvironment();
  const snapshotAt = (commit: string): string => {
    if (!scratch) {
      scratch = mkdtempSync(join(tmpdir(), "llv-privacy-commits-"));
      snapshot = join(scratch, "tree");
      const result = Bun.spawnSync({ cmd: ["git", "clone", "--quiet", "--shared", "--no-checkout", "--template=", "--", repository, snapshot],
        env: snapshotEnv, stdout: "pipe", stderr: "pipe" });
      if (result.exitCode !== 0) throw new Error("commit snapshot unavailable");
      const attributes = join(snapshot, ".git", "info", "attributes");
      mkdirSync(dirname(attributes), { recursive: true });
      // Preserve blob bytes while retaining a commit tree for provenance reads.
      // info/attributes outranks committed .gitattributes files.
      writeFileSync(attributes, "* -filter -ident -working-tree-encoding -text\n");
    }
    if (snapshotCommit !== commit) {
      commitInputGit(snapshot!, ["-c", "core.hooksPath=/dev/null", "-c", "submodule.recurse=false", "checkout", "--quiet", "--force", "--detach", "--no-recurse-submodules", commit], snapshotEnv);
      snapshotCommit = commit;
    }
    return snapshot!;
  };
  try {
    for (const input of commitInputs(repository, base)) {
      const pathDigest = createHash("sha256").update(input.path).digest("hex");
      const location = `commit_content: ${input.commit.slice(0, 12)} file-sha256:${pathDigest}`;
      if (input.kind === "unsafe") {
        addFinding(findings, "unsafe_path"); notices.push(`${location} unsafe_path`); continue;
      }
      if (input.kind === "text") {
        for (const hunk of input.hunks) {
          const detected = sensitiveClasses(hunk.text);
          if (detected.size && input.path.startsWith(`${trustedTelegramVendor.relativeRoot}/`)) {
            const root = snapshotAt(input.commit);
            for (const finding of trustedVendorExemptions(join(root, input.path), root)) detected.delete(finding);
          }
          for (const finding of detected) {
            addFinding(findings, finding); notices.push(`${location}:${hunk.line} ${finding}`);
          }
        }
        continue;
      }
      const root = snapshotAt(input.commit);
      const detected = inspectPaths([join(root, input.path)], false, false, root, base, undefined, (path, kind, readContents) => {
        // inspectText's refusal depends on whether this particular filename
        // is classified as text, even when the blob bytes and media kind match.
        const key = `${input.blob}:${kind ?? "text"}:${isTextLikePath(path) ? "text-like" : "other"}`;
        let result = content.get(key);
        if (!result) { result = inspectFileContents(path, kind, readContents); content.set(key, result); }
        return result;
      });
      for (const [finding, count] of detected) {
        findings.set(finding, (findings.get(finding) ?? 0) + count); notices.push(`${location} ${finding}`);
      }
    }
  } catch {
    addFinding(findings, "inspection_error"); notices.push("commit_content: input unreadable");
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
  return findings;
}

export function formatPrivacyReport(findings: Map<FindingClass, number>, notices: string[] = []): string {
  if (findings.size === 0) {
    return ["PRIVACY GATE: PASS", ...notices, ""].join("\n");
  }
  const lines = ["PRIVACY GATE: FAIL"];
  for (const [finding, count] of [...findings].sort(([left], [right]) => left.localeCompare(right))) {
    lines.push(`${finding}: ${count}`);
  }
  /* File notices carry only a digest of the relative path and an optional
     line, so neither sensitive contents nor sensitive filename components
     reach public check logs. */
  lines.push(...notices);
  return `${lines.join("\n")}\n`;
}

const COMMIT_HASH = /^[0-9a-f]{40}$/;

const commitMessageFindingClasses = new Set<FindingClass>([
  "credential",
  "email_address",
  "home_path",
  "known_value",
]);

/**
 * Attribution trailers naming a TOOL rather than a person.
 *
 * A commit message is a publication surface and its trailers are the one part
 * of it a human never writes by hand, so they need a rule of their own. The
 * general vendor carve-out requires the exact local part `noreply`/`no-reply`.
 * The forge's automated sign-off uses one additional role address: the
 * `support` local part on its own `github.com` domain. Other local parts remain
 * attributable, including `<id>+<handle>@users.noreply.github.com`, which is
 * an account handle with a number in front of it.
 *
 * The exemption names an address the scan already found, never a span of text
 * to skip: three rounds of narrowing what to remove before scanning each left
 * another shape that survived the removal. So an address is dropped from the
 * result only when it is one of these role mailboxes AND it sits on a
 * machine-attribution trailer inside the trailer block. Everything else on
 * that line — a second address, a home path, a credential — was read anyway.
 */
const MACHINE_ATTRIBUTION_TRAILER = /^(?:co-authored-by|signed-off-by)[ \t]*:/i;
const FORGE_ROLE_LOCAL_PART = "support";
const FORGE_DOMAIN = "github.com";

function isMachineAttributionAddress(occurrence: EmailOccurrence): boolean {
  /* No vendor signs off with a quoted local part, and treating one as the same
     mailbox as the plain form would mean unquoting RFC 5322 inside a gate that
     has to fail closed, so a quoted role name stays attributable. */
  if (occurrence.localPart.startsWith('"')) return false;
  if (isForgeAccountAddress(occurrence.address)) return false;
  const localPart = occurrence.localPart.toLowerCase();
  if (localPart === "noreply" || localPart === "no-reply") return true;
  return localPart === FORGE_ROLE_LOCAL_PART && occurrence.domain.toLowerCase() === FORGE_DOMAIN;
}

/* Git reads a trailer block as a message's last paragraph: a run of
   `Token: value` lines that a blank line separates from everything before it,
   each token starting the line. A line anywhere else with the same shape is
   body prose, and prose is where people quote other people's addresses. */
const COMMIT_TRAILER_LINE = /^[A-Za-z0-9][A-Za-z0-9-]*[ \t]*:[ \t]*\S/;

/* `git cherry-pick -x` writes this line into the trailer block it copies, and
   git still reads that block as one — it is a prefix git generates itself. A
   block does not stop being a block because git annotated it. */
const CHERRY_PICK_TRAILER_LINE = /^\(cherry picked from commit [0-9a-f]{7,64}\)[ \t]*$/;

function isTrailerLine(line: string): boolean {
  return COMMIT_TRAILER_LINE.test(line) || CHERRY_PICK_TRAILER_LINE.test(line);
}

/* One commit message can carry several. A squash merge writes every commit of
   a pull request into one message — each behind a `* <subject>` bullet, the
   forge's own co-author paragraph behind a horizontal rule — and each of those
   messages keeps the trailer block it was written with. So git's rule reads
   every message the text concatenates, not only the last one. The bullets
   count only when the text IS that concatenation, which the forge marks by
   bulleting the paragraph right after the title; a body that merely holds a
   list is one message and keeps one trailer block. */
const EMBEDDED_MESSAGE_BULLET = /^\*[ \t]\S/;
const EMBEDDED_MESSAGE_RULE = /^-{3,}[ \t]*$/;

type MessageParagraph = { end: number; start: number };

/* Git separates paragraphs only at a line holding nothing but its own ASCII
   whitespace: space, tab and carriage return. `String.trim()` also blanks
   U+00A0, U+FEFF, vertical tab and form feed, and a line holding one of them
   would let body prose read as a trailer block git never parses. */
const GIT_BLANK_LINE = /^[ \t\r]*$/;

function messageParagraphs(lines: string[]): MessageParagraph[] {
  const found: MessageParagraph[] = [];
  let start: number | undefined;
  for (let index = 0; index <= lines.length; index += 1) {
    if (index < lines.length && !GIT_BLANK_LINE.test(lines[index])) {
      if (start === undefined) start = index;
      continue;
    }
    if (start !== undefined) found.push({ end: index, start });
    start = undefined;
  }
  return found;
}

/** The line numbers that sit inside a trailer block, of any embedded message. */
function trailerBlockLines(lines: string[]): Set<number> {
  const paragraphs = messageParagraphs(lines);
  const concatenated = paragraphs.length > 1
    && EMBEDDED_MESSAGE_BULLET.test(lines[paragraphs[1].start]);
  const block = new Set<number>();
  let segment: MessageParagraph[] = [];
  const closeSegment = (): void => {
    const last = segment.at(-1);
    /* A message's first paragraph is its subject, never its trailers. */
    if (last === undefined || segment.length < 2) return;
    for (let index = last.start; index < last.end; index += 1) {
      if (!isTrailerLine(lines[index])) return;
    }
    for (let index = last.start; index < last.end; index += 1) block.add(index);
  };
  for (const paragraph of paragraphs) {
    const rule = paragraph.end - paragraph.start === 1
      && EMBEDDED_MESSAGE_RULE.test(lines[paragraph.start]);
    const bullet = concatenated && EMBEDDED_MESSAGE_BULLET.test(lines[paragraph.start]);
    if (segment.length > 0 && (rule || bullet)) {
      closeSegment();
      segment = [];
    }
    segment.push(paragraph);
  }
  closeSegment();
  return block;
}

/* Occurrences arrive in ascending order, so one cursor walks the line starts
   alongside them; counting newlines per occurrence would be quadratic in the
   size of a commit message, and a commit message is written by whoever opens
   the pull request. */
function* addressLines(
  view: string,
  lines: string[],
  source?: EmailTextView["source"],
): Generator<{ line: number; occurrence: EmailOccurrence }> {
  let line = 0;
  let nextLineStart = lines[0].length + 1;
  for (const occurrence of emailOccurrences(view, source)) {
    while (line + 1 < lines.length && occurrence.index >= nextLineStart) {
      line += 1;
      nextLineStart += lines[line].length + 1;
    }
    yield { line, occurrence };
  }
}

export type CommitAddressReview = { attributable: string[]; exempt: string[] };
/** `signedCommits` are the protected push's first-parent commits that git
 * records as committed by the forge and whose GitHub signature was confirmed.
 * `squashAddresses` maps each first-parent squash of the pushed range to every
 * author and committer address GitHub recorded on the commits of the pull
 * request it landed, read only after that commit's own GitHub signature and
 * that pull request's merge were confirmed. */
export type LandedPushEvidence = { signedCommits: readonly string[]; squashAddresses?: Readonly<Record<string, readonly string[]>> };

function landedSquashAddresses(landed: LandedPushEvidence | undefined, commit: string): readonly string[] | undefined {
  const addresses = landed?.squashAddresses;
  return addresses && Object.hasOwn(addresses, commit) ? addresses[commit] : undefined;
}

/* Git ends a message for trailer parsing at its scissors line, written with the
   comment character: the cut line and everything after it are never trailers.
   This is the default comment character's line. A cut line under any other
   character is git's only when configured so, and neither reading may grant an
   exemption, so its presence leaves the message without one. */
const GIT_CUT_LINE = "------------------------ >8 ------------------------";

function gitTrailerParseEnd(message: string): number | undefined {
  const scissors = `# ${GIT_CUT_LINE}\n`;
  const at = message.indexOf("\n" + scissors);
  const end = message.startsWith(scissors) ? 0 : at === -1 ? message.length : at + 1;
  return message.slice(0, end).includes(GIT_CUT_LINE) ? undefined : end;
}

const COMPOSED_TRAILER_LINE = /^Co-authored-by: [^<>\r\n]+ <([^<>\s]+)>$/;

/** The raw offset of each forge-account mailbox that a `Co-authored-by` line
 * of the message's final trailer block carries and that GitHub recorded on a
 * commit of the landed pull request. A repeated mailbox is ambiguous and maps
 * to -1. Views of the message can expose more addresses; none of them can
 * create a trailer, so only the raw position is exempt. */
function squashTrailerOffsets(message: string, addresses: readonly string[]): Map<string, number> {
  const offsets = new Map<string, number>();
  const end = gitTrailerParseEnd(message);
  if (end === undefined) return offsets;
  const lines = message.slice(0, end).split("\n");
  const paragraphs = messageParagraphs(lines);
  const last = paragraphs.at(-1);
  if (!last || paragraphs.length < 2 || !lines.slice(last.start, last.end).every(isTrailerLine)) return offsets;
  const recorded = new Set(addresses.filter(isForgeAccountAddress));
  let offset = 0;
  for (let line = 0; line < last.end; line += 1) {
    const text = lines[line];
    const email = line >= last.start ? COMPOSED_TRAILER_LINE.exec(text)?.[1] : undefined;
    if (email && recorded.has(email)) {
      offsets.set(email, offsets.has(email) ? -1 : offset + text.length - email.length - 1);
    }
    offset += text.length + 1;
  }
  return offsets;
}

/**
 * Every address detected in a commit message, split by exemption.
 *
 * Detection reads the whole message, in the same views of it the gate reads
 * for any other publication surface, and the split happens afterwards on what
 * detection reported. An address the exemption does not name stays
 * attributable wherever it sits, including on the same line as an exempt one.
 */
export function commitMessageAddressReview(message: string, squashAddresses?: readonly string[]): CommitAddressReview {
  const attributable = new Set<string>();
  const exempt = new Set<string>();
  const squashOffsets = squashAddresses && squashTrailerOffsets(message, squashAddresses);
  for (const { text: view, source } of emailTextViews(message)) {
    const lines = view.split("\n");
    const block = trailerBlockLines(lines);
    for (const { line, occurrence } of addressLines(view, lines, source)) {
      const attributed = !block.has(line)
        || !MACHINE_ATTRIBUTION_TRAILER.test(lines[line])
        || !isMachineAttributionAddress(occurrence);
      const rawOffset = source ? source.raw.offsets[occurrence.index] : occurrence.index;
      const squashOffset = squashOffsets?.get(occurrence.address);
      const composedTrailer = squashOffset !== undefined && squashOffset >= 0 && squashOffset === rawOffset;
      (attributed && !composedTrailer ? attributable : exempt).add(occurrence.address);
    }
  }
  return { attributable: [...attributable], exempt: [...exempt] };
}

/* The commits the branch adds, newest first, one full hash per line. A hash
   holds no newline, so this read has no boundary to guess at — which is why
   the messages are fetched one at a time below rather than packed into this
   same stream. `--no-abbrev-commit` neutralises a checkout that configured
   `log.abbrevCommit`, and the shape check is what makes each hash safe to
   hand back to git as an argument. */
function branchCommitHashes(repository: string, base: string): string[] | undefined {
  const result = Bun.spawnSync({
    cmd: ["git", "-C", repository, "log", "--no-abbrev-commit", "--format=%H", `${base}..HEAD`],
    env: withoutUnsupportedApiCredentials(process.env),
    stderr: "pipe",
    stdout: "pipe",
  });
  if (result.exitCode !== 0) return undefined;
  const hashes = result.stdout.toString().split("\n").filter((line) => line !== "");
  return hashes.every((hash) => COMMIT_HASH.test(hash)) ? hashes : undefined;
}

/* cat-file frames each raw commit with its byte length. Message contents can
   contain any delimiter or resemble a hash without becoming a new record. */
function branchCommitMessages(repository: string, commits: string[]): Map<string, string> | undefined {
  if (commits.length === 0) return new Map();
  const result = Bun.spawnSync({
    cmd: ["git", "--no-replace-objects", "-C", repository, "cat-file", "--batch"],
    stdin: Buffer.from(commits.join("\n") + "\n"),
    env: withoutUnsupportedApiCredentials(process.env), stderr: "pipe", stdout: "pipe",
  });
  if (result.exitCode !== 0) return undefined;
  const messages = new Map<string, string>();
  const bytes = result.stdout;
  let cursor = 0;
  for (const commit of commits) {
    const headerEnd = bytes.indexOf(10, cursor);
    if (headerEnd < 0) return undefined;
    const header = bytes.subarray(cursor, headerEnd).toString("ascii");
    const match = /^([0-9a-f]{40,64}) commit (0|[1-9][0-9]*)$/.exec(header);
    if (!match || match[1] !== commit) return undefined;
    const size = Number(match[2]);
    cursor = headerEnd + 1;
    if (!Number.isSafeInteger(size) || size > bytes.length - cursor - 1 || bytes[cursor + size] !== 10) return undefined;
    const body = bytes.subarray(cursor, cursor + size);
    const messageStart = body.indexOf("\n\n");
    if (messageStart < 0) return undefined;
    // git log transcodes declared legacy encodings. Raw object bytes must
    // never silently replace their characters and hide a known value.
    const encoding = /^encoding (.+)$/m.exec(body.subarray(0, messageStart).toString("ascii"))?.[1];
    if (encoding && !/^utf-?8$/i.test(encoding)) return undefined;
    // git log --format=%B appended a newline; preserve that inspection input.
    messages.set(commit, body.subarray(messageStart + 2).toString("utf8") + "\n");
    cursor += size + 1;
  }
  return cursor === bytes.length ? messages : undefined;
}

/**
 * The messages this branch publishes when it is pushed.
 *
 * The range is `base..HEAD` — the commits the branch ADDS. It read
 * `base...HEAD` until #1315, and to `git log` the three-dot form is the
 * SYMMETRIC difference — not the ancestry cut the identical spelling means to
 * the `git diff` in `changedPaths`, which is how it got here. So every commit
 * already on the protected base but not on the branch was scanned too, and a
 * finding on one of them is reported against this pull request. Those messages
 * were published when they landed; this branch neither wrote them nor can
 * change them, and a branch that is merely BEHIND the base inherited every one
 * of them.
 *
 * That is what made the forge's "Update branch" button useless against such a
 * finding: the button merges the base tip, another merge lands on the base
 * seconds later, the gate resolves its base to the newer tip, and the branch
 * is behind again with the same finding nobody on it can fix.
 *
 * The identity half below has always read `base..HEAD`; the two halves of
 * `--check-commits` now read the same commits.
 */
export function commitMessageFindings(
  repository: string,
  base: string,
  notices?: string[],
  landed?: LandedPushEvidence,
): Map<FindingClass, number> {
  const findings = new Map<FindingClass, number>();
  const commits = branchCommitHashes(repository, base);
  if (commits === undefined) {
    addFinding(findings, "inspection_error");
    notices?.push("commit_message: range unreadable");
    return findings;
  }
  const messages = branchCommitMessages(repository, commits);
  if (messages === undefined) {
    addFinding(findings, "inspection_error");
    notices?.push("commit_message: framed messages unreadable");
    return findings;
  }
  for (const commit of commits) {
    const message = messages.get(commit)!;
    const messageFindings = sensitiveClasses(message);
    if (messageFindings.has("email_address")) {
      const { attributable, exempt } = commitMessageAddressReview(message, landedSquashAddresses(landed, commit));
      if (exempt.length > 0 && attributable.length === 0) messageFindings.delete("email_address");
    }
    const reported: FindingClass[] = [];
    for (const finding of messageFindings) {
      if (!commitMessageFindingClasses.has(finding)) continue;
      addFinding(findings, finding);
      reported.push(finding);
    }
    /* The notice names WHERE the finding is and never WHAT it is: this report
       is published as a check run's log on a public repository, and a report
       that quoted the address or the path to prove it leaked, leaks it.
       `git show -s <commit>` names it to whoever is fixing it. */
    if (reported.length > 0) {
      const classes = reported.sort((left, right) => left.localeCompare(right)).join(", ");
      notices?.push(`commit_message: ${commit.slice(0, 12)} message ${classes}`);
    }
  }
  return findings;
}

export type MergeBoundaryReview = { findings: Map<FindingClass, number>; notices: string[] };

type CommitIdentity = {
  address: string;
  commit: string;
  field: "author" | "committer";
  name: string;
  parentCount: number;
};

/* The forge's account namespace, `<id>+<handle>` or `<handle>` at the no-reply
   host of its own domain. The forge issues that address for one purpose: so a
   contributor's own address stays unpublished when their commits are. An
   identity on this host therefore names an account, and the account is already
   public on the pull request the moment it is opened — the composed trailer
   discloses nothing the contribution has not disclosed. Which account it is
   does not matter here, so no account is written down and none is read from
   the checkout. */
const FORGE_ACCOUNT_DOMAIN = `users.noreply.${FORGE_DOMAIN}`;
const COMPOSED_ATTRIBUTION_TRAILER = "Co-authored-by";

function isForgeAccountAddress(address: string): boolean {
  const separator = address.lastIndexOf("@");
  if (separator === -1) return false;
  return address.slice(separator + 1).toLowerCase() === FORGE_ACCOUNT_DOMAIN;
}

/* The mailbox the forge writes as COMMITTER on a merge commit it composes —
   the "Update branch" button or a merge run from the pull request page. It is
   the forge's own web-flow identity: it names the forge, it is the same address
   on every repository, and it identifies nobody. The account that pressed the
   button is the AUTHOR, and the rule above already reads that field.
   Stated here rather than left to the message rules: the merge boundary is the
   identity path, and an identity question is answered by identity rules. The
   machine-attribution mailbox rule reaches the same verdict on this address
   through the trailer the review composes below, so the gate's verdict on a
   forge-composed merge is what it was — but it was reached by a rule about
   MESSAGES, and narrowing that rule would have silently taken the forge's own
   merges with it.
   Like every exemption here, this one names an ADDRESS the scan already found
   and never skips a read: an identity is a name as well as a mailbox, and a
   commit can be committed under this mailbox with anything at all in the name
   beside it. That name is scanned, and a person in it is reported. */
const FORGE_COMPOSER_ADDRESS = ["noreply", FORGE_DOMAIN].join("@");

function isForgeComposerMailbox(address: string): boolean {
  return address.toLowerCase() === FORGE_COMPOSER_ADDRESS;
}

function isForgeComposerIdentityAddress(address: string, identity: CommitIdentity): boolean {
  return identity.field === "committer"
    && isForgeComposerMailbox(identity.address)
    && isForgeComposerMailbox(address);
}

function isForgeComposerAddress(address: string, identity: CommitIdentity, signedLanded: readonly string[] = []): boolean {
  const composed = identity.parentCount > 1 || (signedLanded.includes(identity.commit) && identity.name === "GitHub");
  return composed && isForgeComposerIdentityAddress(address, identity);
}

/** Each distinct identity git recorded on the commits the merge will squash. */
function branchIdentities(repository: string, base: string): CommitIdentity[] | undefined {
  const result = Bun.spawnSync({
    cmd: ["git", "-C", repository, "log", "--format=%H%x00%P%x00%an%x00%ae%x00%cn%x00%ce", `${base}..HEAD`],
    env: withoutUnsupportedApiCredentials(process.env),
    stderr: "pipe",
    stdout: "pipe",
  });
  if (result.exitCode !== 0) return undefined;
  const identities: CommitIdentity[] = [];
  /* An identity carries no newline — git refuses to record one — so a commit
     is a line and its six fields are NUL-separated within it. */
  for (const line of result.stdout.toString().split("\n")) {
    if (line === "") continue;
    const [commit, parents, authorName, authorAddress, committerName, committerAddress] = line.split("\0");
    if (committerAddress === undefined) return undefined;
    const parentCount = parents === "" ? 0 : parents.split(" ").length;
    const sameIdentity = committerName === authorName && committerAddress === authorAddress;
    /* Equal identities compose one finding. The forge mailbox is
       field-sensitive, so represent that pair as its committer record. */
    if (sameIdentity && isForgeComposerMailbox(committerAddress)) {
      identities.push({ address: committerAddress, commit, field: "committer", name: committerName, parentCount });
      continue;
    }
    identities.push({ address: authorAddress, commit, field: "author", name: authorName, parentCount });
    if (sameIdentity) continue;
    identities.push({ address: committerAddress, commit, field: "committer", name: committerName, parentCount });
  }
  return identities;
}

/* Read recorded identity fields in an attribution trailer. Field boundaries
   stay whitespace: synthetic angle brackets would hide a Markdown-obfuscated
   address as an HTML tag in the rendered-text inspection. */
function composedAttributionMessage(identity: CommitIdentity): string {
  return `squash merge\n\n${COMPOSED_ATTRIBUTION_TRAILER}: ${identity.name} ${identity.address}\n`;
}

/**
 * The identities the forge will publish in the commit it composes at merge.
 *
 * `--check-commits` reads the messages the branch carries, and the commit that
 * lands on the default branch is none of them: a squash merge writes a new
 * message and lifts every identity git recorded on the branch commits into a
 * `Co-authored-by:` trailer of its own. Nothing had ever read those identities,
 * so an address on no message at all reached the public history as a trailer.
 *
 * Git records an author and a committer on every commit and a commit cannot be
 * made without them, so the question is never whether an identity publishes but
 * whose. Three answers publish nobody: an account on the forge's no-reply host,
 * which the forge issues so that the account's own address is not what its
 * commits carry; the forge's own web-flow mailbox on a real merge commit the
 * forge composed; and the machine-attribution mailboxes the trailer rule
 * already names. Every other identity is a person, and is reported exactly as
 * an address in a file is.
 *
 * The no-reply host is read only here, on the identities the merge composes.
 * A commit message that writes such an address into a trailer by hand, or into
 * its body, keeps the narrow reading the trailer rule gives it — this is the
 * merge-boundary identity path, and it widens nothing else.
 */
export function mergeBoundaryReview(repository: string, base: string, signedLanded?: readonly string[]): MergeBoundaryReview {
  const findings = new Map<FindingClass, number>();
  const notices: string[] = [];
  const identities = branchIdentities(repository, base);
  if (identities === undefined) {
    addFinding(findings, "inspection_error");
    /* A failure of this check names itself too. It is one of two reads behind
       one flag, and a bare `inspection_error: 1` said which of them failed only
       to whoever went and read the source. */
    notices.push("merge_boundary: range unreadable");
    return { findings, notices };
  }
  for (const identity of identities) {
    const attribution = composedAttributionMessage(identity);
    // Names are publication text too. A safe mailbox cannot exempt a private
    // value in the recorded name when the forge composes its trailer.
    for (const finding of sensitiveClasses(attribution)) {
      if (finding === "email_address" || !commitMessageFindingClasses.has(finding)) continue;
      addFinding(findings, finding);
      notices.push(`merge_boundary: ${identity.commit.slice(0, 12)} ${identity.field} identity contains ${finding} (value withheld)`);
    }
    const { attributable } = commitMessageAddressReview(attribution);
    /* The composed trailer rules classify any exact `noreply` local part as
       machine attribution. For the forge's web-flow mailbox, the commit graph
       identifies a merge. A protected push can also verify GitHub's signature
       on each forge-committed first-parent commit it just published. */
    const unverifiedForgeComposer = isForgeComposerIdentityAddress(identity.address, identity)
      && !isForgeComposerAddress(identity.address, identity, signedLanded);
    const publishes = unverifiedForgeComposer || attributable.some((address) => {
      return !isForgeAccountAddress(address) && !isForgeComposerAddress(address, identity, signedLanded);
    });
    if (!publishes) continue;
    addFinding(findings, "email_address");
    /* The notice names the commit, the field and the trailer, and never the
       address: this report is itself published — a check run's log on a public
       repository — and a report that quotes the address to prove it leaked,
       leaks it. `git show -s <commit>` names it to whoever is fixing it. */
    notices.push(
      `merge_boundary: ${identity.commit.slice(0, 12)} ${identity.field} identity`
      + ` composes an attributable ${COMPOSED_ATTRIBUTION_TRAILER} trailer (address withheld)`,
    );
  }
  return { findings, notices };
}

export function reportPrivacyFindings(findings: Map<FindingClass, number>, notices: string[] = []): void {
  process.stdout.write(formatPrivacyReport(findings, notices));
  if (findings.size === 0) return;
  process.exitCode = 1;
}

export function runPublicationGate(arguments_: string[], landed?: LandedPushEvidence): void {
  if (arguments_.includes("--require-known-values") && !knownValues.hasFingerprints
    && (!knownValues.error || process.env.LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE === undefined)) {
    console.error("Known-value catalog unavailable. Set LLV_PRIVACY_KNOWN_VALUE_FINGERPRINTS_FILE to the committed scripts/privacy-known-value-fingerprints.json, or pass LLV_PRIVACY_KNOWN_VALUES_FILE or LLV_PRIVACY_KNOWN_VALUES.");
  }
  const repositoryArgument = argumentValue(arguments_, "--repository");
  const inspectionRoot = repositoryArgument ? resolve(repositoryArgument) : (repositoryRoot ?? resolve("."));
  const requestedBase = argumentValue(arguments_, "--base") ?? "origin/main";
  const repositoryPath = safePath(inspectionRoot);
  const repositoryError = repositoryPath.status !== "safe" || !repositoryPath.metadata?.isDirectory();
  const explicitPaths = requestedPaths(arguments_);
  const addedLines = arguments_.includes("--added-lines");
  const range = !repositoryError && (explicitPaths === undefined || arguments_.includes("--check-commits"))
    ? publicationRange(inspectionRoot, requestedBase)
    : { base: requestedBase, error: false, notices: [] };
  const trustedBase = range.base;
  const selection = addedLines ? { error: explicitPaths !== undefined, paths: [] } : explicitPaths === undefined
    ? changedPaths(arguments_, inspectionRoot, trustedBase)
    : {
      error: explicitPaths.length === 0,
      paths: explicitPaths.map((path) => isAbsolute(path) ? path : resolve(inspectionRoot, path)),
    };
  const notices: string[] = [...range.notices];
  const pathFindings = addedLines && !range.error && !repositoryError
    ? inspectCommitAdditions(inspectionRoot, trustedBase, arguments_.includes("--require-known-values"), notices)
    : inspectPaths(
    selection.paths,
    false,
    arguments_.includes("--require-known-values"),
    inspectionRoot,
    trustedBase,
    notices,
  );
  if (selection.error || repositoryError || range.error) {
    pathFindings.set("inspection_error", (pathFindings.get("inspection_error") ?? 0) + 1);
  }
  if (arguments_.includes("--check-commits")) {
    for (const [finding, count] of commitMessageFindings(inspectionRoot, trustedBase, notices, landed)) {
      pathFindings.set(finding, (pathFindings.get(finding) ?? 0) + count);
    }
    /* The branch commits publish their messages when they are pushed; the merge
       publishes a commit composed from their identities. Both are the commit
       surface, so one flag reads both. */
    const boundary = mergeBoundaryReview(inspectionRoot, trustedBase, landed?.signedCommits);
    for (const [finding, count] of boundary.findings) {
      pathFindings.set(finding, (pathFindings.get(finding) ?? 0) + count);
    }
    notices.push(...boundary.notices);
  }
  reportPrivacyFindings(pathFindings, notices);
}

async function runCli() {
  const args = process.argv.slice(2);
  const localCommitGate = process.env.CI === undefined && args.includes("--check-commits");
  let release: (() => void) | undefined;
  if (localCommitGate) {
    try {
      const slot = await (await import("./privacy-publication-slot")).acquirePrivacyPublicationSlot();
      release = slot.release;
    } catch {
      console.error("privacy publication slot unavailable");
      process.exitCode = 75;
      return;
    }
  }
  try {
    knownValues = compileKnownValues();
    runPublicationGate(args);
  } finally { release?.(); }
}

if (import.meta.main) void runCli();
else knownValues = compileKnownValues();
