# Operator decisions in one table

Status: design (S1 of board task f9bc65af), written 2026-12-11 against
`main` at 770d06c4. Read-only: no code, tests or state were changed.

## 1. Originating requirement

On 2026-12-11 the operator answered a decision form published by Legatus
(reference: the form recorded on board task f9bc65af; the relayed answer reached
the Delegatus seat about 16:10 UTC). Paraphrased, the six points are:

1. One SQLite table, `operator_decisions`, holds every form answer of every
   project: who answered, the question, the choice, the recommendation, the
   comment and the time, with history kept as append-only revisions. Everything
   that exists today moves into it: the decisions kept inside task records, the
   seats' collection of about 200 forms and the Legatus log of 107 records.
2. Decisions the operator gives in chat are written to the same table by
   Legatus and by seats through a tool, with the quote and a link to the
   message (conversation id and message id).
3. The curator analyses the table every night. The summary and rule proposals
   reach the operator as a form in the morning.
4. The curator only proposes rules. The operator accepts them in that form.
5. There is no separate Decisions page in the Viewer. Analysis happens through
   SQL and curator reports.
6. Decisions live only in the table. The Legatus queue file (QUEUE.md) keeps
   only the WORK slot queue.

How this design reads points that admit more than one reading:

- "Decision" is one answered question. A form with five questions gives five
  rows; a prototype round with variants and no questions gives one row. The
  operator's list (question, choice, recommendation) is per question, and per
  question rows make "how often was the recommendation taken" a one-line query.
- Point 4 covers rules drawn from decisions. The curator's other work (merging,
  rewording and archiving learned rules from stage lessons) is unchanged.
- "Who answered" is a role: operator, team member, Legatus or seat. No member
  identity is stored, as the stage brief requires, except on an adoption (§3.6).

## 2. Inventory: where decisions live and are written today

Counts are read-only aggregate SQL counts against this installation's live
`state.sqlite` on 2026-12-11 at 16:35 UTC (no row content was read or copied).
Legatus's own read-only look at the same database earlier that day reported the
same 200 and 107.

| # | Store | Format and location | Writers | Readers | Records |
|---|---|---|---|---|---|
| A | Task-held form decisions | JSON inside each task row: `state_rows` collection `tasks`, key `t:<id>`, path `$.prototypeReviews[].decision` | `decidePrototype` (`src/lib/prototypeReview/decision.ts:411`) through `mutatePrototypeRound` (`src/lib/prototypeReview/store.ts:76`) and `mutateTaskPrototypeRound` (`src/lib/tasks/store.ts:1711`). Callers: review window (`src/lib/prototypeReview/http.ts:240`), decisions column (`http.ts:323`, used by `src/components/decisions/useOperatorDecisions.ts:98`), Telegram replies (`src/lib/externalRelay/prototypeAnswer.ts:23`), `legatus_decide` (`src/lib/mcp/bindings.ts:9435`), the Legatus deadline (`src/lib/prototypeReview/formDeadlineClock.ts:200`), autonomous seats (`src/lib/mcp/bindings.ts:5830`). Retry re-attribution changes `decidedBy` only (`decision.ts:351`). | Review window (`src/lib/prototypeReview/read.ts`), Legatus log page (`src/lib/prototypeReview/legatusDecisions.ts:84`), curator evidence (`src/lib/memory/curation/decisionEvidence.ts:84-129`), waiting routes (`src/lib/tasks/waitingRoute.ts`) | 8,079 task rows; 558 local rounds, 499 decided (449 with questions, 50 variant-only); 1,648 questions on decided rounds. Authors: member 370, no author recorded (older records) 69, Legatus 53, seat 5, operator 2. Three rounds are at revision 2 or later. 111 tasks carry replicas from linked installs, which hold no local decisions. |
| B | Seats' decision collection | JSON rows: collection `seat-decisions`, key = round id | `insertSeatRound` (`src/lib/prototypeReview/seatRounds.ts:314`), `mutateSeatRound` (`seatRounds.ts:292`) through `decidePrototype`, plus two server closures that are not decisions: GitHub App connect (`src/lib/forge/appConnect.ts:102`) and link proposals (`src/lib/links/linkProposalSeat.ts:122`) | Same as A, plus `findSeatRound` users | 200 rounds (the cap, `src/lib/prototypeReview/input.ts:11`, eviction at `seatRounds.ts:318-338`); 162 decided (member 123, Legatus 39) with 247 answered questions. 189 evicted rounds survive only as identities in `seat-decision-history` (`seatRounds.ts:327-333`); their answers are gone. |
| C | Legatus log | Table `legatus_decision_log` (`src/lib/prototypeReview/legatusDecisionSchema.ts:20-24`) | SQL trigger on `state_rows` updates, Legatus's first decision on a round only (`legatusDecisionSchema.ts:25-42`); pruned past 90 days or 2,000 rows (`:12-14`, `:38-41`, `src/lib/prototypeReview/legatusDecisionMarks.ts:55`, clock at `formDeadlineClock.ts:32`) | `readLegatusDecisions` (`legatusDecisions.ts:60`) → `GET /api/legatus/decisions` (`src/app/api/legatus/decisions/route.ts:9`) → `src/components/decisions/AnsweredForYou.tsx:83` | 107 rows: 51 seat rounds, 56 task rounds, 10 project keys |
| D | «It's mine» marks | Table `legatus_decision_marks` (`src/lib/prototypeReview/legatusTimerSchema.ts:13`) | `markLegatusDecisionMine` (`legatusDecisionMarks.ts:65`) via `POST /api/legatus/decisions/[id]/mine` | `legatusDecisionExtras` (`legatusDecisionMarks.ts:27`) | 0 rows |
| E | Curator decision evidence | No store. Selects from A, B and from the registry's delivery records of operator messages to Legatus or a seat (`decisionEvidence.ts:69-80`, `:131-149`); delivery records are bounded to 200 settled ones per recipient (`src/lib/agent/registry.ts:4343`) | The curator writes adopted rules straight into role memory with `adoptDecision` (`src/lib/memory/curation/apply.ts:181-196`), prompted by `DECISION_CHECK` (`src/lib/memory/curation/brief.ts:8`) | `curate_rules` read scope `decisions` (`src/lib/memory/curation/read.ts:25-45`) | 59 rules (current versions, any state) with source origin `decision` |
| F | Chat decisions | No store. They exist only in transcripts and in the bounded delivery records of E | none | curator (E) | not countable |
| G | QUEUE.md | Markdown file in Legatus's private state directory, outside the repository | The Legatus agent, following its own learned role rule; no product code references it (repository search for `QUEUE` finds only gate-queue code) | Legatus | free text, not countable |

