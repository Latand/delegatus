import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeEach, expect, test } from "bun:test";

import {
  AccountProjectBindingsUnreadableError,
  accountProjectBindings,
  allowedAccountIdsForProject,
  bindAccountToProject,
  capacityRefusalOf,
  chooseProjectAccounts,
  ownAccountIdsForProject,
  projectAccountRefusalDetail,
  projectAllowsAccount,
  projectsForAccount,
  readableAccountRefusal,
  unbindAccountFromProject,
} from "./projectBindings";
import { withAccountMutationLockAsync } from "./accountMutation";
import { BINDINGS_SOURCE, resetAccountCollectionsForTests } from "./accountsStore";
import { clearAccountFixture, seedAccountSource } from "./accountsStoreFixture";
import { persistProjectAliases, recordProjectRemote, resetProjectAliasesForTests } from "@/lib/projects/aliases";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-account-project-bindings-"));
const ORIGINAL_STATE = process.env.LLV_STATE_DIR;
const STATE = path.join(SANDBOX, "state");
process.env.LLV_STATE_DIR = STATE;
const RECORD = path.join(STATE, "account-project-bindings.json");

const RESERVED = "acct-reserved";
const SHARED = "acct-shared";
const ATLAS = "project-atlas";
const BEACON = "project-beacon";

beforeEach(() => {
  fs.rmSync(STATE, { recursive: true, force: true });
  process.env.LLV_STATE_DIR = STATE;
  resetAccountCollectionsForTests();
  resetProjectAliasesForTests();
});

