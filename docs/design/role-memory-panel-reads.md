# Bounded project memory reads

The existing project GET, mutation responses and saved-profile route keep their full contracts. The rules panel can opt into a bounded contract through `GET /api/role-memory?project=<key>&panel=overview`. All variants pass through the existing Viewer request perimeter and send `Cache-Control: no-store`.

| `panel` | `target` | Response |
| --- | --- | --- |
| `overview` | Omit | Canonical project, scope headers, active previews and the first page of curator receipts. `scopeNext` continues role scopes. |
| `active` | Scope key | `items`, `next`, membership `count` and scope `revision`. Start with a scope's `activeNext` to continue its preview. |
| `left` | Scope key | Archived and merged rules by descending change time and row key. |
| `versions` | Rule ID | Retained earlier wording, newest saved position first. |
| `rule` | Rule ID | One active rule with its scope, or an empty page. |
| `passes` | Omit | Saved curator receipts by descending claim time and row key. Start with `curation.next` to continue the overview. |

Pass a returned cursor as `cursor` with the same project, panel query and target. It can be reused on a canonical alias of that project. A null continuation ends the page sequence. A page can be empty with a continuation when a legacy membership slot lacks a readable row. Active previews and continuations use the same newest-first ordering within each stored scope. The first overview also includes the project and machine scopes and, if enabled, public swarm rules. Active counts represent stored membership slots. Earlier text and archive pages retain the existing distinction between versions and rules that left their scopes.

Panel rule records contain display fields and counts of versions, merges and import occurrences. Curator receipts contain saved counters, the number of skipped rules and a failure excerpt. The full read supplies task lineage, history-derived curation status and earlier wording in its original response shape. The cursor for active membership or versions becomes invalid when the underlying membership revision changes. On HTTP 400 for a previously issued cursor, refresh the page sequence. Archive and curator pages use keyset ordering. Refresh from the first page to see newly written entries above a cursor.

SQLite maintains the projection from the canonical rows in the writer's transaction. The fenced schema upgrade backfills old membership once. The reader opens an independent read-only snapshot for each page. Pending identical reads share one serialized response, then release the entry before another request can reuse a completed snapshot. An oversized record or temporarily unavailable database returns HTTP 503.

## Paired synthetic measurement

Run this on an authorized isolated runner with the Bun version pinned by the candidate's Dockerfile. The baseline is the implementation commit's parent. Compare its existing GET with the candidate's panel overview, and run the candidate's existing GET as a control. The two timed shapes perform different work. Record their times separately and complete the content comparison below.

1. Verify and record both full commit and tree IDs. Export each exact tree under a new private scratch directory. Use the same pinned Bun and dependencies from the same lockfile. Run each child with its own scratch state, home, XDG directories and temp directory. Unset `DELEGATUS_STATE_DIR`, `LLV_STATE_OWNER`, `LLV_ROLE_MEMORY` and `LLV_TOKEN`. Set `NODE_ENV=test` and set `LLV_STATE_DIR` to the child's state directory. Use the normal gate admission on that runner.
2. Save the script below as `scripts/role-panel-pair.ts` in both scratch exports. Run `bun scripts/role-panel-pair.ts seed` once in the parent's empty state directory. Wait for it to exit, confirm the WAL is absent or empty and record the SHA-256 and byte length of `state.sqlite`. Keep that immutable file as the input for both arms. For each invocation, copy this synthetic file into fresh scratch state and verify its hash. Run `bun scripts/role-panel-pair.ts prepare` there before the timed process so schema migration and index creation are setup. Measure their duration separately.
3. Run `bun scripts/role-panel-pair.ts measure full 1` in the parent and `bun scripts/role-panel-pair.ts measure panel 1` in the candidate. Repeat with concurrency `10`. Use a fresh process for each sample and alternate parent/candidate and candidate/parent order. Collect at least seven pairs at each concurrency, with one pair running at a time. Sample the candidate `full` control at both widths with the same input. Record the pinned runtime, CPU and memory limits, filesystem, fixture hash and byte count, revision, order and sample counts. The first request group is process-cold. The second is warm in the same process. Keep OS caches under the same policy for both arms.
4. Compare per-request and group medians and ranges, response bytes, statuses and attributed SQLite JSON calls and bytes. Require HTTP 200 for every request and identical rule-inventory digests within and between arms. Read coalescing evidence from the cold single-request and ten-request counts on the candidate. The script walks every continuation for the inventory check after timing. Record that walk separately from initial open time.