Places that look related and are out of scope:

- `src/components/decisions/useOperatorDecisions.ts` is the browser hook that
  lists open forms and posts answers (`:17-20`, `:98`). It stores nothing; its
  answers go through `decidePrototype` (row A/B).
- `src/lib/orchestrator/operatorDecisionForms.ts:4-7` decides whether a
  conversation must ask through forms. It stores nothing.
- Autonomy decisions in seat tick settings (`src/lib/monitor/autonomy.ts:27`,
  `:937`) are the seat's own decisions. Those that settle a form already pass
  through `decidePrototype`.
- `issue-report-consent` (`seatRounds.ts:243`) and the seat agenda episodes are
  derived from rounds and stay as they are.

Findings that shape the design:

- Only the current revision of a form answer survives today: an amendment
  overwrites `round.decision` (`decision.ts:411`). Earlier revisions exist only
  for Legatus's first answer (C).
- Deleting a task (`src/lib/tasks/commands.ts:1027`) and evicting a seat round
  delete their answers.
- Six code paths write answers, and two of them (`legatus_decide`, autonomy)
  run inside MCP server processes, which live as long as their agent session
  and keep the release they started with. A write path added only to the new release's TypeScript would
  miss answers written by an older MCP process after a deploy.

## 3. Design

### 3.1 Overview

Two tables in `state.sqlite`: `operator_decisions` (one row per decision,
identity fields only) and `operator_decision_revisions` (append-only answers).
Form answers reach the table through a SQL trigger on `state_rows`, in the same
SQLite transaction as the round write, whichever process and release wrote the
round. This is the mechanism the Legatus log already uses (C). Existing data is
copied once at Viewer startup by the same projection. Chat decisions come in
through one MCP tool that verifies the quote against the operator's delivered
message. The nightly curator pass reads the table and stores rule proposals;
the Viewer publishes them in the morning as a form in Legatus's project and
writes a rule only for a proposal the operator accepted.

### 3.2 Schema

The statements are appended to `stateSchema`
(`src/lib/state/sqliteStateStore.ts:655-864`). Every function used compiles on
SQLite 3.39 (no `jsonb_*`, `concat`, `subsec` or aggregate `ORDER BY`).

```sql
CREATE TABLE IF NOT EXISTS operator_decisions (
  id TEXT PRIMARY KEY,               -- 'd_' + first 16 hex of sha256(decision_key)
  decision_key TEXT NOT NULL UNIQUE, -- identity, table below
  kind TEXT NOT NULL,                -- 'form' | 'chat'
  project TEXT NOT NULL,             -- project key as the source recorded it
  review_id TEXT, task_id TEXT, question_id TEXT,
  question TEXT NOT NULL,            -- question text, round title, or the restated chat question
  options_json TEXT,                 -- JSON array of {label, recommended}
  recommendation TEXT,               -- recommended label, or what the agent recommended in chat
  asked_in TEXT,                     -- conversation that published the form or received the message
  asked_at TEXT NOT NULL,            -- round createdAt, or the message time
  superseded_by TEXT                 -- id of a later decision; set once
);
CREATE TABLE IF NOT EXISTS operator_decision_revisions (
  revision_key TEXT PRIMARY KEY,     -- dedup key, table below
  decision_id TEXT NOT NULL,
  source TEXT NOT NULL,              -- 'form' | 'chat' | 'adoption' | 'migrated-task' | 'migrated-seat' | 'migrated-legatus-log'
  form_revision INTEGER,             -- the round's decision.revision
  answered_by TEXT NOT NULL,         -- 'operator' | 'member' | 'legatus' | 'seat'
  answered_via TEXT NOT NULL,        -- 'viewer' | 'telegram' | 'voice' | 'chat' | 'legatus' | 'deadline' | 'autonomy' | 'unknown'
  outcome TEXT NOT NULL,             -- 'chosen' | 'other' | 'skipped' | 'form-skipped' | 'rejected' | 'reservation'
  choice_json TEXT NOT NULL,         -- JSON array of chosen labels (variant names for a variant round)
  chose_recommended INTEGER,         -- 1 or 0; NULL when nothing was recommended
  comment TEXT,                      -- the question's own note, or the chat comment
  form_comment TEXT,                 -- the form-level comment or corrections
  quote TEXT,                        -- the person's own words: a Telegram reply, or the verified chat excerpt
  message_ref TEXT,                  -- delivery operation id of the chat message
  message_conversation_id TEXT,
  cited_rule_id TEXT,                -- the learned rule a Legatus answer cited
  answered_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS operator_decision_revisions_by_decision
  ON operator_decision_revisions(decision_id, answered_at);
CREATE INDEX IF NOT EXISTS operator_decision_revisions_by_time
  ON operator_decision_revisions(answered_at);
CREATE INDEX IF NOT EXISTS operator_decisions_by_project ON operator_decisions(project, asked_at);
CREATE TRIGGER IF NOT EXISTS operator_decision_revisions_append_only
  BEFORE UPDATE ON operator_decision_revisions
  BEGIN SELECT RAISE(ABORT, 'operator decision revisions are append-only'); END;
CREATE TRIGGER IF NOT EXISTS operator_decision_revisions_kept
  BEFORE DELETE ON operator_decision_revisions WHEN OLD.source NOT GLOB 'migrated-*'
  BEGIN SELECT RAISE(ABORT, 'operator decision revisions are append-only'); END;
CREATE TRIGGER IF NOT EXISTS operator_decisions_identity
  BEFORE UPDATE ON operator_decisions
  WHEN NEW.id IS NOT OLD.id OR NEW.decision_key IS NOT OLD.decision_key OR NEW.kind IS NOT OLD.kind
    OR NEW.project IS NOT OLD.project OR NEW.question IS NOT OLD.question
    OR NEW.options_json IS NOT OLD.options_json OR OLD.superseded_by IS NOT NULL
  BEGIN SELECT RAISE(ABORT, 'operator decision identity is fixed'); END;
CREATE TABLE IF NOT EXISTS operator_decision_imports (
  source TEXT PRIMARY KEY, version INTEGER NOT NULL, cursor TEXT,
  scanned INTEGER NOT NULL, heads INTEGER NOT NULL, revisions INTEGER NOT NULL,
  excluded_json TEXT NOT NULL, completed_at TEXT
);
```

