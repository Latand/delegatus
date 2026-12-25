# Bounded project memory reads

Every `GET /api/role-memory?project=<key>` names one bounded page with `panel`. A search is the one read that comes as a `POST`, see "Rules by date and search". A request without it answers HTTP 400: the answer that carried a whole project (every active and removed rule with every earlier text) is gone. All variants pass through the Viewer request perimeter and send `Cache-Control: no-store`. The curator and the MCP tools read through their own store functions and never used this route.

| `panel` | `target` | Response |
| --- | --- | --- |
| `overview` | Omit | Canonical project, one header per level (`scope`, `kind`, `roleId`, `revision`, `bound`, `activeCount`, `leftCount`, `week`, `used`) and the first page of curator receipts. `scopeNext` continues role scopes. |
| `active` | Scope key | `items`, `next`, membership `count` and scope `revision`, newest first. The first page also has `chars`, the size of the whole level. |
| `left` | Scope key | Archived and merged rules by descending change time and row key. |
| `versions` | Rule ID | Retained earlier wording that differs from the text in force, newest saved position first. |
| `rule` | 1 to 24 rule IDs, comma-separated | Each rule found, active or removed, as `{ scope, rule }`. Unknown and foreign ids are left out. |
| `passes` | Omit | Saved curator receipts by descending claim time and row key. Start with `curation.next` to continue the overview. |
| `rules` | Scope key, or omit for all levels | Rules by date as `{ scope, rule }`, with search. See "Rules by date and search". |
| `changes` | Omit | What happened to the rules, newest first. See "The feed of changes". |
| `run` | Curator pass id | Every rule that one curator run touched, or with `only` those of one kind of change: `items`, `next`, and on the first page `count`. |
| `schedule` | Omit | `nextAt`, the time of the next curator pass. This one follows the curator's cooperative status reader, which yields between slices. It passes over the rows once: a level is read from one snapshot, and rules written meanwhile do not restart it. |

Pass a returned cursor as `cursor` with the same project, panel query and target. It can be reused on a canonical alias of that project. A null continuation ends the page sequence. A page can be empty with a continuation when a legacy membership slot lacks a readable row. The first overview also includes the project and machine scopes and, if enabled, public swarm rules, whose pages come from the release. Active counts represent stored membership slots. Earlier text and archive pages retain the existing distinction between versions and rules that left their scopes.

Panel rule records contain display fields and counts of versions, merges and import occurrences. An active rule also carries `tasks`, the number of distinct tasks behind it over its merges and splits, and `awaitingCuration`. Both follow indexed lineage rows and `role_memory_panel_requests`, a projection of which lesson request left which rule. One read visits at most 1,536 lineage rows; past that the count is omitted, and the window then draws the rule without its repeat mark. A removed rule carries `counterpart`, the active rule it yielded to. Curator receipts contain saved counters, the number of skipped rules, a failure excerpt, and `told` for a run that the feed tells.

Every rule the reads return, except those of the release's own pack, also has these fields when they say something:

- `applied` and `misled`, each `{ count, at }`: how often a stage said that it used the rule or that the rule misled it, and when last. They count the same reports as `ruleUsageCounts`.
- `mark`, `{ reasons, at, misled }`: the rule is worth a check, because it may hold private data (`private`) or because agents reported that it misled them (`misled`, with their number since the last decision). Only the curator settles a mark ([curation](role-memory-curation.md), "Rules worth a check").
- `check`, `{ at, decision, why }`: the curator's last decision on a mark, `keep`, `reword` or `remove`, with its reason in one line.
- `worded`, `{ at, by, roleId }`: when the present wording replaced another, and who wrote it where that is known. A move, a new order or an undo that brings no words back leaves it as it was. The row, the counts, the filter and the rule's life all use this date.
- `removed`, `{ at, by }`, for a rule that left: `operator`, `curator`, or `server` when its level ran out of room.

The first `overview` page also has `numbers`: `since` (seven days before the read), `added`, `reworded` and `removed` in that time, `removedInAll` and `marked`. Each level's header has its own `added`, `reworded` and `marked` as `week`, and `used`, a counter that goes up with every report on a rule of the level: a report changes a rule's numbers and not the level's revision. `added` follows the day a rule was created and `reworded` the day of its last wording, without the rules added that week. A number counts at most 10,000 rules; the totals are kept, not counted. Its `curation` has `running` and `nextAt`, one interval after the last run. That is the latest time: a level over its size limit, an import or a sweep can bring the run forward. `schedule` answers for those too, more slowly.

## Rules by date and search

