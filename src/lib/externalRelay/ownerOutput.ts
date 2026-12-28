import { mentionsOwnerContext } from "./ownerContext";
import { hardenedRedact } from "@/lib/view/compactText";
import { redactStructuredText, sensitiveKey } from "@/lib/reviewHistory/redaction";
import { redactMonitorText } from "@/lib/monitor/redact";
import { decodeSensitiveText } from "@/lib/privacy/canonicalText";
import { knownProviderSecretOffset } from "@/lib/accounts/providerSecretRedaction";
import { currentOperatorSpawnCapability } from "@/lib/agent/operatorCapability";
import { existingInternalServiceHeaders, INTERNAL_SERVICES } from "@/lib/agent/callerClaims";
import { readRelayStore } from "./store";
import { relayPlainText } from "./answerText";
import { redactOwnerUrls } from "./ownerUrl";
import { viewerBootGateKey } from "../../../bin/viewerGateKey.mjs";

/** Structured replies cross the same egress boundary as transcript answers.
 * Tool arguments are inputs to the existing service-tool admission boundary. */
export function scrubOwnerReply(value: unknown, credentials: readonly string[] = [], plain = false, refuse = false): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const raw = value as Record<string, unknown>;
  if (raw.action === "call") return value;
  // A reply posted as an owner answer refuses every string it cannot prove clean.
  const text = (part: string) => refuse ? scrubOwnerAnswerText(part, credentials) : scrubOwnerOutput(part, credentials);
  const scrub = (part: unknown): unknown => typeof part === "string" ? text(part)
    : Array.isArray(part) ? part.map(scrub)
      : part && typeof part === "object" ? Object.fromEntries(Object.entries(part).map(([key, item]) => [key, scrub(item)])) : part;
  const clean = scrub(raw) as Record<string, unknown>;
  if (plain && raw.action === "reply" && typeof clean.text === "string") {
    clean.text = relayPlainText(clean.text, text);
  }
  // Offsets refer to the original text. Never retarget a mention after a scrub.
  if (clean.text !== raw.text) clean.mentions = [];
  return clean;
}