afterAll(() => {
  if (ORIGINAL_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = ORIGINAL_STATE;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

/**
 * Puts `content` on record, bypassing the store, the way damage arrives.
 *
 * Since #1870 the record is the `accounts` collection of state.sqlite, imported
 * once from `account-project-bindings.json`. Damage still arrives as those
 * bytes: what will not parse at all is imported as a recorded GAP, and what
 * parses into something that is not a binding list is imported verbatim and
 * refused by the same validator. Both answer the same way — a refusal, never an
 * empty list.
 */
function damage(content: string): void {
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(RECORD, content, "utf8");
  resetAccountCollectionsForTests();
}

test("an unbound project allows every account, and the first binding is what fences it", () => {
  expect(allowedAccountIdsForProject(ATLAS, "claude")).toBeNull();
  expect(projectAllowsAccount(ATLAS, "claude", SHARED)).toBe(true);

  expect(bindAccountToProject("claude", RESERVED, ATLAS).ok).toBe(true);

  expect(allowedAccountIdsForProject(ATLAS, "claude")).toEqual([RESERVED]);
  expect(projectAllowsAccount(ATLAS, "claude", RESERVED)).toBe(true);
  expect(projectAllowsAccount(ATLAS, "claude", SHARED)).toBe(false);
  /* Every OTHER project is untouched by the binding — the constraint is opt-in
     per project, so nothing changes for anyone who never configures it. */
  expect(allowedAccountIdsForProject(BEACON, "claude")).toBeNull();
  expect(projectAllowsAccount(BEACON, "claude", RESERVED)).toBe(true);
});

test("the fence is per engine: a Claude binding leaves the project's Codex selection open", () => {
  bindAccountToProject("claude", RESERVED, ATLAS);
  expect(allowedAccountIdsForProject(ATLAS, "claude")).toEqual([RESERVED]);
  expect(allowedAccountIdsForProject(ATLAS, "codex")).toBeNull();
  expect(projectAllowsAccount(ATLAS, "codex", SHARED)).toBe(true);
});

test("the relation is many-to-many in both directions", () => {
  bindAccountToProject("claude", RESERVED, ATLAS);
  bindAccountToProject("claude", SHARED, ATLAS);
  bindAccountToProject("claude", SHARED, BEACON);

  expect(allowedAccountIdsForProject(ATLAS, "claude")).toEqual([RESERVED, SHARED]);
  expect(projectsForAccount("claude", SHARED)).toEqual([ATLAS, BEACON]);
  expect(projectsForAccount("claude", RESERVED)).toEqual([ATLAS]);
});

test("a mutation is confirmed by the record read back, not by its own echo", () => {
  const added = bindAccountToProject("claude", RESERVED, ATLAS);
  expect(added.ok).toBe(true);
  if (!added.ok) throw new Error("bind refused");
  expect(added.changed).toBe(true);
  /* The returned bindings come from a fresh read of the file, so an independent
     read of the same store has to agree with them exactly. */
  expect(added.bindings).toEqual(accountProjectBindings());

  const again = bindAccountToProject("claude", RESERVED, ATLAS);
  expect(again).toMatchObject({ ok: true, changed: false });

  const removed = unbindAccountFromProject("claude", RESERVED, ATLAS);
  expect(removed).toMatchObject({ ok: true, changed: true });
  if (!removed.ok) throw new Error("unbind refused");
  expect(removed.bindings).toEqual([]);
  expect(accountProjectBindings()).toEqual([]);
  expect(allowedAccountIdsForProject(ATLAS, "claude")).toBeNull();

  expect(unbindAccountFromProject("claude", RESERVED, ATLAS)).toMatchObject({ ok: true, changed: false });
});

test("a regular file in the state path refuses every read; it never reads as unbound", async () => {
  /* The state directory cannot exist because its parent is a FILE, so every
     read of the record fails with ENOTDIR. Answered as "the record is not
     there", that is "nobody bound anything" — every account allowed on exactly
     the projects a binding was written to reserve, in the one condition where
     the fence matters most. Absence has to be CONFIRMED to mean unbound, and
     here it cannot be.

     Held inside an already-acquired account mutation transaction on purpose:
     the store re-enters that transaction instead of taking the lock a second
     time, so this also covers the composition the API route uses. */
  const blocker = path.join(SANDBOX, "not-a-directory");
  fs.writeFileSync(blocker, "occupied", "utf8");
  fs.mkdirSync(STATE, { recursive: true });
  await withAccountMutationLockAsync(async () => {
    process.env.LLV_STATE_DIR = path.join(blocker, "state");
    try {
      expect(() => allowedAccountIdsForProject(ATLAS, "claude")).toThrow(AccountProjectBindingsUnreadableError);
      expect(() => projectAllowsAccount(ATLAS, "claude", SHARED)).toThrow(AccountProjectBindingsUnreadableError);
      expect(() => accountProjectBindings()).toThrow(/ENOTDIR/);
      /* And the mutation refuses on the record rather than on the write: it
         never read a list it could append to. */
      expect(bindAccountToProject("claude", RESERVED, ATLAS)).toMatchObject({ ok: false, code: "RECORD_UNREADABLE" });
    } finally {
      process.env.LLV_STATE_DIR = STATE;
    }
  });
  fs.rmSync(blocker, { force: true });
});

test("a dangling link where the record belongs is damage, not absence", () => {
  /* `existsSync` and `readFileSync` both report a dangling link exactly the way
     they report a pathname with nothing at it. The record's absence is
     established by an lstat instead, which does not follow the last link. */
  const repaired = path.join(STATE, "account-project-bindings.repair.json");
  fs.mkdirSync(STATE, { recursive: true });
  fs.symlinkSync(repaired, RECORD);

  expect(fs.existsSync(RECORD)).toBe(false);
  expect(() => allowedAccountIdsForProject(ATLAS, "claude")).toThrow(AccountProjectBindingsUnreadableError);
  expect(() => projectAllowsAccount(ATLAS, "claude", SHARED)).toThrow(AccountProjectBindingsUnreadableError);
  expect(() => accountProjectBindings()).toThrow(/could not be read/);
  expect(bindAccountToProject("claude", RESERVED, ATLAS)).toMatchObject({ ok: false, code: "RECORD_UNREADABLE" });

  /* Since #1870 the repair is a write, which replaces the rows and clears the
     recorded gap. */
  expect(bindAccountToProject("claude", RESERVED, ATLAS, () => "2026-08-30T00:00:00.000Z").ok).toBe(false);
  seedAccountSource(BINDINGS_SOURCE, { schemaVersion: 1, bindings: [] });
  expect(allowedAccountIdsForProject(ATLAS, "claude")).toBeNull();
});

/* The two cases below need a uid the filesystem can refuse. Root cannot be
   refused, so they are skipped there rather than asserting nothing. */
const REFUSABLE_UID = typeof process.getuid === "function" && process.getuid() !== 0;

test.skipIf(!REFUSABLE_UID)("a record whose bytes this process cannot read refuses after its existence is established", () => {
  damage(JSON.stringify({ schemaVersion: 1, bindings: [] }));
  fs.chmodSync(RECORD, 0o000);
  try {
    expect(() => allowedAccountIdsForProject(ATLAS, "claude")).toThrow(/EACCES/);
    expect(() => projectAllowsAccount(ATLAS, "claude", SHARED)).toThrow(AccountProjectBindingsUnreadableError);
    expect(bindAccountToProject("claude", RESERVED, ATLAS)).toMatchObject({ ok: false, code: "RECORD_UNREADABLE" });
  } finally {
    fs.chmodSync(RECORD, 0o600);
  }
});

test.skipIf(!REFUSABLE_UID)("a write that cannot land is refused rather than reported ok", async () => {
  /* The record is genuinely absent and the directory that would hold it cannot
     be written. The read is unbound, as it always was; the write fails, and the
     mutation reports the failure instead of a binding it never stored.

     The lock is taken while the directory is still writable and the mutation
     re-enters that transaction, so what fails here is the record write itself. */
  fs.mkdirSync(STATE, { recursive: true });
  await withAccountMutationLockAsync(async () => {
    fs.chmodSync(STATE, 0o500);
    try {
      const result = bindAccountToProject("claude", RESERVED, ATLAS);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("a failed write was reported as ok");
      /* Since #1870 a state directory that cannot be written is one the store
         cannot be opened in, so the refusal names the record rather than the
         write: either way nothing was stored and nothing was reported ok. */
      expect(["STORE_ERROR", "RECORD_UNREADABLE"]).toContain(result.code);
      expect(fs.existsSync(RECORD)).toBe(false);
    } finally {
      fs.chmodSync(STATE, 0o700);
    }
  });
});

test("malformed input is refused with the field it names, and changes nothing", () => {
  expect(bindAccountToProject("gemini", RESERVED, ATLAS)).toMatchObject({ ok: false, code: "INVALID_ENGINE" });
  expect(bindAccountToProject("claude", "  ", ATLAS)).toMatchObject({ ok: false, code: "INVALID_ACCOUNT" });
  expect(bindAccountToProject("claude", RESERVED, "")).toMatchObject({ ok: false, code: "INVALID_PROJECT" });
  expect(accountProjectBindings()).toEqual([]);
});

/* The record has three states and only ONE of them means unbound. A damaged
   record read as an empty list would say "no project is bound", which allows
   every account on precisely the projects a binding was written to reserve —
   the reservation would disappear in the condition where it matters most. */
const DAMAGED: readonly [name: string, content: string][] = [
  ["an empty file", ""],
  ["truncated JSON", '{"schemaVersion":1,"bindings":[{"engine":"claude","accountId":"acct-reserved"'],
  ["text that is not JSON at all", "{ not json"],
  ["a JSON null", "null"],
  ["a JSON array at the root", "[]"],
  ["a JSON string at the root", '"account-project-bindings"'],
  ["a schema version from the future", '{"schemaVersion":2,"bindings":[]}'],
  ["no schema version", '{"bindings":[]}'],
  ["a schema version that is not a number", '{"schemaVersion":"1","bindings":[]}'],
  ["no bindings key", '{"schemaVersion":1}'],
  ["bindings that are not a list", '{"schemaVersion":1,"bindings":{}}'],
  ["a null row", '{"schemaVersion":1,"bindings":[null]}'],
  ["a row for an engine that does not exist", '{"schemaVersion":1,"bindings":[{"engine":"gemini","accountId":"acct-reserved","project":"project-atlas","createdAt":"2026-08-30T00:00:00.000Z"}]}'],
  ["a row with a blank account", '{"schemaVersion":1,"bindings":[{"engine":"claude","accountId":"   ","project":"project-atlas","createdAt":"2026-08-30T00:00:00.000Z"}]}'],
  ["a row with a numeric project", '{"schemaVersion":1,"bindings":[{"engine":"claude","accountId":"acct-reserved","project":7,"createdAt":"2026-08-30T00:00:00.000Z"}]}'],
  ["one good row and one damaged row", '{"schemaVersion":1,"bindings":[{"engine":"claude","accountId":"acct-reserved","project":"project-atlas","createdAt":"2026-08-30T00:00:00.000Z"},{"engine":"claude","project":"project-atlas"}]}'],
];

for (const [name, content] of DAMAGED) {
  test(`a record with ${name} refuses every read and never widens a project`, () => {
    damage(content);
    expect(() => accountProjectBindings()).toThrow(AccountProjectBindingsUnreadableError);
    /* The two answers that would widen: null ("this project is unbound, every
       account may carry it") and true ("this account is allowed"). */
    expect(() => allowedAccountIdsForProject(ATLAS, "claude")).toThrow(AccountProjectBindingsUnreadableError);
    expect(() => allowedAccountIdsForProject(BEACON, "codex")).toThrow(AccountProjectBindingsUnreadableError);
    expect(() => projectAllowsAccount(ATLAS, "claude", SHARED)).toThrow(AccountProjectBindingsUnreadableError);
    expect(() => projectAllowsAccount(null, "claude", SHARED)).toThrow(AccountProjectBindingsUnreadableError);
    expect(() => projectsForAccount("claude", RESERVED)).toThrow(AccountProjectBindingsUnreadableError);
  });
}

test("a record this process cannot read at all is damaged, not absent", () => {
  /* A directory where the record belongs is the #1870 tombstone: the record
     moved into state.sqlite. With no import on record in that database, what
     it said is gone — which is damage, and never "nobody bound anything". */
  fs.mkdirSync(RECORD, { recursive: true });
  resetAccountCollectionsForTests();
  expect(() => allowedAccountIdsForProject(ATLAS, "claude")).toThrow(AccountProjectBindingsUnreadableError);
  expect(() => accountProjectBindings()).toThrow(/no longer holds it/);
  expect(bindAccountToProject("claude", RESERVED, ATLAS)).toMatchObject({ ok: false, code: "RECORD_UNREADABLE" });
});

test("a damaged record refuses both mutations and is left exactly as it was", () => {
  const content = '{"schemaVersion":1,"bindings":[{"engine":"claude","accountId":"acct-reserved"';
  damage(content);

  const added = bindAccountToProject("claude", RESERVED, ATLAS);
  expect(added).toMatchObject({ ok: false, code: "RECORD_UNREADABLE", bindings: [] });
  if (added.ok) throw new Error("a damaged record accepted a binding");
  expect(added.message).toContain("account-project-bindings.json");
  expect(added.message).toContain("repaired or removed");

  const removed = unbindAccountFromProject("claude", RESERVED, ATLAS);
  expect(removed).toMatchObject({ ok: false, code: "RECORD_UNREADABLE" });

  /* Refusing without writing is also what keeps the damaged record intact for
     repair: a mutation that read it as empty would have replaced it with its
     own single row and taken every other binding with it. The bytes are kept
     beside the tombstone, under the name the refusal carries. */
  const kept = fs.readdirSync(STATE).filter((name) => name.startsWith("account-project-bindings.json.unreadable-"));
  expect(kept).toHaveLength(1);
  expect(fs.readFileSync(path.join(STATE, kept[0]!), "utf8")).toBe(content);
});

test("an absent record is the only state that means unbound", () => {
  expect(fs.existsSync(RECORD)).toBe(false);
  expect(allowedAccountIdsForProject(ATLAS, "claude")).toBeNull();
  expect(projectAllowsAccount(ATLAS, "claude", SHARED)).toBe(true);
  expect(accountProjectBindings()).toEqual([]);

  /* And a record damaged AFTER a fence was written does not release it: the
     project stops selecting accounts instead of accepting all of them. */
  expect(bindAccountToProject("claude", RESERVED, ATLAS).ok).toBe(true);
  expect(projectAllowsAccount(ATLAS, "claude", SHARED)).toBe(false);
  seedAccountSource(BINDINGS_SOURCE, "{ not json");
  expect(() => projectAllowsAccount(ATLAS, "claude", SHARED)).toThrow(AccountProjectBindingsUnreadableError);

  /* Emptying the damaged record is the repair, and it restores the state the
     project had before anyone bound it. */
  clearAccountFixture(BINDINGS_SOURCE);
  expect(allowedAccountIdsForProject(ATLAS, "claude")).toBeNull();
});

test("a project spelled by an alias source reads the binding its target holds", () => {
  /* The scanner answers with the pre-convergence id for a checkout whose
     repository identities have since converged. Written from one spelling and
     read from the other, the fence has to be the same fence. */
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(
    path.join(STATE, "project-aliases.json"),
    JSON.stringify({ schemaVersion: 1, aliases: { "project-atlas-old": ATLAS }, displayNames: { [ATLAS]: "Atlas" } }),
    "utf8",
  );
  resetProjectAliasesForTests();

  expect(bindAccountToProject("claude", RESERVED, "project-atlas-old").ok).toBe(true);
  expect(accountProjectBindings()).toMatchObject([{ project: ATLAS }]);
  expect(allowedAccountIdsForProject(ATLAS, "claude")).toEqual([RESERVED]);
  expect(allowedAccountIdsForProject("project-atlas-old", "claude")).toEqual([RESERVED]);
  expect(projectAllowsAccount("project-atlas-old", "claude", SHARED)).toBe(false);

  expect(unbindAccountFromProject("claude", RESERVED, ATLAS)).toMatchObject({ ok: true, changed: true });
  expect(allowedAccountIdsForProject("project-atlas-old", "claude")).toBeNull();
  fs.rmSync(path.join(STATE, "project-aliases.json"), { force: true });
  resetProjectAliasesForTests();
});

test("an alias introduced AFTER the row was persisted holds the same fence", () => {
  /* The alias may arrive at any time: two repository identities converge long
     after a binding was written, and the row on record still carries the
     pre-convergence spelling. Canonicalizing only the REQUESTED project and
     comparing it against that raw spelling answers `null` for both spellings at
     once — which is "nobody bound this project", which is every account allowed
     on precisely the project a binding was written to reserve. The fence has to
     survive its project being renamed under it, so the stored spelling is
     canonicalized on the way out of the record too. */
  const OLD = "project-atlas-preconvergence";
  expect(bindAccountToProject("claude", RESERVED, OLD).ok).toBe(true);
  expect(accountProjectBindings()).toMatchObject([{ project: OLD }]);

  fs.writeFileSync(
    path.join(STATE, "project-aliases.json"),
    JSON.stringify({ schemaVersion: 1, aliases: { [OLD]: ATLAS }, displayNames: { [ATLAS]: "Atlas" } }),
    "utf8",
  );
  resetProjectAliasesForTests();

  /* Both spellings are the one project, and the account nobody bound is refused
     on it — the assertion that fails the moment the fence reads as unbound. */
  expect(allowedAccountIdsForProject(ATLAS, "claude")).toEqual([RESERVED]);
  expect(allowedAccountIdsForProject(OLD, "claude")).toEqual([RESERVED]);
  expect(projectAllowsAccount(ATLAS, "claude", SHARED)).toBe(false);
  expect(projectAllowsAccount(OLD, "claude", SHARED)).toBe(false);
  expect(projectsForAccount("claude", RESERVED)).toEqual([ATLAS]);
  expect(accountProjectBindings()).toMatchObject([{ project: ATLAS }]);

  /* And the row is removable under the spelling the project now has: an unbind
     that reported `ok` while the fence stayed standing would be the same lie in
     the other direction. */
  expect(unbindAccountFromProject("claude", RESERVED, ATLAS)).toMatchObject({ ok: true, changed: true });
  expect(accountProjectBindings()).toEqual([]);
  expect(allowedAccountIdsForProject(ATLAS, "claude")).toBeNull();
  expect(allowedAccountIdsForProject(OLD, "claude")).toBeNull();
});

test("a stored spelling padded with whitespace still fences its project", () => {
  /* A row is accepted when its project TRIMS to something, so a hand-edited or
     older record can hold `" project-atlas "`. Compared raw against a trimmed
     request it matches neither spelling, and both lookups then answer "nobody
     bound this project" — the fence disappearing on the one project it was
     written for. The stored spelling is normalized on the way out for the same
     reason an alias is, so the padded row is the same fence. */
  damage(JSON.stringify({
    schemaVersion: 1,
    bindings: [{
      engine: "claude",
      accountId: RESERVED,
      project: `  ${ATLAS}\t`,
      createdAt: "2026-08-30T00:00:00.000Z",
    }],
  }));

  expect(allowedAccountIdsForProject(ATLAS, "claude")).toEqual([RESERVED]);
  expect(projectAllowsAccount(ATLAS, "claude", SHARED)).toBe(false);
  expect(accountProjectBindings()).toMatchObject([{ project: ATLAS }]);
  expect(projectsForAccount("claude", RESERVED)).toEqual([ATLAS]);

  /* And it is removable under the spelling the project actually has, so the
     padding cannot leave a row nothing can address. */
  expect(unbindAccountFromProject("claude", RESERVED, ATLAS)).toMatchObject({ ok: true, changed: true });
  expect(accountProjectBindings()).toEqual([]);
});

test("rows for two spellings that have converged are one binding, and one unbind removes both", () => {
  /* A record written across a convergence carries both spellings for what is
     now one project. Counted separately they are a duplicate chip in the panel
     and a binding that survives its own removal. */
  const OLD = "project-atlas-preconvergence";
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(
    path.join(STATE, "project-aliases.json"),
    JSON.stringify({ schemaVersion: 1, aliases: { [OLD]: ATLAS }, displayNames: { [ATLAS]: "Atlas" } }),
    "utf8",
  );
  resetProjectAliasesForTests();
  damage(JSON.stringify({
    schemaVersion: 1,
    bindings: [
      { engine: "claude", accountId: RESERVED, project: OLD, createdAt: "2026-08-01T00:00:00.000Z" },
      { engine: "claude", accountId: RESERVED, project: ATLAS, createdAt: "2026-08-02T00:00:00.000Z" },
    ],
  }));

  expect(accountProjectBindings()).toEqual([
    { engine: "claude", accountId: RESERVED, project: ATLAS, createdAt: "2026-08-01T00:00:00.000Z", fallback: false },
  ]);
  expect(allowedAccountIdsForProject(OLD, "claude")).toEqual([RESERVED]);
  expect(projectsForAccount("claude", RESERVED)).toEqual([ATLAS]);

  expect(unbindAccountFromProject("claude", RESERVED, OLD)).toMatchObject({ ok: true, changed: true });
  expect(accountProjectBindings()).toEqual([]);
  expect(allowedAccountIdsForProject(ATLAS, "claude")).toBeNull();
  expect(allowedAccountIdsForProject(OLD, "claude")).toBeNull();
});

test("the refusal wording names capacity, the project and the accounts it may use", () => {
  expect(projectAccountRefusalDetail(
    { kind: "not_allowed", accountId: SHARED, allowedAccountIds: [RESERVED] },
    "claude",
    ATLAS,
  )).toBe(`claude account ${SHARED} is not allowed on project ${ATLAS} (allowed claude accounts: ${RESERVED})`);

  expect(projectAccountRefusalDetail(
    { kind: "exhausted", resetsAt: null, allowedAccountIds: [RESERVED] },
    "claude",
    ATLAS,
  )).toBe(`no allowed claude account has capacity for project ${ATLAS} (allowed claude accounts: ${RESERVED}); resetsAt=unknown`);

  /* One allowed account is full and the other needs a sign-in, which ends the
     wait sooner. The start of the sentence is what a parked stage reads back. */
  expect(projectAccountRefusalDetail(
    { kind: "exhausted", resetsAt: Date.parse("2026-08-30T11:00:00.000Z") / 1_000, allowedAccountIds: [RESERVED, SHARED], signInAgain: [SHARED] },
    "claude",
    ATLAS,
  )).toBe(`no allowed claude account has capacity for project ${ATLAS} (allowed claude accounts: ${RESERVED}, ${SHARED}); resetsAt=2026-08-30T11:00:00.000Z; sign in again: ${SHARED}`);

  expect(projectAccountRefusalDetail(
    { kind: "unavailable", allowedAccountIds: [] },
    "codex",
    BEACON,
  )).toBe(`no allowed codex account is available for project ${BEACON} (project ${BEACON} allows no codex account)`);
});

test("a refusal names the project, with the short key after the name, and a stored one reads the same", () => {
  const [named, nameless] = [`repo-${"1".repeat(32)}`, `dir-${"2".repeat(32)}`] as const;
  recordProjectRemote({ project: named, canonicalRemote: "github.com/example/lantern-shop" });
  const refusals = [
    { kind: "not_allowed", accountId: SHARED, allowedAccountIds: [RESERVED] },
    { kind: "exhausted", resetsAt: null, allowedAccountIds: [RESERVED] },
    { kind: "unavailable", allowedAccountIds: [] },
    { kind: "exhausted", resetsAt: null, allowedAccountIds: [RESERVED], signInAgain: [RESERVED] },
    { kind: "unavailable", allowedAccountIds: [RESERVED], signInAgain: [RESERVED] },
  ] as const;
  for (const refusal of refusals) {
    const text = (project: string) => projectAccountRefusalDetail({ ...refusal, allowedAccountIds: [...refusal.allowedAccountIds], ...("signInAgain" in refusal ? { signInAgain: [...refusal.signInAgain] } : {}) }, "codex", project);
    for (const [project, shown] of [[named, "lantern-shop (repo-11111111)"], [nameless, "Unnamed project (dir-22222222)"]] as const) {
      expect(text(project)).toBe(text(ATLAS).replaceAll(ATLAS, shown));
      expect(readableAccountRefusal(text(ATLAS).replaceAll(ATLAS, project))).toBe(text(project));
      expect(readableAccountRefusal(text(project))).toBe(text(project));
    }
  }
  expect(projectAccountRefusalDetail({ kind: "exhausted", resetsAt: null, allowedAccountIds: [] }, "codex", "legatus:fixture-install")).not.toContain("legatus:");
  const other = `worktree of project ${named} is missing`;
  expect(readableAccountRefusal(other)).toBe(other);
});

test("a capacity refusal is recognised for its own project before and after a rename, and for no other", () => {
  const opaque = `repo-${"3".repeat(32)}`, other = `repo-${"4".repeat(32)}`, readable = "tide-tables";
  const rename = (displayName: string) => { for (const project of [opaque, readable]) persistProjectAliases([{ source: project, target: project, displayName }]); };
  rename("Pier");
  for (const kind of ["exhausted", "unavailable"] as const) for (const project of [opaque, readable, "legatus:fixture-install"]) for (const allowedAccountIds of [[RESERVED], []]) {
    const text = projectAccountRefusalDetail(kind === "exhausted" ? { kind, resetsAt: null, allowedAccountIds } : { kind, allowedAccountIds }, "codex", project);
    const lead = `no allowed codex account ${kind === "exhausted" ? "has capacity" : "is available"} for project `;
    rename("Quay");
    expect(capacityRefusalOf(text, kind, "codex", project)).toBe(true);
    expect(capacityRefusalOf(`${lead}${project} (allowed codex accounts: ${RESERVED})`, kind, "codex", project)).toBe(true);
    expect(capacityRefusalOf(text, kind, "codex", other)).toBe(false);
    expect(capacityRefusalOf(text, kind, "claude", project)).toBe(false);
    expect(capacityRefusalOf(text, kind === "exhausted" ? "unavailable" : "exhausted", "codex", project)).toBe(false);
    rename("Pier");
  }
});

test("fallback binding persists, clears and defaults legacy rows to false", () => {
  damage(JSON.stringify({ schemaVersion: 1, bindings: [{ engine: "claude", accountId: RESERVED, project: ATLAS, createdAt: "2026-10-25T00:00:00Z" }] }));
  expect(accountProjectBindings()[0].fallback).toBe(false);
  expect(bindAccountToProject("claude", RESERVED, ATLAS, undefined, true)).toMatchObject({ ok: true, changed: true, bindings: [{ fallback: true }] });
  resetAccountCollectionsForTests();
  expect(accountProjectBindings()[0].fallback).toBe(true);
  expect(bindAccountToProject("claude", RESERVED, ATLAS, undefined, false)).toMatchObject({ ok: true, changed: true, bindings: [{ fallback: false }] });
  expect(bindAccountToProject("claude", SHARED, ATLAS, undefined, true).ok).toBe(true);
  expect(accountProjectBindings().find(binding => binding.accountId === SHARED)?.fallback).toBe(true);
});

/** One choice for ATLAS over the list the caller saw, with no workspace and no other account around. */
const choose = (accountIds: unknown, seen: unknown, now?: () => string) =>
  chooseProjectAccounts("claude", accountIds, { accountIds: seen, workspace: null, accounts: [RESERVED, SHARED] }, ATLAS, [RESERVED, SHARED], now);

test("choosing a project's accounts replaces its whole list at once and leaves other projects and engines alone", () => {
  bindAccountToProject("claude", RESERVED, ATLAS, () => "2026-12-01T09:00:00.000Z", true);
  bindAccountToProject("claude", RESERVED, BEACON);
  bindAccountToProject("codex", RESERVED, ATLAS);
  const chosen = choose([SHARED, RESERVED], [RESERVED], () => "2026-12-02T09:00:00.000Z");
  expect(chosen).toMatchObject({ ok: true, changed: true });
  const own = accountProjectBindings().filter((binding) => binding.project === ATLAS && binding.engine === "claude");
  /* The kept account keeps its whole row; the new one starts today. */
  expect(own).toEqual([
    { engine: "claude", accountId: RESERVED, project: ATLAS, createdAt: "2026-12-01T09:00:00.000Z", fallback: true },
    { engine: "claude", accountId: SHARED, project: ATLAS, createdAt: "2026-12-02T09:00:00.000Z", fallback: false },
  ]);
  expect(choose([SHARED], [SHARED, RESERVED])).toMatchObject({ ok: true, changed: true });
  expect(ownAccountIdsForProject(ATLAS, "claude")).toEqual([SHARED]);
  expect(ownAccountIdsForProject(BEACON, "claude")).toEqual([RESERVED]);
  expect(ownAccountIdsForProject(ATLAS, "codex")).toEqual([RESERVED]);
});

test("choosing any account drops the list, and choosing nothing is refused rather than read as any", () => {
  bindAccountToProject("claude", RESERVED, ATLAS);
  for (const nothing of [[], [""], undefined, "all", [7]]) {
    expect(choose(nothing, [RESERVED])).toMatchObject({ ok: false, code: "INVALID_ACCOUNT" });
  }
  expect(allowedAccountIdsForProject(ATLAS, "claude")).toEqual([RESERVED]);
  expect(choose(null, [RESERVED])).toMatchObject({ ok: true, changed: true });
  expect(allowedAccountIdsForProject(ATLAS, "claude")).toBeNull();
  expect(choose(null, null)).toMatchObject({ ok: true, changed: false });
});

test("a choice made over a list that has since moved writes nothing", () => {
  bindAccountToProject("claude", RESERVED, ATLAS);
  expect(choose([SHARED], null)).toMatchObject({ ok: false, code: "CHANGED" });
  expect(choose(null, [SHARED])).toMatchObject({ ok: false, code: "CHANGED" });
  expect(ownAccountIdsForProject(ATLAS, "claude")).toEqual([RESERVED]);
});

test("a damaged record refuses a choice and stays as it was", () => {
  damage("{ not json");
  expect(choose([SHARED], null)).toMatchObject({ ok: false, code: "RECORD_UNREADABLE" });
  expect(() => accountProjectBindings()).toThrow(AccountProjectBindingsUnreadableError);
});

test("leaving any account is refused while an account exists that the caller did not see", () => {
  const seen = { accountIds: null, workspace: null, accounts: [RESERVED, SHARED] };
  const existing = [RESERVED, SHARED, "account-newer"];
  expect(chooseProjectAccounts("claude", [SHARED], seen, ATLAS, existing)).toMatchObject({ ok: false, code: "CHANGED" });
  expect(accountProjectBindings()).toEqual([]);
  expect(chooseProjectAccounts("claude", [SHARED, "account-newer"], { ...seen, accounts: existing }, ATLAS, existing)).toMatchObject({ ok: true, changed: true });
  /* A list already leaves new accounts out, so one more changes nothing about it. */
  expect(chooseProjectAccounts("claude", [SHARED], { ...seen, accountIds: ["account-newer", SHARED] }, ATLAS, existing)).toMatchObject({ ok: true });
  expect(chooseProjectAccounts("claude", [SHARED], { ...seen, accountIds: [SHARED], accounts: undefined }, ATLAS, existing)).toMatchObject({ ok: false, code: "INVALID_ACCOUNT" });
  expect(ownAccountIdsForProject(ATLAS, "claude")).toEqual([SHARED]);
});