`panel=rules` takes `list` (`active`, the default, or `removed`), `order` (`oldest`, `newest`, both by creation, or `left` for removed rules, latest removal first), `only` (`new`, `reworded` or `marked`, for rules in use) and `q`. A read with `q` is a `POST` with the same fields as a JSON body of strings, at most 8 KB: a URL is written into server logs, and what a person looks for stays out of them. A `GET` with `q` answers 400. The `POST` reads what a `GET` reads and needs no more rights than one. Without `order`, rules in use come oldest first and removed ones by removal. The search takes up to 200 characters. It ignores case and finds the rules that contain every word in their text, their reason or their id.

A page holds at most 32 rules. One read takes no more than 1,536 narrow rows from the store, those it reads ahead in each range included, and reads texts only for a search. A search also returns `matches`, the number of rules found from the cursor on, and `complete`, which says that the read reached the last rule, so the number is whole. A narrowed list or a search over more rules than one read looks at returns a cursor, sometimes with an empty page, so read on until `next` is null. The release's own rules are not in this list.

## The feed of changes

`panel=changes` returns `{ items, next }`, at most 30 entries. `only` narrows it to `added`, `reworded` or `removed`; the last keeps restored rules and curator runs. An entry is one of three kinds:

- `{ kind: "change", at, change }`. A change has `did` (`added`, `reworded`, `removed`, `restored`, and inside a run also `joined`, `moved`, `split`, `kept`), `by`, `scope`, `id`, the words the rule had once the change was over (`rule`, `why`) and `state`, the rule's state now. A later rewording changes neither the words nor the reason of an earlier line. Where they apply it has `roleId` and `stageId`, `before` (the earlier words), `returned` (an earlier wording came back), `reason`, `note`, `into` (`{ id, rule }`), `from` and `to`, and `parts`. A call that reworded a rule and moved it has a `note` for each of the two.
- `{ kind: "run", at, run }`. A curator run stands once, at its latest call. It has the fields of a receipt from `passes`, `own`, and `groups`: for each `did`, a `count` and the first two changes. `kept` are marked rules whose mark the run settled without a change, and `reordered` says that it changed the order of a level; both can be undone, so a run that did only that is an entry too. `revertedAt` says that the run was undone. A run that ended well and changed nothing is only in `passes`. When another project's curator changed a shared level, `own` is false, and its counters and failure are left out.
- `{ kind: "broken", at, pass }`. A run of this project that broke off before it changed anything, with its receipt. The feed reads these along with the changes, so a history of a thousand failed runs costs a page like any other.

A lesson that repeated a rule in use is not a change. One read takes no more than 512 change rows, so a narrowed feed can return a short or empty page with a cursor. A rule or level of another project is named nowhere: a change to it is left out, and a move to it has a null `from` or `to`.

## The narrow rows

`src/lib/memory/ruleFactsSchema.ts` keeps eleven tables beside the canonical rows, written by triggers in the writer's own transaction and backfilled once at the fenced upgrade. No read of the window parses a scope's history.

A **family** is what one project key owns at one kind of level: all its roles together, or one level of its own. A project reads two families for each of its keys and the two that every project shares. The numbers, the lists over the whole project and the feed follow those few index ranges, so their cost does not grow with the other projects in the store or with the roles of this one.

| Table | One row for | Used by |
| --- | --- | --- |
| `role_memory_rule_facts` | A rule: level, family, whether it is in use, created, last worded and by what that wording is named, left, the last check, and the mark it carries now | Numbers, order, marks |
| `role_memory_rule_counts` | A level and state, and the same for its family: how many rules | `leftCount`, the totals |
| `role_memory_rule_usage` | A rule named in a stage's report | When a rule was last applied or misled, the reports of a mark |
| `role_memory_rule_uses` | A reported rule: how often it was applied and misled, and how many reports the last check did not cover | `applied`, `misled`, marks |
| `role_memory_rule_signals` | A level: how many reports its rules had | `used` |
| `role_memory_rule_levels` | A level: when a curator last read it | `awaitingCuration` |
| `role_memory_rule_entries` | A history entry that changed a rule | Fills the next four |
| `role_memory_rule_changes` | A rule in such an entry: what happened to it, with the curator's reason | The feed, a run's rules |
| `role_memory_rule_runs` | A curator run in a family: its latest call | The feed |
| `role_memory_rule_run_rules` | A rule in a run, once for each kind of change: its family now, and the families whose levels told of it | A run's rules, in order |
| `role_memory_rule_run_counts` | A run, a kind of change and those same families: how many rules | A run's counts |

A report adds one to a number and a run's counts move with each change, so neither the window nor a writer goes over all reports of a shared rule or all changes of a run. The open reports are counted anew only when the check that covers the older ones is another one.

The cursor for active membership or versions becomes invalid when the underlying membership revision changes. On HTTP 400 for a previously issued cursor, refresh the page sequence. Archive and curator pages use keyset ordering. Refresh from the first page to see newly written entries above a cursor.