```ts
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync } from "node:fs";
import { isAbsolute } from "node:path";
import { NextRequest } from "next/server";
import { roleMemoryCollection } from "../src/lib/memory/roleStore";
import { closeStateWriterConnections } from "../src/lib/state/sqliteStateStore";
import { readAttribution } from "../src/lib/readAttribution";
import type { RoleMemoryRule } from "../src/lib/memory/roleTypes";
import { GET } from "../src/app/api/role-memory/route";

const state = process.env.LLV_STATE_DIR;
const temporary = process.env.TMPDIR;
if (process.env.NODE_ENV !== "test" || process.env.DELEGATUS_STATE_DIR ||
    !state || !temporary || !isAbsolute(state) || !state.startsWith(temporary + "/")) {
  throw new Error("Use a synthetic state directory below this run's private TMPDIR");
}
const [mode, shape, widthArg] = process.argv.slice(2);
const project = "panel-fixture";
const at = "2026-10-07T12:00:00.000Z";

if (mode === "seed") {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  if (readdirSync(state).length) throw new Error("Seed requires an empty synthetic state directory");
  const store = roleMemoryCollection(true)!;
  for (let index = 0; index < 64; index++) {
    const owner = index < 32 ? project : "foreign-fixture";
    const scope = `role:${owner}:fixture-${index}`;
    const rules = Array.from({ length: 80 }, (_, slot): RoleMemoryRule => ({
      kind: "rule", scope, id: "r_" + (index * 80 + slot + 1).toString(16).padStart(16, "0"),
      rule: `Check fixture rule ${slot} before starting work for fixture role ${index}.`,
      why: "The paired run verifies that every rule remains identifiable.",
      source: { origin: "conversation", project: owner, roleId: `fixture-${index}`, fixRound: false, conversationId: "conversation_fixture" },
      state: slot < 32 ? "active" : "archived", ...(slot < 32 ? {} : { reason: "deleted" }),
      hints: [], createdAt: at, changedAt: at,
    }));
    const history = Array.from({ length: 160 }, (_, order) => ({
      revision: order + 1, at, by: "operator" as const, added: [], archived: [], merged: [],
      prior: [{ id: rules[0]!.id, version: null, fields: { ...rules[0]!, note: "Fictional history payload. ".repeat(128) } }],
    }));
    store.boundedPatch(81, tx => {
      for (const rule of rules) tx.put(rule);
      tx.put({ kind: "scope", scope, revision: history.length, history, active: rules.slice(0, 32).map(rule => rule.id) });
    });
  }
  closeStateWriterConnections();
} else if (mode === "prepare") {
  roleMemoryCollection(true);
  closeStateWriterConnections();
} else if (mode === "measure") {
  if (!["full", "panel"].includes(shape ?? "") || !["1", "10"].includes(widthArg ?? "")) throw new Error("Supply full or panel, and 1 or 10");
  const width = Number(widthArg);
  const query = (panel?: string, target = "", cursor = "") => {
    const params = new URLSearchParams({ project });
    if (panel) params.set("panel", panel);
    if (target) params.set("target", target);
    if (cursor) params.set("cursor", cursor);
    return GET(new NextRequest("http://localhost/api/role-memory?" + params));
  };
  const timings = [];
  let body = "";
  for (const phase of ["cold", "warm"]) {
    readAttribution.clear();
    const begin = performance.now();
    const responses = await Promise.all(Array.from({ length: width }, async () => {
      const started = performance.now();
      const response = await query(shape === "panel" ? "overview" : undefined);
      const raw = await response.text();
      if (response.status !== 200) throw new Error(`GET failed with ${response.status}`);
      return { ms: performance.now() - started, bytes: Buffer.byteLength(raw), body: raw };
    }));
    const wallMs = performance.now() - begin;
    body = responses[0]!.body;
    const sqlite = readAttribution.snapshot(wallMs);
    timings.push({ phase, wallMs, requests: responses.map(({ ms, bytes }) => ({ ms, bytes })),
      sqlite: sqlite.top.filter(row => row.reader.endsWith(".json")).map(({ reader, calls, decodedJsonBytes }) => ({ reader, calls, decodedJsonBytes })),
      decodedJsonBytes: sqlite.decodedJsonBytes });
  }
  type Rule = Pick<RoleMemoryRule, "id" | "rule" | "why">;
  type Reply = { scopes: { scope: string; active: Rule[]; activeNext?: string; hasLeft?: boolean; left?: Rule[] }[]; scopeNext?: string };
  const inventory: string[] = [];
  const collectPage = async (kind: string, target: string, cursor = "") => {
    const response = await query(kind, target, cursor);
    if (response.status !== 200) throw new Error(`${kind} failed with ${response.status}`);
    return await response.json();
  };
  const walkStart = performance.now();
  let view: Reply = JSON.parse(body);
  for (;;) {
    for (const scope of view.scopes) {
      for (const rule of scope.active) inventory.push(JSON.stringify([scope.scope, "active", rule.id, rule.rule, rule.why]));
      for (let next = scope.activeNext; next;) {
        const page = await collectPage("active", scope.scope, next);
        for (const rule of page.items) inventory.push(JSON.stringify([scope.scope, "active", rule.id, rule.rule, rule.why]));
        next = page.next;
      }
      for (const rule of scope.left ?? []) inventory.push(JSON.stringify([scope.scope, "left", rule.id, rule.rule, rule.why]));
      for (let next = scope.hasLeft ? "" : null; next !== null;) {
        const page = await collectPage("left", scope.scope, next);
        for (const rule of page.items) inventory.push(JSON.stringify([scope.scope, "left", rule.id, rule.rule, rule.why]));
        next = page.next;
      }
    }
    if (!view.scopeNext) break;
    view = await collectPage("overview", "", view.scopeNext);
  }
  if (inventory.length !== 32 * 80 || new Set(inventory).size !== inventory.length) throw new Error("Incomplete rule inventory");
  console.log(JSON.stringify({ bun: Bun.version, shape, width, timings, inventorySize: inventory.length,
    walkMs: performance.now() - walkStart, inventorySha256: createHash("sha256").update(inventory.sort().join("\n")).digest("hex") }));
} else {
  throw new Error("Supply seed, prepare, or measure");
}
```

The authorized deployment owner also needs matched before/after server times on the retained input and authenticated completion of Profile and All rules on the affected installation under the same project and load. Record the serving revision, request paths, response sizes, sample counts and limits. Keep the retained snapshot and raw readings private. The synthetic result applies to the synthetic fixture.