There is no foreign key: a trigger insert must never fail, and `INSERT OR
IGNORE` does not cover foreign-key violations. The only deletes the triggers
admit are of imported revisions (§3.5, rollback). A decision row whose
revisions all left can then be deleted too; the identity trigger guards only
updates.

The latest answer of every decision, for the operator's SQL:

```sql
SELECT d.project, d.question, r.answered_by, r.outcome, r.choice_json,
       d.recommendation, r.chose_recommended, r.comment, r.answered_at
FROM operator_decisions d
JOIN operator_decision_revisions r ON r.revision_key = (
  SELECT revision_key FROM operator_decision_revisions
  WHERE decision_id = d.id AND source <> 'adoption'
  ORDER BY answered_at DESC, revision_key DESC LIMIT 1)
WHERE d.superseded_by IS NULL;
```

An adoption repeats Legatus's choice and may stand after an answer that
replaced it (§3.6), so it never is the latest answer.

`project` keeps the key the source recorded. A folder that later became a
repository has two keys (`AGENTS.md`, "the same folder can change key"); the
curator and every TypeScript reader group through `canonicalProject`
(`src/lib/projects/aliases.ts:91`). Raw SQL groups by the recorded key.

**Identity and dedup keys.** The same key formula is used by the live trigger
and by every import source, so re-runs and overlaps insert nothing twice.

| Source | `decision_key` | `revision_key` | Where the parts come from |
|---|---|---|---|
| Form question | `form:<reviewId>/<questionId>` | `<decision_key>@<decision.at>` | `reviewId`: `prototypePublicationId` (`store.ts:94`); `questionId`: publication schema (`input.ts:17`); `decision.at`: set once per answer (`decision.ts:412`) |
| Variant round without questions | `form:<reviewId>/variants` | `<decision_key>@<decision.at>` | as above |
| Legatus log row | same as the form key | same as the form key, using the row's `at` | `legatus_decision_log.at` is the round's `decision.at` (`legatusDecisionSchema.ts:35`), so a Legatus answer that is still current dedups against A or B |
| Chat decision | `chat:<operationId>#<item>` | equal to `decision_key` | `operationId`: the delivery operation the server finds for the quote (§3.6); `item`: 1–7, several decisions in one message |
| «It's mine» adoption | the Legatus decision's key | `<decision_key>@adopted:<at>` | the adoption time |

A retry that only re-attributes a saved answer (`decision.ts:351`) keeps
`decision.at`, so it adds no revision.

### 3.3 Store and state ownership

The tables live in `state.sqlite`, beside all three sources. Two facts decide
this. The trigger has to share the round write's transaction, which only works
inside the same database. The import is plain `INSERT ... SELECT` from
`state_rows` and `legatus_decision_log`. A separate file would need a second
writer, a second startup migration and a cross-file consistency story for no
gain.

Ownership follows `src/lib/stateOwnership.ts` without new exceptions:

- **Schema.** The statements join `stateSchema`, which only the fenced path in
  `openRawDatabase` executes: `assertSqliteInitializationAuthority` and
  `assertStateStartupMutation(directory, "state database schema")`
  (`sqliteStateStore.ts:997-998`, publication check `:1033-1034`). Only `viewer`
  and `runtime-host` pass that guard against the operator's directory.
- **Readiness for other processes.** The new names are added to the readiness
  check in the form the provisioning indexes use,
  `(names.has(...) || !mayRunStateStartupMutation(directory))`
  (`sqliteStateStore.ts:979-982`). An MCP server, launcher or tool opening a
  database the Viewer has not migrated yet then opens it as before. The chat
  tool answers a retryable refusal while the tables are missing.
- **Import.** A separate startup step, `importOperatorDecisions()`, runs in the
  Viewer's stateful startup for the current release
  (`src/lib/viewerInstrumentation.ts:288`) and starts with
  `assertStateStartupMutation(stateDir(), "operator decisions import")`, as
  `recoverWorktreeProjects` does (`src/lib/projects/worktreeBackfill.ts:256`).
  It stays out of the schema transaction on purpose: a failure there rolls back
  the schema and stops the Viewer from opening its database. An import failure
  is logged, leaves its cursor in `operator_decision_imports`, and resumes at
  the next startup.
- **Builds and tests.** A production build or a test run resolves a throw-away
  state directory (rule 1 of `stateOwnership.ts`), so no build or test imports
  from the operator's state. Every new test sets `LLV_STATE_DIR`, `HOME`,
  `XDG_CONFIG_HOME` and `TMPDIR` to its own scratch.

### 3.4 Live form answers: the projection trigger

Two triggers on `state_rows`, `AFTER INSERT` and `AFTER UPDATE OF value_json`:

- **Seat rounds.** `WHEN NEW.collection = 'seat-decisions'` and the decision
  changed: `json_extract(OLD.value_json,'$.decision') IS NOT
  json_extract(NEW.value_json,'$.decision')` (always true on insert).
- **Task rounds.** `WHEN NEW.collection = 'tasks' AND substr(NEW.row_key,1,2) =
  't:' AND json_valid(NEW.value_json)` and the round array changed:
  `json_extract(OLD.value_json,'$.prototypeReviews') IS NOT
  json_extract(NEW.value_json,'$.prototypeReviews')`. Ordinary task edits
  (notes, status, steps) leave the array equal and do no further work.

The body iterates the decided rounds (`json_each` over `prototypeReviews`, or
the one seat round) and, for each question (`json_each` over `questions`),
runs `INSERT OR IGNORE` into both tables. Mapping:

| Column | From the round JSON |
|---|---|
| `project`, `review_id`, `task_id` | `round.project` (task rows: `task.project`), `round.id`, task id or NULL |
| `question`, `options_json`, `recommendation` | `question.text`, `question.options`, label of the option with `recommended: true`; a variant round uses its title and its variant names |
| `answered_by` | `decidedBy.kind`: `member` → member, `legatus` → legatus, `agent` → seat, `operator` or absent → operator (an absent author is the older operator record, as `decision.ts:223` already reads it) |
| `answered_via` | `decidedBy.via = 'deadline'` → deadline; Legatus → legatus; agent → autonomy; `telegramUserId` or `originalReply` present → telegram; absent author → unknown; otherwise viewer |
| `outcome` | `rejected` → rejected; `recommendedWithReservation` → reservation; `decision.skipped` → form-skipped; `answer.skipped` → skipped; `answer.other` → other; otherwise chosen |
| `choice_json`, `chose_recommended` | labels of `answer.options` indexes; recommended when every chosen option is the recommended one (the same test as `decisionEvidence.ts:106-110`) |
| `comment`, `form_comment`, `quote` | `answer.customText`, `decision.comment`, `decision.originalReply` |
| `cited_rule_id`, `form_revision`, `answered_at` | `decidedBy.ruleId`, `decision.revision`, `decision.at` |

Exclusions: a questionnaire round whose decision has no `answers` is a server
closure (`appConnect.ts:102`, `linkProposalSeat.ts:122`); `decidePrototype`
always writes answers for a questionnaire (`decision.ts:368-372`). Rounds under
`prototypeReviewReplica` belong to another installation and are never read.

Every insert is `OR IGNORE` and every expression is guarded with `json_valid`
and `coalesce`, so a malformed round projects nothing and the operator's answer
still commits. The state store writes rows with
`INSERT ... ON CONFLICT DO UPDATE` (`sqliteStateStore.ts:3270`) and never with
an `OR <conflict>` clause, which would override the trigger's own clause.

Because the trigger lives in the database, an answer written by an MCP process
still running the previous release is recorded as well. Task deletion and seat
round eviction leave the table untouched, so the history outlives both.

**Hot path.** The trigger adds work to task-row updates, which run on the
Viewer's writer. The gate costs a JSON extract of the round array on OLD and
NEW; the existing Legatus trigger already extracts the last round on every task
update. S2 measures 1,000 updates of a task holding 30 decided rounds, and
1,000 seat-round decisions, before and after, on the same synthetic data, and
reports both numbers in its pull request. No gain is claimed.

### 3.5 Migration of existing data

`importOperatorDecisions()` runs the projection of §3.4 over each source in
pages of 64 source rows per transaction, keyed by `row_key`, recording progress
in `operator_decision_imports` (version 1). Imported revisions carry `source`
`migrated-task`, `migrated-seat` or `migrated-legatus-log`.

| Source | Rows read | Mapping | Excluded, with the reason counted |
|---|---|---|---|
| A, task JSON | `tasks` rows `t:*` with decided local rounds | §3.4 table | closures, malformed JSON, replica rounds |
| B, seats' collection | `seat-decisions` rows with a decision | §3.4 table | closures; the 189 evicted rounds, which have no answers to import |
| C, Legatus log | every `legatus_decision_log` row | heads from its `questions`, revisions from `answers`; `answered_by` legatus, `answered_via` deadline when `author.via` is deadline, else legatus; `cited_rule_id` from `author.ruleId` | rows whose `questions` or `answers` do not parse |

Expected size from the counts in §2: about 1,700 decisions from A (1,648
question rows and 50 variant rows), 247 from B, and from C a revision 1 for each
Legatus answer the operator later replaced plus heads for rounds evicted from B.
The total is near 2,000 decisions and slightly more revisions. Only the current
revision of each form answer exists in A and B, so earlier revisions cannot be
recovered, except Legatus's first answers from C.

**Dry run.** `bun scripts/operator-decisions-import.ts --dry-run --source
<state.sqlite>` copies the named database with `VACUUM INTO` into a fresh
`mkdtemp` directory, points `LLV_STATE_DIR` there, runs the import against the
copy and prints, per source: rows scanned, decisions and revisions that would be
inserted, already present, and excluded by reason. It writes nothing outside
its scratch and deletes the copy at exit. The seat runs it once on this
installation before S2 is deployed and pastes the counts (numbers only) into
the S2 pull request.

**Rollback.**

- Code: the previous release ignores the new tables, and the trigger keeps
  writing for any process that updates rounds. Sources A, B and C stay
  untouched and authoritative until S5, so a rollback loses nothing.
- A faulty projection trigger: if it ever refused a round write, the operator
  rolls back to the previous release and drops the two projection triggers
  (`DROP TRIGGER IF EXISTS`). The previous release does not know them and does
  not recreate them; answers then flow as before and the import of a corrected
  release fills the gap.
- Data: a corrected import ships as version 2. Its startup step deletes
  revisions whose `source` is `migrated-*` (the only deletes the append-only
  trigger admits), then deletes decision rows left without revisions, then
  imports again. Rows written live (`form`, `chat`, `adoption`) are never
  deleted.

### 3.6 Chat decisions: `record_operator_decision`

A new MCP tool, listed in `MCP_TOOL_NAMES` and `MUTATING_MCP_TOOL_NAMES`
(`src/lib/mcp/server.ts:127`, `:209`) and bound in `src/lib/mcp/bindings.ts`.

Arguments:

| Field | Rule |
|---|---|
| `clientRequestId` | standard replay key |
| `quote` | 1–2,000 code points, an exact excerpt of the operator's message as the agent received it |
| `question` | 1–300, the decision restated as a question |
| `choice` | 1–300, what the operator chose, in plain words |
| `options` | optional, up to 6 labels of 1–120, the alternatives that were on the table |
| `recommendation` | optional, up to 300, what the agent had recommended |
| `comment` | optional, up to 2,000, conditions the operator attached |
| `project` | Legatus only; must pass `legatusSeatProjectAccess` (`src/lib/orchestrator/legatusSeat.ts:30`). A seat always records under its own project |
| `item` | optional 1–7, default 1, for several decisions in one message |
| `supersedes` | optional: a decision id from an earlier reply, or `{reviewId, questionId}` of a form answer (the agent has both from `read_prototype_review`) |