`POST` (`delete`, `restore`, `revert`) answers `{ rule: { id, state, changedAt } }`, and `revert-pass` answers `{ undo }`. A press never waits for a project reading. The route reads at most 8 KiB of a body, whether the length is declared or not, and answers a longer one with an empty HTTP 400.

`versions` gives the earlier texts of a rule. `worded` says when a text came and who wrote it; the rule's first wording has none. The date is the end of the text before it, so a move or an undone order between two wordings changes neither date nor author. `imported` marks a text that an import brought from another install: it was never in force here and stands after the rule's own ones.

SQLite maintains the projections from the canonical rows in the writer's transaction. The fenced schema upgrade backfills them once. The reader opens an independent read-only snapshot for each page. Pending identical reads share one serialized response, then release the entry before another request can reuse a completed snapshot. An oversized record or temporarily unavailable database returns HTTP 503 with `reason`, the error's code or text.

A busy event loop delays a read without failing it. A read waits for its turns for up to 45 seconds, below the window's own 60. The `schedule` read may also spend at most five seconds in its own slices of about 8 ms each; turns held by other work do not count toward those five. Requests for the same project, under any alias, wait on one pending `schedule` read. A closed window ends its own wait, and the read stops when no window waits on it. At most 32 such reads run at once, one per project.

## The rules window

`src/components/roleMemory/projectRules.ts` holds one reading per project for the board's menu row, the phone's project rules row and the window.

- One read is in flight per project. The row and the window it opens share it.
- The row reads the overview, and so does the window's first screen: the total, the roles, the levels with their counts, the week's numbers and the next run all come from it.
- A level's rules (`rules` for one scope) are read when the level comes into view: one page, and every page once the level is opened whole. For most levels that page is the whole level. A longer level is drawn once what stands out in it (`only=marked` and `only=reworded` for that level, where its header counts any) is known too, so no row moves later. Narrowed to a state, only the levels whose header counts such rules are drawn, and each is read a page at a time as it is scrolled. The size of a level (`active`, first page) is asked for only when its count could fill 80 % of the limit.
- A page over the list asks for its own reads when it opens and for nothing while it is covered: `changes` in the feed, `run` for one kind of change a page at a time, `rule` for a linked rule or a topic, `versions` for an opened rule that was reworded, `rules` over the removed ones in a search and on the page of all removed rules.
- A list is read again when its level's `revision`, count or `used` moved, and a list of the week also when its number moved, since a rule falls out of the week without a write. The new pages replace the drawn ones together, so a refresh never shows half a level. A refused cursor restarts the list and says nothing.
- A removal, a restored rule and a returned wording are drawn at once in every list and number that holds them. A refused press takes itself back.
- The last reading of eight projects stays in memory. Reopening the window draws it at once and refreshes behind it.
- A read that failed names what it was (the rules, this level, removed rules, earlier texts, the linked rule, the topic, the feed, a run) beside Retry, and what was already drawn stays. The poll every 15 seconds asks again too.

## Measured on a retained history

One installation's role memory (32,482 rule, scope and request rows, 69,282 history rows, 830 MB), copied read-only into a private database. The project measured holds 595 active and 4,225 removed rules over 30 levels, the longest history there. One idle process per run, three runs, each cold in its process with the file already in the OS cache.

| Read | Time | Longest synchronous slice | Answer | JSON decoded |
| --- | --- | --- | --- | --- |
| Whole project (removed), cold | 1,641 to 1,873 ms | 378 to 497 ms | 10.1 MB | 38.7 MB |
| Whole project (removed), warm | 1,496 to 1,899 ms | in the same range | 10.1 MB | 38.7 MB |
| `overview`, cold | 32 to 41 ms | 16 to 36 ms | 18 KB | 10 KB |
| `overview`, warm | p50 3.9 to 6.0 ms, max 7.5 ms | 3.0 to 4.5 ms | 18 KB | 10 KB |
| `active`, first page of 30 levels | p50 2.1 to 2.7 ms, max 24.3 ms | at most 22.8 ms | at most 37 KB | at most 76 KB |
| Every page of one level | p50 2.0 ms, max 48.5 ms | one page at a time | | |
| `left`, first page of 20 levels | p50 2.4 to 2.9 ms, max 9.1 ms | at most 8.1 ms | at most 41 KB | at most 67 KB |
| `schedule` after the overview | cold 711 to 1,787 ms, warm 15 to 18 ms | cold 30.5 ms, warm 8.9 ms | under 1 KB | |

The whole answer was larger than the reader's memo, so a warm read cost as much as a cold one. The bounded pages gave the same active rules, order, texts, sizes, task counts, curation marks and version counts for all 595 active rules, and the same texts, version counts and counterparts for the 1,738 removed rules compared. The saved counters of a curator pass differ from the counters summed over history in 27 of 1,113 passes; the window shows the saved ones, which are the higher.

