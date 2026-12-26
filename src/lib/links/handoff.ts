/**
 * One-click linking, what both installs agree on
 * (docs/design/linked-installs.md M.14). The connecting install keeps a secret
 * (`verifier`) and sends only its digest (`challenge`) with its request; the
 * accepting install gives the pairing code to whoever presents the secret,
 * after its operator confirmed. Both sides show the same short match code,
 * derived from the challenge, so the operator can tell their own request from
 * a stranger's.
 */
import { createHash } from "node:crypto";

/** A request waits this long for the operator and the code's collection. */
export const LINK_REQUEST_TTL_MS = 10 * 60_000;
/** The most projects one request proposes to share. */
export const LINK_REQUEST_PROJECTS = 20;

export const REQUEST_ID = /^[0-9a-f]{32}$/;
export const CHALLENGE = /^[0-9a-f]{64}$/;
export const VERIFIER = /^[A-Za-z0-9_-]{43}$/;

export const challengeOf = (verifier: string) => createHash("sha256").update(verifier).digest("hex");

const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** Eight characters both installs derive from the request's challenge. */
export function matchCode(challenge: string): string {
  const bytes = createHash("sha256").update(`delegatus.link-match:${challenge}`).digest();
  const text = [...bytes.subarray(0, 8)].map((value) => alphabet[value & 31]).join("");
  return `${text.slice(0, 4)}-${text.slice(4)}`;
}

/** Control, line-separator and direction-override characters, and the blank Braille cell. */
const UNSAFE_LABEL = new RegExp("[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069\\u2800]", "g");
/** Characters nobody sees: zero-width, joiners, marks, soft hyphens. */
const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** A label as one bounded line that holds only what a reader can see. */
export const peerLabel = (value: string) => value.replace(UNSAFE_LABEL, " ").replace(UNSEEN, "").normalize("NFC").replace(/\s+/g, " ").trim().slice(0, 100).trim();
/** Every character NFKC reads as a parenthesis, for use inside a character class. */
const OPENING = "(\uff08\ufe35\ufe59\u207d\u208d", CLOSING = ")\uff09\ufe36\ufe5a\u207e\u208e";
export const PARENTHESES = OPENING + CLOSING;
const PARENTHESISED = new RegExp(`[${OPENING}]([^${PARENTHESES}]*)[${CLOSING}]`, "g");
/** The label taken in for the machine `install`. "(8 hex)" is how this product
    writes an authenticated id, so a label keeps that form for its own id only. */
export const machineName = (value: string, install: string | null) => peerLabel(peerLabel(value).replace(PARENTHESISED, (form, inner: string) => {
  const id = inner.normalize("NFKC").trim().toLowerCase();
  return /^[0-9a-f]{8}$/.test(id) && !install?.startsWith(id) ? " " : form;
}));

/** The confirm page of one request on the accepting install. */
export const confirmPath = (request: string) => `/links/authorize?request=${request}`;