Who may call: the current Legatus seat (`currentLegatusSeat`,
`legatusSeat.ts:22`) or the active orchestrator seat of a project
(`orchestratorSeatFor(project).active.conversationId` equals the caller),
re-checked inside the write as `legatusDecisionCaller` does
(`bindings.ts:9339-9356`). Other roles are refused.

The server supplies the link; the agent never types one. Agents see message
text and have no delivery id, so the server looks up the caller's own settled
deliveries (`recentTerminalDeliveryOwners`, `registry.ts:7637`) and keeps those
with `command.origin.kind = 'operator'` (stamped at admission,
`src/lib/runtime/messageOrigin.ts`), `terminalState = 'delivered'`, and
`evidenceText` containing the quote after Unicode NFC and whitespace
normalisation. Exactly one match gives `message_ref` (its `operationId`),
`message_conversation_id` and the answer time (`settledAt`). The same fields
already identify a message in curator evidence (`decisionEvidence.ts:69-80`).

Refusals, each with a code and no partial write:

- `operator_message_not_found`: no operator-origin delivery to this
  conversation contains the quote. Relays from agents, including Legatus's
  relays to seats, never qualify, so a seat cannot re-record what Legatus
  relayed.
- `quote_ambiguous`: several messages match; a longer quote resolves it.
- `decision_already_recorded`: the same `operationId` and `item` already hold a
  decision with different content. The reply names the existing id; a change
  of mind is a new decision that names it in `supersedes`.
- `decisions_table_unavailable`, retryable: the Viewer has not migrated yet.

The write is one `stateTransactionAsync` on `state.sqlite`: insert the decision
and its single revision (`source` chat, `answered_by` operator, `answered_via`
voice when the origin channel is `voice-delegatus`, else chat), then
`UPDATE operator_decisions SET superseded_by = ? WHERE id = ? AND superseded_by
IS NULL` when `supersedes` is given and that decision belongs to the same
canonical project. Replay of the same `clientRequestId` with the same arguments
answers the first result. The reply carries `{decisionId, messageRef,
answeredAt}`.

Form answers are never recorded through this tool: the trigger records them on
the existing answer path.

«It's mine» (D) becomes an `adoption` revision appended by the existing route
(`src/app/api/legatus/decisions/[id]/mine/route.ts`), one per question of the
Legatus answer, `answered_by` operator or member, same choice. It still keeps
the cited rule for the operator (`legatusDecisionMarks.ts:80`).

**As built in S3.** Where this differs from the text above, this list holds.

- Identity is the message and the question: `chat:<operationId>#<16 hex of the
  normalised question>`, with revision keys `<decision_key>@<message
  time>#<number>`. The same message and question with a changed decision or
  comment appends a revision, so `item` and `decision_already_recorded` do not
  exist. A decision the operator changes in a later message is a new decision
  that names the earlier one.
- Two agents word one question differently, and one "Yes" may answer two
  questions, so the server never guesses that two questions mean one decision. A
  new question on a message that already holds decisions writes nothing and is
  refused with `message_holds_decisions`, which lists the ids, questions,
  choices and comments. The caller leaves it when the decision is listed as it
  stands, repeats a listed question to change that decision or its comment, or
  names the listed ids in `separateFrom` to record one more.
- Only words the operator typed count (`src/lib/decisions/operatorWords.ts`).
  What Delegatus put into the message answers `quote_agent_authored`: pending
  bridge reports, task chips, the view line, the redirect note, a task sent with
  its button, and the lines around the operator's words in a Telegram reply to a
  report or a Telegram request that became a task. Markdown quotes, fenced
  blocks and triple-backtick spans answer `quote_in_quoted_block`. A quote
  answers `quote_repeats_agent` when it, or the sentence around it, is five or more words long and stands in something
  an agent wrote earlier in the conversation: a delivered message, or the
  newest 200 messages of the conversation's own agent within the transcript
  reader's bound. Shorter answers count, because they often name an option the
  agent offered. Unmarked text pasted from anywhere else, and a copy of up to
  four words, cannot be told from typed words.
- `choice` is `decision` and `supersedes` is `replaces`. `replaces` takes a
  decision id; a form answer's is `form:<reviewId>/<questionId>`.
- `conversationId` names another conversation the caller may read, and
  `messageRef` picks one of the candidates a `quote_ambiguous` refusal lists.
- An agent's text answers `quote_agent_authored` and a form answer
  `form_answer_recorded`; both write nothing.
- `operator_decisions` gains `form_title` and `question_index`, and
  `operator_decision_revisions` gains `answered_by_conversation_id` and
  `cited_rule_hash`, so the Legatus log answers as before from the table. The
  startup import fills them once from the old log.
- Until S5 the previous release must find its log complete after a rollback
  (§3.5). Its trigger keeps writing `legatus_decision_log`, and «It's mine»
  also writes `legatus_decision_marks`. This release reads neither: only the
  startup import does. The prune clock is gone; the trigger still trims the log
  with every Legatus answer. The 90-day window and the 2,000-row cap are now
  bounds of the read.
- Every start turns each mark without an adoption into one, with its time and
  its author, also a mark set after somebody had replaced Legatus's answer. A
  new adoption of a replaced answer is refused (409).
- `operator_decision_revisions.adopted_by_member_id` keeps the member who
  adopted, as the mark did. It is the one member identity in the table: S5 drops
  the marks, and the log has shown who adopted since before this table.

### 3.7 Curator: nightly analysis and the morning form

**Night.** Decision evidence moves from every curation pass to one pass per
night: the first pass claimed at or after 02:00 in the operator's time zone
(`operatorTimeZone()`, `src/lib/operator/settings.ts:208`; UTC when unset) on a
date with no completed nightly pass. Other passes carry no decision evidence.
The cursor rules of `claimPass` stay (`src/lib/memory/curation/store.ts:661-672`):
the window moves only after a successful pass.