/** Owner-only egress boundary. Never log its input or a redaction failure. */
export function scrubOwnerOutput(text: string, credentials: readonly string[] = []): string {
  const store = readRelayStore();
  const known = [currentOperatorSpawnCapability(), viewerBootGateKey(process.env), process.env.LLV_SPAWN_CAPABILITY, process.env.LLV_CODEX_CLOUD_TOKEN, ...credentials,
    ...store.relays.map(r => r.credential), ...store.pending.flatMap(p => [p.poll_secret, p.code]),
    ...INTERNAL_SERVICES.flatMap(service => Object.values(existingInternalServiceHeaders(service)).flatMap(value => [value, value.slice(value.indexOf(".") + 1)])),
  ].filter((value): value is string => !!value).sort((a, b) => b.length - a.length);
  // Replace exact values first: generic filters must not leave a fragment of one.
  let clean = text;
  const forms = known.flatMap(value => [value, Buffer.from(value).toString("base64"), Buffer.from(value).toString("base64url")])
    .sort((a, b) => b.length - a.length);
  for (const value of forms) clean = clean.split(value).join("[redacted]");
  // Check known values before any pattern can cut an encoded value into parts.
  const decoded = decodeSensitiveText(clean, false, undefined, true);
  if (decoded.error || mentionsOwnerContext(decoded.text) || forms.some(value => decoded.text.includes(value))
    || knownProviderSecretOffset(decoded.text) >= 0) return "[redacted]";
  // A raw pattern may match only a suffix of an encoded credential. Require
  // its result to agree with redacting the original decoded input in full.
  const expectedCredentials = scrubOwnerCredentials(decoded.text);
  clean = scrubOwnerCredentials(clean);
  // Credential checks precede path replacement: an encoded suffix can look
  // like a path while leaving most of an opaque token visible.
  const decodedCredentials = decodeSensitiveText(clean, false, undefined, true);
  if (decodedCredentials.error || decodedCredentials.text !== expectedCredentials
    || scrubOwnerCredentials(decodedCredentials.text) !== decodedCredentials.text) return "[redacted]";
  // The shared structured sanitizer recognizes credential field names, decodes
  // JSON inside quoted strings, and masks an incomplete sensitive value
  // together with the rest of its text. It does not refuse; an owner answer
  // refuses such values separately through assertOwnerAnswerSafe. It also
  // shapes paths, so all credential checks must precede this call.
  // Shield home-root prefixes inside commands from its broader path shaping
  // (for example /homework). Keep suffixes visible for sensitive field names.
  let marker = "\uE000relay";
  while (clean.includes(marker) || decodedCredentials.text.includes(marker)) marker += "\uE001";
  const prefixes: string[] = [];
  clean = clean.replace(/(?<![\w:/~])\/(?:home|Users|root)(?=[A-Za-z0-9_.@-])/g, prefix => {
    // End in a lowercase letter, like each root, to retain camelCase boundaries.
    return `${marker}${prefixes.push(prefix) - 1}${marker}x`;
  });
  clean = redactStructuredText(clean, prose => redactMonitorText(redactOwnerUrls(prose)));
  clean = clean.replace(new RegExp(`${marker}(\\d+)${marker}x`, "g"), (_match, index: string) => prefixes[Number(index)]!);
  clean = scrubOwnerText(clean);
  // Inspect the shared decoded view without rewriting the answer's formatting.
  // Apply every egress rule, including retained provider fingerprints, to that
  // view. A recoverable secret or undecidable encoding withholds the output.
  const decodedOutput = decodeSensitiveText(clean, false, undefined, true);
  if (decodedOutput.error || scrubOwnerText(decodedOutput.text) !== decodedOutput.text
    || redactOwnerUrls(decodedOutput.text) !== decodedOutput.text) return "[redacted]";
  return clean;
}