## Measured with the numbers, the list and the feed

A synthetic store on the test machine: 30 levels with 1,000 rules each, 20 of them of the measured project, 600 rules in use in all, 15,000 history entries that hold their undo payloads in the level rows, 5,000 stage reports. Each figure is the median of 25 warm reads in one process, with other test work beside it. The two columns are one run of each revision.

| Read | Before | With this change |
| --- | --- | --- |
| `overview` | 4.6 ms | 4.6 ms, with `numbers` and `nextAt` |
| `active`, one level | 3.1 ms | 1.5 ms |
| `left`, one level | 0.8 ms | 1.2 ms |
| `rules`, first page over all levels | | 4.2 ms |
| `rules`, removed ones | | 1.7 ms |
| `rules`, a search over 1,536 removed rules | | 17.4 ms |
| `changes` | | 2.9 ms |
| `changes`, a narrowed read of 512 entries | | 4.9 ms |
| `run` | | 1.3 ms |
| One lesson written | 701 ms | 572 ms |

The write is slow in both because this store keeps whole histories in the level rows; the difference is within the run's spread. The one-time backfill took 1.1 s.

The overview has since changed: its numbers follow the families of the project, and each level carries its own week. Measured again beside the parent, on 90 levels with 1,000 rules each, 20 of the measured project and 2,700 rules in use in all, a fresh process per run, three runs of each in turn, 40 warm reads per run:

| Read | Before | With this change |
| --- | --- | --- |
| `overview`, first in its process | 22.9 to 23.9 ms | 32.8 to 32.9 ms, and 110.3 ms once, right after the backfill |
| `overview`, warm p50 | 1.40 to 1.50 ms | 0.70 to 0.77 ms |
| `active`, one level, warm p50 | 1.17 to 1.19 ms | 0.89 to 0.91 ms |
| `rules` over all levels, warm p50 | | 1.15 ms |
| `rules`, removed ones, warm p50 | | 0.72 ms |
| `rules`, marked ones, warm p50 | | 1.07 ms |
| `changes`, warm p50 | | 0.72 ms |

The one-time backfill of these 90,000 rules took 4.5 s.

## Paired synthetic measurement

Run this on an authorized isolated runner with the Bun version pinned by the candidate's Dockerfile. The baseline is the implementation commit's parent. The baseline has to predate the removal of the whole-project GET. Compare that GET with the candidate's panel overview. The two timed shapes perform different work. Record their times separately and complete the content comparison below.

1. Verify and record both full commit and tree IDs. Export each exact tree under a new private scratch directory. Use the same pinned Bun and dependencies from the same lockfile. Run each child with its own scratch state, home, XDG directories and temp directory. Unset `DELEGATUS_STATE_DIR`, `LLV_STATE_OWNER`, `LLV_ROLE_MEMORY` and `LLV_TOKEN`. Set `NODE_ENV=test` and set `LLV_STATE_DIR` to the child's state directory. Use the normal gate admission on that runner.
2. Save the script below as `scripts/role-panel-pair.ts` in both scratch exports. Run `bun scripts/role-panel-pair.ts seed` once in the parent's empty state directory. Wait for it to exit, confirm the WAL is absent or empty and record the SHA-256 and byte length of `state.sqlite`. Keep that immutable file as the input for both arms. For each invocation, copy this synthetic file into fresh scratch state and verify its hash. Run `bun scripts/role-panel-pair.ts prepare` there before the timed process so schema migration and index creation are setup. Measure their duration separately.
3. Run `bun scripts/role-panel-pair.ts measure full 1` in the parent and `bun scripts/role-panel-pair.ts measure panel 1` in the candidate. Repeat with concurrency `10`. Use a fresh process for each sample and alternate parent/candidate and candidate/parent order. Collect at least seven pairs at each concurrency, with one pair running at a time.  Record the pinned runtime, CPU and memory limits, filesystem, fixture hash and byte count, revision, order and sample counts. The first request group is process-cold. The second is warm in the same process. Keep OS caches under the same policy for both arms.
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
  type Reply = { scopes: { scope: string; active?: Rule[]; left?: Rule[] }[]; scopeNext?: string };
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
      for (const rule of scope.active ?? []) inventory.push(JSON.stringify([scope.scope, "active", rule.id, rule.rule, rule.why]));
      for (let next = scope.active ? null : ""; next !== null;) {
        const page = await collectPage("active", scope.scope, next);
        for (const rule of page.items) inventory.push(JSON.stringify([scope.scope, "active", rule.id, rule.rule, rule.why]));
        next = page.next;
      }
      for (const rule of scope.left ?? []) inventory.push(JSON.stringify([scope.scope, "left", rule.id, rule.rule, rule.why]));
      for (let next = scope.left ? null : ""; next !== null;) {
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