`selectDecisionEvidence` (`decisionEvidence.ts:151`) reads the window from
`operator_decision_revisions` alone and stops reading A, B and the delivery
registry. Order: revisions with a quote, comment or form comment first, then
answers that left the recommendation, then Legatus answers the operator later
replaced, then the rest; at most 50 per pass with `hasMore`, as today. Evidence ids become revision
ids. The registry scan of operator messages is removed, since chat decisions now
arrive through §3.6 with their quote.

The brief's `DECISION_CHECK` (`brief.ts:8`) tells the curator to write
proposals; a rule from a decision now needs the operator's acceptance.
`curate_rules` apply drops `adoptDecision` and gains
`proposeRule: [{evidence: [ids], to, rule, why, note}]`, at most six per pass,
best first, plus `nightSummary` (up to 150 code points, one observed pattern).
Targets stay as today: `role:*:legatus` or the decisions' project scope
(`apply.ts:186-188`). Rule text passes the existing privacy hints
(`src/lib/memory/roleStore.ts:296`) and keeps quotes out, as the current check
already requires. Proposals are stored on the pass row (`CuratorPass` in
`store.ts:38`) with a state: pending, published, accepted, rejected or later.
Existing decision-derived rules stay as they are.

**Morning.** The seat tick sweep that already drives curation
(`src/lib/memory/curation/run.ts:160`) publishes the morning form when all of
these hold: a nightly pass succeeded since the last morning form, it is 08:00 or
later in the operator's time zone, no earlier morning form is still unanswered,
and the installation has an identity (`readSelf`). It calls `publishPrototype`
with no task in project `legatus:<installId>` (`decisionEvidence.ts:31-34`),
`clientRequestId` `curator-morning:<local date>`, source conversation null, and
posts it to Telegram like the link proposal form
(`src/lib/links/linkProposalSeat.ts:70-76`). The text follows the operator's
language (`operatorLocale()`).

Form shape (existing controls only; every question `skippable: false`):

| Question | Text (up to 300 code points) | Options |
|---|---|---|
| `summary` | Server-computed counts for the window: decisions by who answered, recommendation taken by the operator in N of M, Legatus answers the operator replaced, chat decisions; then the curator's `nightSummary` | Understood (recommended); Discuss with Legatus |
| `p1` to `p6` | `<scope in words>: <proposed rule>` | Accept (recommended); Reject; Later; plus "Other" for the operator's own wording |

Proposals beyond six, and those answered Later, wait for the next morning
form. An unanswered form blocks the next one; nightly passes keep adding
pending proposals meanwhile.

**Acceptance.** The same sweep reads the morning round's decision and applies
it only when `decidedBy` is the operator, or a member who is an active owner
(the check in `linkProposalSeat.ts:115-116`), the decision is not
`form-skipped`, and the proposal's answer is option 0 alone, with no Other and
no skip. Accepting writes the rule into role memory with source
`{origin: "decision", reviewId: <morning round id>, author: "clicked"}`, which
role memory already treats as operator-accepted
(`src/lib/memory/roleConsolidate.ts:52-58`). Reject and Later only change the
proposal state. An Other answer applies nothing; it is itself an operator
decision in the table and reaches the next night's pass.

Nobody else can accept. Legatus cannot decide a form in its own project
(`decision.ts:311-315`), `skippable: false` makes the form operator-only, so the
deadline clock refuses it (`src/lib/prototypeReview/legatusEligibility.ts:6-8`,
`src/lib/prototypeReview/formDeadlines.ts:186`), and
nothing applies a proposal without the form. The morning answer is recorded in
the table by the trigger like every form.

Gates that hold the nightly pass on a fresh installation, in order: role memory
switched on (`roleMemoryEnabled`), curation enabled for a project
(`effectiveCurationSetting`, default on, `src/lib/monitor/seatTickSettings.ts:550`),
at least one designated seat (`run.ts:168`), a connected engine account and a
repository directory (`run.ts:96-102`). The morning form also needs `readSelf`.
An installation without seats therefore has the table and the chat tool; its
nightly analysis starts once its first seat is designated.

### 3.8 Retiring decision writes outside the table

| Writer | Retirement | Lane |
|---|---|---|
| `legatus_decision_log` trigger and table (C) | Reader moves to the table in S3; the trigger keeps the log for a rollback until it and the table are dropped in S5 with `DROP TRIGGER IF EXISTS` / `DROP TABLE IF EXISTS` in the fenced schema path, as `sqliteStateStore.ts:1002-1010` already drops retired objects | S3, S5 |
| `legatus_decision_marks` (D) and the prune clock (`formDeadlineClock.ts:32`) | Replaced by adoption revisions in S3, with the marks still written for a rollback; dropped in S5 | S3, S5 |
| Curator `adoptDecision` and the registry message scan (E) | Replaced by proposals and table evidence | S4 |
| Seat and Legatus instructions | The seat directive (`src/lib/orchestrator/prompt.ts:582`) and the Legatus scaffold (`src/lib/roles/defaults.ts:274`) gain one sentence each: a decision the operator gives in chat is recorded with `record_operator_decision` in the same turn | S3 |
| QUEUE.md (G) | Operational, outside the repository: the seat rewrites the Legatus learned rule that asks for a QUEUE.md entry per decision, so the file keeps only the WORK slot queue, with the operator's answer of 2026-12-11 as its reason. No new form, since point 6 already decided it | S5 |

Sources A and B stay: the rounds are the forms themselves and drive delivery,
waiting and review. The table is the one record of decisions for analysis; the
rounds remain the live working copy of open forms.

### 3.9 Orders: a decision that stands for the next seat

**Why it is needed.** A chat decision was recorded, but no seat read it back.
The curator reads chat only from the Legatus project's deliveries and may adopt
chat evidence only into the Legatus scope. The learned-rule selection reserves
room for operator-kept rules, never for decisions. The seat's standing note is
free text that nothing compares with a decision, and everything except that
note is off when learned memory is off. An order given to a project seat ended
with that seat.

An **order** is a chat decision recorded with `order`. It is that decision's
row and nothing else: its words stay in `operator_decision_revisions`, and
`operator_decisions` gains the columns below. It is no learned rule, because a
rule waits for a curator pass, is missing when learned memory is off and loses
its place when it is reworded.