function scrubOwnerCredentials(text: string): string {
  return hardenedRedact(text
    // Spawn capabilities and pairing credentials are opaque base64url values.
    .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, "[redacted]")
    .replace(/\b[a-f0-9]{64}\b/gi, "[redacted]"))
    // Cover armor whose header or footer was cut by an upstream length limit.
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-{0,5}[\s\S]*(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, "[redacted]")
    // A bounded error can embed an unfinished opener in JSON or an Error stack.
    .replace(/-----BEGIN(?: [A-Z ]*)?-{0,4}(?=$|[\r\n"'\\])/g, "[redacted]");
}

function scrubOwnerText(text: string): string {
  return scrubOwnerCredentials(text)
    // Home-relative, file URI, drive and UNC paths, including escaped spaces.
    // A POSIX path needs a known root or at least two segments: a lone /word
    // is also a chat command. Ordinary web URLs keep their paths.
    .replace(/file:\/\/[^\s<>"'`]+/gi, "[path]")
    .replace(/(?<![\w:])(?:[A-Za-z]:[\\/]|\\\\)[^\r\n<>"'`]+/g, "[path]")
    .replace(/(?<![\w:/])~(?:[A-Za-z0-9_-]+)?\/(?:\\ |[^\s<>"'`])+/g, "[path]")
    .replace(/(?<![\w:/])\/+?(?:home|Users|root|tmp|var|etc|opt|private|mnt|srv|proc)(?=\/|[\s<>"'`.,;:!?)}]|$)(?:\/(?:\\ |[^\s<>"'`,;:!?)}])*)*/g, "[path]")
    .replace(/(?<![\w:/])\/+?(?:\\ |[^/\s<>"'`,;:!?)}])+\/(?:\\ |[^\s<>"'`,;:!?)}])+/g, "[path]");
}

/** An owner answer that cannot be posted. The message never names its input. */
export class OwnerAnswerWithheld extends Error {
  constructor() { super("owner answer withheld: a credential value is unbounded or survived redaction"); }
}

/** Scrub text that is posted as an owner answer, and refuse it (throwing
 * OwnerAnswerWithheld) when a credential value cannot be proven gone. */
export function scrubOwnerAnswerText(text: string, credentials: readonly string[] = []): string {
  const clean = scrubOwnerOutput(text, credentials);
  assertOwnerAnswerSafe(text, clean);
  return clean;
}

// A masked value is a run of scrubber markers. Later rules can add a marker
// beside a mask: the UNC path rule rewrites the escapes after a doubly encoded
// "[redacted]" to "[redacted][path]". A quoted string is masked only by
// markers: a PIN or an OTP is a quoted run of digits.
const MASK = String.raw`\[(?:redacted[^\]]*|withheld|hidden|path)\]`;
const MASK_RUN = new RegExp(String.raw`^(?:${MASK}(?:\s*${MASK})*)?$`);
const NUMBER = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
// Usage counts are named after tokens (input_tokens, max_tokens): data.
const COUNT_KEY = /(?:tokens|count)$/i;

/** An unquoted JSON literal, a count or a number of fewer than four digits is
 * data. A longer bare number under any other credential key is a value, and
 * so is every other unquoted word. */
function masked(value: string, key: string, bare: boolean): boolean {
  if (MASK_RUN.test(value)) return true;
  if (!bare) return false;
  if (/^(?:true|false|null)$/.test(value)) return true;
  return NUMBER.test(value) && (COUNT_KEY.test(key.trim()) || value.replace(/\D/g, "").length < 4);
}

// Credential names the shared archive classifier leaves as data. A key with
// surrounding whitespace or separators names the same field. `pin: true` and
// `otp: 3` stay data through masked(), as for every other credential key.
const OWNER_CREDENTIAL_FIELD = /(?:^|_)(?:pass(?:_?(?:phrases?|codes?))?|pins?|otps?|mnemonics?|seed_?phrases?|(?:signing|encryption|master)_?keys?|(?:secret_?)?access_?keys?|passwords?_(?:confirmation|confirm|again|repeat|new|old|current|plain(?:text)?|raw|input|text))(?:_?(?:value|hash))?$/i;
function credentialKey(key: string): boolean {
  const trimmed = key.replace(/^[\s_.:=-]+|[\s_.:=-]+$/g, "");
  if (sensitiveKey(key) || sensitiveKey(trimmed)) return true;
  const raw = trimmed.replace(/[\s.-]+/g, "_");
  const separated = raw.replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2").replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  return OWNER_CREDENTIAL_FIELD.test(raw) || OWNER_CREDENTIAL_FIELD.test(separated);
}

// A double quote preceded by B backslashes delimits a string nested inside as
// many encoded strings as B has trailing one bits: `"` at depth 1, `\"` at 2,
// `\\\"` at 3. Literal backslashes add whole multiples of 2^depth.
function quoteDepth(text: string, index: number): number {
  let slashes = 0;
  while (text[index - 1 - slashes] === "\\") slashes++;
  let depth = 1;
  for (; slashes & 1; slashes >>= 1) depth++;
  return depth;
}

/** The index after a string's closing quote, or -1 when no end is proven:
 * the text, its physical line or an enclosing encoded string ends first. */
function stringEnd(text: string, start: number, limit = text.length): number {
  const quote = text[start];
  const depth = quote === '"' ? quoteDepth(text, start) : 1;
  for (let i = start + 1; i < Math.min(limit, text.length); i++) {
    const char = text[i];
    if (char === "\r" || char === "\n") return -1;
    if (quote === "'") {
      // A double quote may close an encoding around this single-quoted value.
      if (char === '"') return -1;
      if (char === "'" && quoteDepth(text, i) === 1) return i + 1;
    } else if (char === '"') {
      const level = quoteDepth(text, i);
      if (level === depth) return i + 1;
      if (level < depth) return -1;
    }
  }
  return -1;
}

function closingEscapes(text: string, end: number): number {
  return text[end - 1] === '"' ? (1 << (quoteDepth(text, end - 1) - 1)) - 1 : 0;
}

// An apostrophe after a word character is prose, as in the archive sanitizer,
// except after a lone Python string prefix: {u'password': u'value'}.
const PY_PREFIX = /(?:^|[^\w])[uUbBrR]$/;
const opensString = (text: string, i: number) => text[i] === '"'
  || (text[i] === "'" && (!/\w/.test(text[i - 1] ?? "") || PY_PREFIX.test(text.slice(Math.max(0, i - 2), i))));

type CredentialValue = { text: string; bare: boolean };
const KEY_SEPARATOR = /\s*:/y;
// An unquoted word inside a compound: a number, a literal or anything else
// that is neither structure nor a quoted string.
const BARE_WORD = /[^\s,:{}[\]"'\\]+/y;
const isKey = (text: string, from: number) => { KEY_SEPARATOR.lastIndex = from; return KEY_SEPARATOR.test(text); };

/** The end of a compound whose own strings sit at `depth`, or -1. Every value
 * in it other than an object key, quoted or not, is collected into `values`:
 * a compound under a credential key holds only masks and structure. */
function compoundEnd(text: string, start: number, depth: number, values: CredentialValue[]): number {
  const stack: string[] = [];
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (opensString(text, i)) {
      if (char === '"' && quoteDepth(text, i) < depth) return -1;
      const end = stringEnd(text, i);
      if (end < 0) return -1;
      if (!isKey(text, end)) values.push({ text: text.slice(i + 1, end - 1 - closingEscapes(text, end)), bare: false });
      i = end - 1;
    } else if ((char === "\r" || char === "\n") && depth > 1) return -1;
    else if (char === "{" || char === "[") stack.push(char === "{" ? "}" : "]");
    else if (char === "}" || char === "]") {
      if (stack.pop() !== char) return -1;
      if (!stack.length) return i + 1;
    } else if (char === "\\") {
      // Inside an encoded string, \n, \t and \uXXXX are the compound's
      // whitespace; an escaped quote is read on the next step.
      let next = i;
      while (text[next] === "\\") next++;
      if (/[nrtbf/]/.test(text[next] ?? "")) i = next;
      else if (text[next] === "u" && /^[\da-f]{4}$/i.test(text.slice(next + 1, next + 5))) i = next + 4;
      else i = next - 1;
    } else {
      BARE_WORD.lastIndex = i;
      const word = BARE_WORD.exec(text)?.[0];
      if (!word) continue;
      const after = i + word.length;
      i = after - 1;
      // A Python string prefix (u'…', b"…") belongs to the string after it.
      if (/^[uUbBrRfF]{1,2}$/.test(word) && (text[after] === "'" || text[after] === '"')) continue;
      if (!isKey(text, after)) values.push({ text: word, bare: true });
    }
  }
  return -1;
}

type CredentialAssignment = { key: string; quotedKey: boolean; bounded: boolean; values: CredentialValue[] };

function plainView(text: string): string {
  const decoded = decodeSensitiveText(text, false, undefined, true);
  return decoded.error ? text : decoded.text;
}

const MAX_KEY_CHARS = 256;

/** Every value assigned to a credential-named key, at any JSON encoding depth,
 * with whether the text proves where that value ends. */
function credentialAssignments(text: string): CredentialAssignment[] {
  const found: CredentialAssignment[] = [];
  const valueAt = (from: number, depth: number, key: string, quotedKey: boolean): CredentialAssignment | null => {
    const unbounded: CredentialAssignment = { key, quotedKey, bounded: false, values: [] };
    // An encoded string value starts after the backslashes that escape its quote.
    let start = from;
    while (text[start] === "\\") start++;
    if (text[start] !== '"') start = from;
    if (/[uUbBrR]/.test(text[start] ?? "") && text[start + 1] === "'") start++;
    const char = text[start];
    if (char === '"' || char === "'") {
      if (char === '"' && quoteDepth(text, start) < depth) return unbounded;
      const end = stringEnd(text, start);
      return { key, quotedKey, bounded: end >= 0, values: end < 0 ? [] : [{ text: text.slice(start + 1, end - 1 - closingEscapes(text, end)), bare: false }] };
    }
    if (char === "{" || char === "[") {
      const values: CredentialValue[] = [];
      return { key, quotedKey, bounded: compoundEnd(text, start, depth, values) >= 0, values };
    }
    const scalar = /^[^\s,;}\])"'\\&<>`*]+/.exec(text.slice(start, start + 4096))?.[0] ?? "";
    // A quoted key with no value at all was cut right after its separator.
    if (!scalar) return quotedKey ? unbounded : null;
    return { key, quotedKey, bounded: true, values: [{ text: scalar, bare: true }] };
  };
  const separators = /\s*[:=]\s*/y;
  for (let i = 0; i < text.length; i++) {
    if (!opensString(text, i)) continue;
    const end = stringEnd(text, i);
    if (end < 0) continue;
    separators.lastIndex = end;
    const separator = separators.exec(text);
    if (!separator) continue;
    const raw = text.slice(i + 1, end - 1 - closingEscapes(text, end));
    // No real field name is this long, so it is not classified: its value is
    // treated as unbounded and the answer is refused.
    if (raw.length > MAX_KEY_CHARS) { found.push({ key: raw, quotedKey: true, bounded: false, values: [] }); continue; }
    const key = plainView(raw);
    if (!credentialKey(key)) continue;
    const value = valueAt(end + separator[0].length, text[i] === '"' ? quoteDepth(text, i) : 1, key, true);
    if (value) found.push(value);
  }
  for (const match of text.matchAll(/(?<![\w.\\-])([A-Za-z_][\w.-]*)[ \t]*(?:=|:(?!\/\/))[ \t]*/g)) {
    if (!credentialKey(match[1]!)) continue;
    const value = valueAt(match.index + match[0].length, 1, match[1]!, false);
    if (value) found.push(value);
  }
  return found;
}

/** Owner answers are posted to a group, so redaction is not enough for them.
 * Refuse when the input assigns a credential a value with no proven end (cut
 * by a length limit or an enclosing encoding, at any depth), when a credential
 * value from the input is still readable in the output, or when the output
 * still carries an unmasked quoted credential field. */
export function assertOwnerAnswerSafe(input: string, output: string): void {
  const views = (text: string) => {
    const plain = plainView(text);
    return plain === text ? [text] : [text, plain];
  };
  const outputs = views(output);
  for (const view of views(input)) for (const assignment of credentialAssignments(view)) {
    if (!assignment.bounded) throw new OwnerAnswerWithheld();
    for (const value of assignment.values) {
      const plain = plainView(value.text).trim();
      if (plain.length < 8 || masked(plain, assignment.key, value.bare)) continue;
      // Unquoted prose words need a digit and a letter: "API key: configured"
      // must not refuse an answer that says "configured" again elsewhere.
      if (value.bare && !NUMBER.test(plain) && !(/\d/.test(plain) && /[A-Za-z]/.test(plain))) continue;
      if (outputs.some(text => text.includes(plain))) throw new OwnerAnswerWithheld();
    }
  }
  for (const view of outputs) for (const assignment of credentialAssignments(view)) {
    if (!assignment.quotedKey) continue;
    if (!assignment.bounded || assignment.values.some(value => !masked(plainView(value.text).trim(), assignment.key, value.bare))) throw new OwnerAnswerWithheld();
  }
}