| Column | Values |
| --- | --- |
| `order_scope` | `task` (one task), `project`, `machine` (every project of this installation); empty for a decision that is no order |
| `order_term` | `task` (ends when the task is done), `date` (`order_until`; a date alone means through that day, by the machine's clock), `changed` (until the operator says otherwise) |
| `order_task_id` | The task of scope `task` or term `task` |
| `order_about` | `money`, `deletion`, `publication`, `production`, `other`, or `runtime`: engine, model, effort and account, only a pointer to the role table |
| `order_given_by` | `operator` or `member`; the installation's owner signed in as a member is the operator |
| `order_struck_at` | When the operator struck it out in the seat panel |
| `order_ended_notes` | Lines of the standing note this decision ended, as JSON |

A decision recorded without `order` is settled history and no seat starts with
it. The term is never guessed towards longer: `project` or `machine` without
`until` or a task needs `term: changed` said outright. Wishes about the present
work have scope `task`.

**In force** is one read, `ordersInForce`, computed each time: the scope
applies, `order_until` has not passed, `superseded_by` and `order_struck_at` are
empty, the task exists and is not `done`. A reopened task brings its orders
back. No curator, selection or learning switch has a part in it. The start, the
wakes, `seat_tick_settings verbose:true` (`operatorOrders`) and the seat panel
all use it.

**Ending.** The call records at once and lists under `related` the orders in
force and the lines of the standing note that speak of the same subject
(shared word beginnings, or the same `about`). The seat repeats the call with
`ends`, and the named orders and note lines end in the transaction that writes
the decision; a refusal writes nothing. An order ends by the decision's
`superseded_by`, the same mark `replaces` sets.

- An order ends another only when it reaches at least as far and holds at least
  as long. An exception for one task or until a date leaves the standing order,
  and `related` marks that one `holdsOn`. `replaces` follows the same rule.
- `ends` without `order` lifts what it names.
- What nobody named stays in force. Lessons, curation and the learned-memory
  switch have no path to an order.
- A member's words give no machine order and end no order of the operator;
  `related` marks those `holdsOn` whatever their reach and term.
- A member's order never loosens or replaces an order of the operator, whatever
  its reach or term: where they conflict, the operator's applies. The start
  block and the full list in a wake say so, and mark each member's order.
  Otherwise, of two orders on one subject the narrower or time-limited one
  applies where it reaches.
- An order that ended does not return from the same message; it takes a new one.

**Requests from Telegram.** A task sent in a private chat with the relay bot
carries the operator's origin only when the installation's owner wrote it. A
trusted requester's task is delivered as the owner relay's handoffs are, with
an agent origin, and gives no decision and no order. Earlier releases stamped
both alike and under one header, so a message with that header counts as
nobody's words.

**The bound is checked when an order is saved.** A seat's block holds at most
6,000 characters. A write that leaves some seat's block above that and larger
than it was records nothing: the refusal `orders_full` answers with the list,
and the seat joins orders into the new one or ends some. An order for the whole
machine is measured in every project that has orders. A list that is already
above the bound is delivered whole and can only shrink.

**At a start.** `learnedRulesForLaunchProfile` puts every order in force, whole,
in front of the learned rules, into `appendSystemPrompt` (Claude, Antigravity)
or `developerInstructions` (Codex), which the engines keep through compaction.
It does so for seats only: a stage under a seat's role name, a review, a clean
start and every other role get nothing. An order reaches a review through the
acceptance criteria of its lane. Standing restrictions come first however old,
with money, deletion, publication and production at their head; then other
standing orders, then those that pass with a task or a date, then pointers to
the role table.

**At a wake.** Every wake, the urgent one with a message from Legatus included,
says how many orders are in force and the version of the list (a hash of its
lines). It carries the whole list when this seat was not shown that version yet
or its transcript records a compaction since; when the transcript cannot tell,
it carries the whole list. What was shown (`ordersShown`) is stored only once
the wake reached the seat and belongs to the seat's epoch, so a successor's
first wake shows the list again. The urgent wake carries the operator's
instructions for every wake as well.

**An unreadable list** is said to be unreadable, at a start and at a wake, and
the seat is told to read it before it launches an agent, deploys or changes
roles. A refusal by the server is left to a later lane.

Orders the operator typed as learned rules are delivered as before. Moving them
into this list is a later lane.

**In the seat panel** the operator sees the same list with dates and their
words and strikes orders out with Save. Only the operator's own browser may.

**Upgrade and rollback.** The columns are new and nullable, added like the log
columns by `upgradeOperatorDecisionTables`. An older release names the columns
it writes and never touches these, so the orders survive a rollback and the
next upgrade. While it runs, its seats start without the orders. A decision it
records with `replaces` ends the order it names.

## 4. Implementation lanes

Each lane runs only the test files named here, with isolated `HOME`,
`XDG_CONFIG_HOME`, `TMPDIR` and `LLV_STATE_DIR`, through `scripts/gate-slot.sh`,
and only in a WORK slot Legatus grants. The brief's order is kept with one
change: the live form write moves from S3 to S2. Shipping the import without
the trigger would leave the table missing every answer given between the S2 and
S3 deploys, and S3's reader switch would then show gaps.

**S2: tables, live form projection, import.**
Files: `src/lib/decisions/schema.ts` (new: DDL and projection SQL, shared by
trigger and import), `src/lib/state/sqliteStateStore.ts` (append to
`stateSchema`, readiness names), `src/lib/decisions/import.ts` (new),
`src/lib/viewerInstrumentation.ts` (startup step), `scripts/operator-decisions-import.ts`
(new, dry run). Tests:
- `src/lib/decisions/projection.test.ts` (new): one case per writer and branch
  it must catch: browser answer on a non-latest task round, seat round answer,
  Legatus answer then operator replacement (two revisions), deadline answer,
  Telegram reply, autonomy answer, closure excluded, variant round, whole-form
  skip, malformed round still commits its write, task deletion keeps rows, seat
  eviction keeps rows, an older-release writer (a raw `state_rows` update
  without new code) still projected, `UPDATE` on a revision refused, `DELETE`
  of a live revision refused.
- `src/lib/decisions/import.test.ts` (new): each source; re-run inserts nothing;
  overlap of C with A and B; resumed cursor after a failed page; version-2
  rollback deletes only `migrated-*`; dry run leaves the source database byte
  for byte unchanged.
- `src/lib/state/minimumSqliteSchema.test.ts` and
  `src/lib/state/minimumSqlite.test.ts` (3.39 compile and execution).
- `src/lib/prototypeReview/decision.integration.test.ts`,
  `src/lib/prototypeReview/seatDecisions.test.ts` (answer paths unchanged).
- The before/after measurement of §3.4, reported in the pull request.

**S3: chat tool, adoption, Legatus log reader.**
Files: `src/lib/decisions/chatDecision.ts` (new), `src/lib/mcp/server.ts`,
`src/lib/mcp/bindings.ts`, `src/lib/prototypeReview/legatusDecisions.ts` and
`legatusDecisionMarks.ts` (read and adopt through the table, one item per
Legatus-answered round as today, response shape unchanged),
`src/app/api/legatus/decisions/route.ts` (same cursor over the table),
`src/lib/orchestrator/prompt.ts:582` and `src/lib/roles/defaults.ts:274` (the
one-sentence instruction of §3.8). Tests:
- `src/lib/decisions/chatDecision.test.ts` (new): operator message matched;
  agent relay refused; quote in no message refused; two matches refused;
  same item with other content refused; replay answers the first result;
  `supersedes` sets once and refuses another project; a seat refused for
  another project; a non-seat caller refused; tables missing gives the
  retryable code; voice origin recorded as voice.
- `src/lib/prototypeReview/formDeadlines.test.ts`,
  `src/lib/prototypeReview/formDeadlines.team.test.ts`,
  `src/lib/monitor/legatusTick.test.ts` (they read the Legatus log route),
  `src/components/decisions/AnsweredForYou.dom.test.tsx`,
  `src/lib/mcp/server.test.ts` (tool registration).

**S4: nightly analysis, proposals, morning form.**
Files: `src/lib/memory/curation/decisionEvidence.ts`, `store.ts`, `read.ts`,
`apply.ts`, `brief.ts`, `run.ts`, `src/lib/memory/curation/morningForm.ts`
(new: build, publish, accept), `src/lib/mcp/server.ts` (`curate_rules` schema).
Tests:
- `src/lib/memory/curation/morningForm.test.ts` (new): no form before 08:00 local;
  one form per day under replay; unanswered form blocks the next; accept by
  operator, or by a member who is an active owner, writes an operator-accepted
  rule; accept by a non-owner member,
  by Legatus, by whole-form skip or by Other writes nothing; Later returns the
  proposal; no `readSelf` gives no form.
- `src/lib/memory/curation/decisionEvidence.test.ts` (table evidence, ranking,
  window, cap), `curation.test.ts` (`proposeRule`, `adoptDecision` refused),
  `status.test.ts` (nightly claim at 02:00 local, cursor unchanged after a failed
  pass).

**S5: cleanup.**
Files: `src/lib/state/sqliteStateStore.ts` (drop C and D objects),
`src/lib/prototypeReview/legatusDecisionSchema.ts`, `legatusTimerSchema.ts`,
`formDeadlineClock.ts` (prune removed), `docs/design/role-memory-curation.md` and
`docs/design/legatus/build-plan.md` (pointers to this document). The Legatus
rule rewrite of §3.8 is done by the seat outside the pull request. No rendered
evidence: nothing visible changes. Tests:
`src/lib/state/minimumSqliteSchema.test.ts`,
`src/lib/prototypeReview/formDeadlines.team.test.ts`,
`src/lib/prototypeReview/decision.integration.test.ts`. Prompt sentences get no
phrase tests (project rule).

## 5. Access and privacy

- The table is local state. Linked installs never receive it: seat rounds stay
  local (`seatRounds.ts:18`), task replicas omit `decidedBy`
  (`src/lib/prototypeReview/types.ts:176`), and nothing replicates the new
  tables. Quotes and comments are private text and stay in this database;
  fixtures and published text use synthetic wording.
- Anyone running a shell as the operator's OS account can read
  `state.sqlite`, including local agents. The table makes no confidentiality
  promise beyond that file's. The curator reads it through `curate_rules`, and
  its saved rules carry no quotes.
- An agent cannot fabricate an operator decision: the chat tool requires an
  operator-origin delivered message in the caller's own conversation, with an
  origin stamped at admission and never taken from message text. Form rows come
  only from rounds the existing answer path authorized.
- Rules from decisions need the operator's own answer on the morning form;
  every other actor is refused (§3.7).

## 6. Open questions

None blocks this design. Two defaults were chosen where the operator gave no
number and code cannot settle one: the nightly pass starts at 02:00 and the
morning form appears at 08:00, both in the operator's time zone. They are
constants in S4 and do not change what is built.

## 7. Deferred — not currently justified

- A Decisions page or any new Viewer surface (point 5 rules it out; the
  existing answered-by-Legatus list keeps its place and switches its source).
- Importing past decision entries from QUEUE.md: free Markdown with no message
  links, and not among the sources the operator named.
- Recording a chat decision after its delivery record has left the bounded
  window (200 settled deliveries per recipient), for example by searching the
  transcript. The tool is called in the turn the decision is made.
- Automatic detection of decisions in chat without the tool.
- Rewriting stored project keys when an alias appears later; readers
  canonicalize at read time.
- Member identity in `answered_by`.
- Retention or pruning of the table (about 2,000 rows now; growth is small).
- More than one morning form a day, or more than six proposals per form.
- Recording the attribution-only change of a retried answer as a revision.
- Morning forms on installations without an identity (`readSelf` empty).

## 8. Validation against the requirement

| Point | Where it is met |
|---|---|
| 1. One table, every form of every project, who/question/choice/recommendation/comment/time, history, migration of task JSON, the ~200 seat forms and the 107-row Legatus log | §3.2, §3.4, §3.5 |
| 2. Chat decisions by Legatus and seats through a tool, with quote and message link | §3.6 |
| 3. Nightly analysis, morning form with summary and proposals | §3.7 |
| 4. Curator proposes, operator accepts in the form | §3.7, acceptance |
| 5. No Decisions page; SQL and curator reports | §3.2 query, §7 |
| 6. Decisions only in the table; QUEUE.md keeps the WORK slot queue | §3.8 |
