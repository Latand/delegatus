# Lessons from experience: "tried X, it failed; Y works"

Status: revised to the operator's decisions of 2026-12-09 (section 11). No
product code is changed by this document. Code read at main `6b41fa2d`
(committed 2026-12-09 08:16 UTC); every `file:line` below refers to that
revision.

## Originating requirement

Operator request, 2026-12-09 at about 11:30 UTC, relayed by Legatus; source:
the pinned specification of this design task. Paraphrased:

- Legatus, the orchestrator seats and, where possible, every other agent
  should record a lesson after a correction and in two further cases: each
  time a new action first failed and a working way was then found, and each
  time the operator gave an answer.
- The form is "tried X, it did not work; Y works".
- This applies inside pipelines and outside them.
- The operator's example: how to send something to Telegram, stating the way
  that works now, the way that worked earlier, and the ways that were tried.
- The curator later cleans out what is excess and keeps such working facts.

Legatus added that `leave_lesson` refuses such facts and narratives today
(`LESSON_IS_PROBLEM`, and the refusal of task narration).

The specification asks for: (1) the `leave_lesson` changes that admit such a
lesson while task narration, identities and secrets stay out; (2) the triggers
inside and outside pipelines and a way to prompt agents without nagging; (3)
curator rules; (4) privacy and public-repository rules; (5) three to six
operator decisions.

The operator answered those decisions on 2026-12-09 (section 11). The answers
govern this revision:

- A lesson stays an ordinary rule. What works goes in `rule`; what was tried
  and failed goes in `why`, which agents do not see. The three-part `fact`
  answer of the first revision is dropped, with every server merge built on it.
- Every conversation in a project may leave lessons unasked; reviewers leave
  corrections only.
- The agent that received an operator answer records the lesson in the same
  turn, and the curator keeps harvesting forms and messages to Legatus.
- A lesson lives until evidence shows it stale, superseded, duplicated or
  contradicted; on overflow, rules without confirmations leave first.
- Detectors for secrets and email addresses stay hints.

The default answer to "should we build this" is no. The operator asks for it in
plain words, so this design looks for the smallest change that lets every agent
leave a working lesson, delivers it to the agents that come later, and keeps
the curator from deleting it.

| Id | Requirement item | Where answered |
| --- | --- | --- |
| R1 | Legatus, seats and, where possible, agents record lessons | 3.2 |
| R2 | A lesson after a failed attempt followed by a working way | 2, 3.1 |
| R3 | A lesson when the operator answers | 3.1, 5.4 |
| R4 | The form "tried X, it failed; Y works" | 2.1 |
| R5 | Inside and outside pipelines | 3.2 |
| R6 | The Telegram example: the way that works, the way that worked earlier, the ways tried | 2.6 |
| R7 | The curator removes the excess and keeps working facts | 5 |

## 0. Was this solved before

- `search_transcripts`, scoped to this project and then unscoped, in English
  and Ukrainian ("leave_lesson working fact tried failed works", the
  operator's own wording, "LESSON_IS_PROBLEM refused lesson fact seat",
  "leave_lesson refuses facts narrative", "LESSON_IS_PROBLEM file name script
  refused lesson"), and `search_memory` ("lesson fact working method Telegram
  send tried failed", "leave_lesson refuses rule naming a script file"). No
  earlier design of failed-then-working lessons was found. The transcript
  index holds message bodies only, so refusals returned inside tool results
  are not searchable.
- The file-name guard has one recorded review. On 2026-10-12 a fix round was
  handed a finding that the guard refused generic rules naming runtimes such
  as Node.js. That finding's acceptance kept every other concrete file
  reference refused. That is why `roleProblems.ts:17-20` exempts only those two
  runtime names. Section 2.3 narrows the guard on purpose; the reason is in
  2.3.
- Earlier designs set the current boundary, and this one keeps their reasoning
  where it still holds:
  - `docs/design/role-memory.md` (the first request text) sent "a one-off fact
    (a file name, a pull request number, the state of a branch today)" to the
    stage report.
  - `docs/design/role-memory-curation.md` answered the operator's complaint
    that memory was full of notes about single tasks. It made `none` the
    default stage answer and made the curator archive narration as
    `task-specific`.
  - `docs/design/lessons-from-review-findings.md` (around line 339) added the
    file and defect guard and the `problem` answer: "Generic instructions can
    describe a missing or broken state as the condition for a check."
  - `docs/design/orchestrator-role-memory.md` gave the seat its unasked
    `leave_lesson`. Its probe C showed that a sentence naming a source file,
    or saying that something fails, is refused as `LESSON_IS_PROBLEM`. It also
    explains why the maintainer writes no lessons.
  - `docs/design/memory-source-switch.md` (3.3) admitted the operator's own
    root conversation as a writer while Delegatus memory is on.
- The closest existing mechanism is the curator's decision pass
  (`src/lib/memory/curation/brief.ts:8`). It turns reusable preferences from
  operator form answers and from operator messages to Legatus into rules
  (`src/lib/memory/curation/decisionEvidence.ts:41-80`). Decision D3 keeps it
  unchanged.

## 1. Current behaviour

### 1.1 Who can leave what

| Caller | What it may leave today | Code |
| --- | --- | --- |
| Stage attempt of a role that reads rules | One closing answer after `stage_report`: `none`, `lesson`, `rewrite` or `problem`. A `correction:true` lesson at any time | `src/lib/memory/roleStage.ts:142-186`; the request is recorded at `:47-55` |
| Clean role (reviewer, verifier, issue reporter, curator) or review-gate stage | Correction lessons only | `src/lib/memory/roleStage.ts:168`; `src/lib/memory/eligibility.ts:11-24` |
| Designated orchestrator seat; Legatus | Unasked `lesson` or `rewrite`. `problem` and `none` are refused | `src/lib/memory/roleStage.ts:189-210`; `src/lib/mcp/bindings.ts:3277-3294` |
| A role conversation outside a pipeline (for example a `spawn_agent` builder) | A `correction:true` lesson only | `src/lib/memory/roleStage.ts:214-221`; `src/lib/mcp/bindings.ts:3300` |
| A spawned agent with no role | Nothing: `LESSON_NOT_AN_ATTEMPT` | `src/lib/mcp/bindings.ts:3296-3304` |
| The operator's own root conversation | Unasked `lesson` at project or machine level, or `rewrite`, only while Delegatus memory is on | `src/lib/memory/roleStage.ts:225-247`; `src/lib/mcp/bindings.ts:3283-3292`; `src/lib/memory/operatorMemory.ts:29-31` |
| Maintainer, issue reporter, curator (by tool policy) | Corrections only | `src/lib/mcp/toolAllowlist.ts:262`, `:277`, `:304` |
| A team workspace member | No machine level, no `rewrite` | `src/lib/mcp/workspaceFence.ts:192` |
| Anyone while the engines' own memory is selected | Nothing: `LESSON_SWITCHED_OFF` | `src/lib/memory/settings.ts:45-47` |

### 1.2 What the text checks refuse

Every writer goes through `parseLessons` (`src/lib/memory/roleStage.ts:101-130`).

- **Bounds.** The rule is 20–300 normalized code points and the why is 1–160.
  Each needs at least 16 letters or digits (`src/lib/memory/roleTypes.ts:14-19`,
  `src/lib/memory/roleStage.ts:57-71`).
- **Task narration.** Fixed identifiers of one change or run (`#123`, a pull
  request or issue number, a commit-like hex string, a UUID, a rule id, a
  conversation id) in the rule are refused with `LESSON_ABOUT_ONE_TASK`, and
  nothing is stored (`src/lib/memory/roleStage.ts:86-98`). The tool
  description calls this the narration refusal (`src/lib/mcp/server.ts:4375`).
- **Problem shape.** `assertGenericRule` refuses the rule with
  `LESSON_IS_PROBLEM` (`src/lib/memory/roleProblems.ts:14-27`) when it:
  - names a file with a code or configuration extension (`:16-20`);
  - contains an absolute path under a home directory (`:21`);
  - uses defect phrasing: "is/was broken, failing, wrong…", or a sentence that
    opens with "The/This/Our …" and contains "fails, rejects, requires,
    uses…". A sentence that opens with a condition is exempt (`:22-26`).
- **Level.** A machine-level rule that says "in this project" is refused with
  `LESSON_WRONG_LEVEL` (`:28-30`).
- **The why gets no structural check.** It passes through the length and
  letter checks only (`src/lib/memory/roleStage.ts:113`): no identifier
  check, no file or defect check.
- **Privacy detectors give hints and refuse nothing.** `rulePrivacyHints`
  (`src/lib/memory/roleStore.ts:296-302`) stores the matched classes on the
  row (`:552`). The tool description says so (`src/lib/mcp/server.ts:4377`).

The same `assertGenericRule` also runs on rewrites (`roleStage.ts:115`, `:175`,
`:201`, `:238`) and on every rule text the curator writes
(`src/lib/memory/curation/apply.ts:332`).

### 1.3 Where a lesson goes and who reads it

- **Storage.** Rows live in the `role_memory` collection of `state.sqlite`
  (`src/lib/memory/roleStore.ts:85`), in four kinds of scope: the role in this
  project, the role in every project, the project, and the machine
  (`readableScopes`, `src/lib/memory/roleStore.ts:153`).
- **Write path.** `writeLessonAnswer` (`src/lib/memory/roleStore.ts:476-573`)
  handles every writer.
  - A rule with the same text merges into the older one
    (`src/lib/memory/roleConsolidate.ts:158-180`).
  - A scope is bounded at 15 000 code points (`src/lib/memory/roleTypes.ts:11`).
    The write path archives rules only when no curator is available
    (`src/lib/memory/roleConsolidate.ts:133-156`).
  - After each write, the publication gate's list of known values is refreshed
    (`src/lib/memory/roleStore.ts:571`).
- **Delivery.** At each engine start the readable scopes are rendered into the
  instructions (`learnedRulesSnapshot`, `src/lib/memory/roleStore.ts:252`;
  `src/lib/memory/roleRender.ts:45-60`), up to 120 000 bytes
  (`src/lib/memory/roleLaunch.ts:20`).
  - Only the rule text is rendered (`ruleLine`,
    `src/lib/memory/roleConsolidate.ts:80-82`). The why never reaches an agent
    (`src/lib/memory/roleRender.ts:176`).
  - `search_memory` returns the rule text only (`src/lib/memory/roleSearch.ts:14`).
  - A rule is active from each reader's next engine start.
- **Readers.**
  - Pipeline stages, through the selector the engine sets
    (`src/lib/memory/roleStage.ts:32-35`).
  - Seats, the maintainer and Legatus (`src/lib/agent/registry.ts:8999-9011`).
  - The operator's own root conversations while Delegatus memory is on
    (`src/lib/agent/registry.ts:9012-9024`).
  - Nothing sets a selector for a conversation started with `spawn_agent`
    outside a pipeline, so such a conversation starts without learned rules.
    It can find active rules with `search_memory`.
- **Outgoing text.** The words of a stored rule are withheld from outgoing text
  and replaced with `[learned rule]` (`src/lib/memory/roleStore.ts:1030`,
  `:1139`).

### 1.4 What the curator does

- A pass runs per project every six hours, or sooner under scope pressure
  (`src/lib/memory/roleTypes.ts:12-13`).
- The checklist is at `src/lib/memory/curation/brief.ts:10-16`:
  1. Task: archive narration as `task-specific` and transfer concrete defects
     with `problem`.
  2. Current: archive what is `stale`, `in-code` or `in-instructions`.
  3. Readers.
  4. Level.
  5. Duplicates: merge them.
  6. Contradictions.
  7. Readability and budget. Under budget it archives "fewest backing tasks,
     then fewest applications, then oldest unapplied guidance".
- The decision pass adopts reusable preferences from operator answers and
  reconciles them with equivalent active rules (`brief.ts:8`).
- The scope read returns each rule row, its why and source included, with
  `applied` and `misled` counts (`src/lib/memory/curation/read.ts:102-112`).
  Only stage answers record those counts (`src/lib/memory/roleStage.ts:75-84`).
- Backing tasks are counted from stage requests and the merges recorded on
  them (`src/lib/memory/roleStore.ts:686-737`), so an unasked lesson starts
  with none.

### 1.5 The gaps

| Requirement | Gap today |
| --- | --- |
| R2, R4 | A working way that names the script or file it uses is refused as a problem (1.2), and the refusal steers the writer to `problem` or `create_task`, where the working way is lost. |
| R4 | A rule that states the failure ("was failing", "The X rejects …") is refused with the same steer. The writer is never told that the failure belongs in `why`. |
| R1, R5 | Outside a pipeline, a role conversation can leave only corrections, and a spawned agent with no role can leave nothing (1.1). A stage can leave its lesson only as the closing answer. |
| R1 | The operator's own sessions leave nothing while the memory source is not yet chosen. |
| R2, R3 | The only always-visible prompt to record a lesson is working rule 13, about corrections. In Claude sessions the `leave_lesson` description is deferred: this stage's own session listed the tool by name only, with its description unloaded until a search loaded it. |
| R3 | An operator answer becomes a rule only through the curator's decision pass, which covers form answers and messages to Legatus. Answers given in chat to a seat or an agent are missed. |
| R7 | The curator's first check archives a rule that names a file or a failure as a defect or as narration, with no class for working lessons (`brief.ts:10`). |

## 2. `leave_lesson`: accepting a success-after-failure lesson

### 2.1 The shape stays a lesson

Decision D1 keeps the existing answer. A success-after-failure lesson is

```text
leave_lesson {
  lesson: {
    scope: "role" | "project" | "machine",   // narrowest true level, as today
    role?: <role id>,                          // with scope role only, as today
    rule:  <the way that works, as an instruction>,
    why:   <what was tried and how it failed, or the operator's answer in the writer's words>
  }
}
```

- The rule may name the way to avoid inside the instruction ("…, never as one
  text message"). Such rules pass today (2.5, P7 and P9).
- The failure story goes in `why`. It stays on the record for the curator and
  the operator's rules window, and no agent sees it (1.3).
- The MCP schema (`src/lib/mcp/server.ts:5091-5109`), the row shape, storage,
  rendering and delivery stay unchanged. There is no migration.

### 2.2 The refusal paths a success-after-failure lesson can meet today

| Path | Where | Effect on rule = what works, why = what failed | Change |
| --- | --- | --- | --- |
| Rule bounds and letters | `roleStage.ts:57-71`, `:94-95` | Applies as to every rule | None |
| Why bounds and letters | `roleStage.ts:113` | The why is checked for length only | None |
| Identifier in the rule, `LESSON_ABOUT_ONE_TASK` | `roleStage.ts:86-98` | A working way needs no commit, pull request, run or rule id | None |
| File name in the rule, `LESSON_IS_PROBLEM` | `roleProblems.ts:16-20`, `:27` | Refuses every working way that names its script or file | **Predicate change, 2.3** |
| Home path, `LESSON_IS_PROBLEM` | `roleProblems.ts:21`, `:27` | Refuses a rule with a private path | None |
| Defect phrasing, `LESSON_IS_PROBLEM` | `roleProblems.ts:22-27` | Refuses a rule that states the failure | **Message change, 2.4**: the failure belongs in why |
| Machine rule tied to this project, `LESSON_WRONG_LEVEL` | `roleProblems.ts:28-30` | Applies as to every rule | None |
| Seat and operator rewording of `LESSON_IS_PROBLEM` | `roleStage.ts:206`, `:243` | Steers to `create_task` only | **Message change, 2.4** |
| Stage before `stage_report`, `LESSON_NOT_REQUESTED` | `roleStage.ts:170`; `roleStore.ts:492` | A stage cannot record the lesson when it happens | **Admission change, 3.3** |
| Stage after its closing answer, `LESSON_LIMIT` | `roleStore.ts:493` | A second lesson is refused | **Admission change, 3.3** |
| Role conversation outside a pipeline without `correction` | `roleStage.ts:216`; `bindings.ts:3300` | Refused | **Admission change, 3.2** |
| Spawned agent with no role | `bindings.ts:3296-3304` | Refused | **Admission change, 3.2** |
| Operator root while the memory source is not chosen | `bindings.ts:3284`; `roleStage.ts:226` | Refused | **Admission change, 3.2** |
| Clean stage, `LESSON_CLEAN_STAGE` | `roleStage.ts:168` | Refused unless a correction | None (D2: reviewers write corrections only) |

### 2.3 The predicate change

Only the file-name part of `assertGenericRule` changes. A file that a rule
tells the reader to use is the instrument of an instruction. A rule that is a
statement about a file, or that points into one revision of it, stays a
problem.

Today (`src/lib/memory/roleProblems.ts:18-20`, `:27`):

```ts
const concreteFile = [...normalized.matchAll(file)].some(([, reference]) =>
  /[\\/]/u.test(reference!) || !/^(?:Node|Next)\.js$/u.test(reference!),
);
// …
if (concreteFile || home.test(normalized) || defect) throw new RoleMemoryRefusal("LESSON_IS_PROBLEM", …);
```

Proposed:

```ts
// A closed class of determiners and pronouns opens a statement about a subject.
const statement = /^(?:the|this|that|these|those|our|its|their|it|they|we|a|an|цей|ця|це|ці|наш[аеіи]?|этот|эта|это|эти)\s/iu.test(normalized);
const aboutFile = [...normalized.matchAll(file)].some(match => {
  const reference = match[1]!;
  if (!/[\\/]/u.test(reference) && /^(?:Node|Next)\.js$/u.test(reference)) return false;
  return statement                                                   // "The guard in x.ts refuses …"
    || normalized.replace(/^[\s`"'(]+/u, "").startsWith(reference)  // "x.ts drops …"
    || /^:\d/u.test(normalized.slice(match.index! + match[0].length)); // "x.ts:14", one revision's line
});
// …
if (aboutFile || home.test(normalized) || defect) throw new RoleMemoryRefusal("LESSON_IS_PROBLEM", …);
```

Everything else in the function stays as it is: the home path check, the
defect phrasing with its condition exemption, and the level check.

Why this form:

- The determiners and pronouns are a closed grammatical class. The list does
  not grow with new wording. A list of imperative verbs would.
- One function serves every path: the stage, seat and operator answers, their
  rewrites, and the curator's writes (`curation/apply.ts:332`). The curator can
  therefore rewrite or merge a working lesson that names a script.
- On 2026-10-06 the operator ruled that pattern detectors give hints and that
  nobody grows a deny-list. The narrower predicate admits some defect
  statements it used to refuse (2.5, G1). The curator's first check transfers
  those as problems within its cadence (`brief.ts:10`).
- It narrows the acceptance of the 2026-10-12 review (section 0), which kept
  every concrete file reference refused. The operator's requirement now asks
  for working ways, and those often are scripts.

Rejected alternatives:

- Extending the existing condition exemption (`roleProblems.ts:22-23`) to file
  names. Every rule would then need a "when …" clause before it could name its
  script ("Run heavy checks through `<script>`" stays refused).
- Dropping the file check entirely. Plain defect statements about one source
  file ("`<file>` drops the why …") would then be admitted too, with no
  steer to `problem`.
- A list of imperative verbs to recognise instructions. It grows with every
  new verb.

### 2.4 The refusal messages

A refusal today steers the writer to `problem` or `create_task`, where a
working way is lost. Each message gains one sentence that names the other way
out:

| Where | Today | Added sentence |
| --- | --- | --- |
| `roleProblems.ts:27` (stages, rewrites, curator) | "this names a concrete file or defect; answer problem {statement, evidence} for the project seat, or express the generic check without the project's fact" | "If an attempt failed and another way then worked, put the way that works in rule as an instruction, which may name the script or file it uses, and put what failed in why." |
| `roleStage.ts:206` (seat, Legatus) | "this names a defect: find or create its board task with create_task. …" | The same sentence. |
| `roleStage.ts:243` (operator) | "this names a defect: find or create its board task with create_task, or tell the operator in chat. …" | The same sentence. |
| The conversation path of 3.2 (new) | — | "A defect goes in your report to whoever launched you." plus the same sentence. |

The code stays `LESSON_IS_PROBLEM`, so existing callers and tests keep their
contract. Refusals still store nothing and leave a stage's closing request
open.

### 2.5 Examples

The guard at `src/lib/memory/roleProblems.ts:14-31` and the identifier check at
`src/lib/memory/roleStage.ts:86-92` were copied verbatim into a scratch script
beside the proposed predicate of 2.3 and run with Node at 2026-12-09 18:57 UTC.
The script imported nothing from the repository and touched no state. In the
table, `<script>` stands for a repository-relative script path and `<home path>`
for an absolute path under a home directory; the probe used real-shaped
values.

**Must pass** (rule = what works):

| Id | Rule | Level | Today | After |
| --- | --- | --- | --- | --- |
| P1 | Send long reports to the operator on Telegram as a document attachment. | machine | admitted | admitted |
| P2 | Run heavy checks through scripts/gate-slot.sh so they get their own memory scope. | project | `LESSON_IS_PROBLEM` | admitted |
| P3 | To run the privacy gate by hand, set both fingerprint variables before calling scripts/privacy-publication-gate.ts. | project | `LESSON_IS_PROBLEM` | admitted |
| P4 | When a Telegram document send is refused, copy the file to the handoff root and send it again. | machine | admitted | admitted |
| P5 | Run `bun scripts/local-gate.ts check-step types` for a standalone full type check. | project | `LESSON_IS_PROBLEM` | admitted |
| P6 | Give GNU timeout one numeric duration in seconds. | machine | admitted | admitted |
| P7 | Deploy with the exact-SHA tool and the full commit hash, never with a branch name. | machine | admitted | admitted |
| P8 | The operator's form in Ukrainian: "send a long report to the operator on Telegram as a document instead of text" | machine | admitted | admitted |
| P9 | Read installed versions from bun.lock rather than from package.json. | project | `LESSON_IS_PROBLEM` | admitted |
| P10 | Heavy browser drivers need scripts/gate-slot.sh and a short Chrome TMPDIR. | project | `LESSON_IS_PROBLEM` | admitted |
| P11 | Sending a long report as Telegram text failed; attaching it as a document works. | machine | admitted | admitted |
| P12 | Use scripts/gate-slot.sh --record with a fresh log path for a long check. | project | `LESSON_IS_PROBLEM` | admitted |
| P13 | Ask for a missing key through the secret request tool instead of reading key files. | machine | admitted | admitted |

**Must still be refused:**

| Id | Rule | Level | Today | After | Why it stays refused |
| --- | --- | --- | --- | --- | --- |
| R1 | src/lib/memory/roleRender.ts drops the why from the learned-rules block. | project | `LESSON_IS_PROBLEM` | `LESSON_IS_PROBLEM` | Opens with the file: a statement about it |
| R2 | The guard in src/lib/memory/roleProblems.ts refuses every file name. | project | `LESSON_IS_PROBLEM` | `LESSON_IS_PROBLEM` | Opens with a determiner |
| R3 | The publication gate rejects noreply trailers on squash merges. | project | `LESSON_IS_PROBLEM` | `LESSON_IS_PROBLEM` | Defect phrasing |
| R4 | Sending long reports as Telegram text was failing; attach them as a document instead. | machine | `LESSON_IS_PROBLEM` | `LESSON_IS_PROBLEM` | Defect phrasing. The new message moves the failure to why and keeps "Attach long reports …" as the rule |
| R5 | Deploy the approved commit `<short hash>` with the exact-SHA tool. | machine | `LESSON_ABOUT_ONE_TASK` | `LESSON_ABOUT_ONE_TASK` | Identifier: narration of one deploy |
| R6 | Read the bot token from `<home path>` before sending. | machine | `LESSON_IS_PROBLEM` | `LESSON_IS_PROBLEM` | Home path |
| R7 | Run heavy checks through scripts/gate-slot.sh in this repository. | machine | `LESSON_IS_PROBLEM` | `LESSON_WRONG_LEVEL` | The file is admitted; the level check now names the real fault |
| R8 | Before changing the guard, read src/lib/memory/roleProblems.ts:14 first. | project | `LESSON_IS_PROBLEM` | `LESSON_IS_PROBLEM` | A line number points into one revision |
| R9 | Finish pull request 4927 by rerunning the privacy check. | project | `LESSON_ABOUT_ONE_TASK` | `LESSON_ABOUT_ONE_TASK` | Identifier |
| R10 | The deploy script is broken when the state directory is missing. | project | `LESSON_IS_PROBLEM` | `LESSON_IS_PROBLEM` | Defect phrasing |
| R11 | Our pre-push hook uses scripts/local-gate.ts for every check. | project | `LESSON_IS_PROBLEM` | `LESSON_IS_PROBLEM` | Opens with a determiner |
| R12 | The Telegram document tool requires a file in the handoff root; copy it there first. | project | `LESSON_IS_PROBLEM` | `LESSON_IS_PROBLEM` | Defect phrasing. The new message leads to "Copy a file into the handoff root before sending it with the Telegram document tool." with the limitation in why |

**Admitted after the change, left to the curator:**

| Id | Rule | Level | Today | After |
| --- | --- | --- | --- | --- |
| G1 | Pre-push in scripts/local-gate.ts skips types for prose-only pushes. | project | `LESSON_IS_PROBLEM` | admitted |

G1 is a statement about a script that opens with a noun. The curator's
current check (5.2) archives it as `in-instructions` when the instruction files
already say it, or transfers it as a problem.

**The why.** Every why below passes today and after the change, because the
why gets length checks only (`roleStage.ts:113`):

- "One text message was refused above the bot's length limit; the document send then worked."
- "A plain test run hit the agent memory cap and was killed; the gate slot gave it its own scope."
- "The operator answered in a form that heavy gates run one at a time while they work."

### 2.6 The operator's Telegram example

A seat tried to send the operator a long report as one Telegram text message,
and the send was refused. Attaching the report as a document then worked. In
the same turn the seat calls:

```text
leave_lesson {
  lesson: {
    scope: "machine",
    rule: "Send a long report to the operator on Telegram as a document attachment, never as one text message.",
    why: "One text message was refused above the bot's length limit; the document send then worked."
  }
}
```

Every stage, seat, Legatus and operator session that reads machine rules starts
with the rule, and any agent finds it by searching for "Telegram".

Later the way stops working: documents above a size limit are refused, and a
download link works.

- A writer that may rewrite (a stage in its closing answer, a seat, Legatus,
  the operator's session) calls `rewrite` with the rule's id. The new rule names
  both ways with their conditions. The why says the document send was refused
  above its size limit and had worked before. The earlier text is kept as a
  version and can be restored (`versionedRule`, `src/lib/memory/roleStore.ts:419`, called from the rewrite path at `:512-546`).
- Any other writer leaves a new lesson. The curator merges the two or archives
  the older one as `contradicted` (5.1, checks 5 and 6).

The way that worked earlier, the way tried and the way that works now are all
on the record: the earlier rule text as a version, and the failures in the
why.

## 3. Who writes and when

### 3.1 Triggers

The writer detects the triggers itself. The server cannot see that an attempt
failed and a later one worked, and a server-side detector would be unreliable
and would nag (section 10).

- **T1, success after a failed attempt.** A new action failed at least once (a
  command, a tool call, a service request or a procedure). A different way then
  worked, and the same action will come back on other tasks.
- **T2, an operator answer.** The operator answered how something is done here,
  in chat, in a form or through a relay, and the answer will apply again.
  Decision D3: the agent that received the answer records the lesson in the
  same turn. When the answer corrects a misread, it is a `correction:true`
  lesson, as working rule 13 already requires.

These are not triggers:

- the same way that worked on the second try with nothing changed (a flaky
  run: report it);
- a failure caused by this task's own mistake;
- a defect this task fixed.

### 3.2 Admission after the change (decision D2)

The binding (`src/lib/mcp/bindings.ts:3271-3313`) resolves the caller in this
order:

| Order | Caller | Recorded source | Levels | Change |
| --- | --- | --- | --- | --- |
| 1 | Designated seat or Legatus (fresh authorized designation) | `seat` | role, project, machine; `rewrite` | None |
| 2 | A conversation with a recorded stage attempt of a role that reads rules | `stage` | role, project, machine; the closing answer as today | Unasked lessons, 3.3 |
| 3 | The operator's own root conversation, proved from the registry (`operatorMemory.ts:24-27`, `:45-50`) | `operator` | project, machine; `rewrite` | Admitted whenever lessons are on, in both positions where they are on (no source chosen, and Delegatus) |
| 4 | Any other registered conversation with a concrete project and memory not excluded: a role conversation outside a pipeline, or a spawned agent with no role | `conversation` | project, machine; role only for its own role | New |
| — | Clean conversations (a clean role, or a launch with clean memory, `eligibility.ts:29-31`), review-gate stages, the maintainer, the issue reporter, the curator | refused unless `correction:true` | — | None |
| — | No concrete project (`*` or unresolved), or an unregistered conversation | refused, `LESSON_NOT_AN_ATTEMPT` | — | None |
| — | Anyone while the engines' own memory is selected | refused, `LESSON_SWITCHED_OFF` | — | None |

- **Row 3, both positions.** While no memory source is chosen, the operator's
  sessions keep their engine memory and read no learned rules
  (`operatorMemory.ts:29-31`). Their lessons still reach every seat and stage.
  The proof stays the registry's operator-root record. A session the registry
  cannot prove as the operator's root falls to row 4.
- **Row 4.** `ConversationRuleSource.roleId` (`src/lib/memory/roleTypes.ts:91-97`)
  becomes `string | null`, so a spawned agent with no role can be recorded. A
  role-less writer at scope `role` is refused with `LESSON_WRONG_LEVEL`, as the
  operator path does (`roleStage.ts:232`). Such a conversation leaves `lesson`
  only: `none` and `problem` have no request to answer, and it reads no rules it
  could `rewrite`.
- **Team members.** The workspace fence (`src/lib/mcp/workspaceFence.ts:192`)
  already denies `rewrite` and machine-level lessons on every path. It needs no
  change.
- **No rate cap.** Seats already leave unasked lessons without one, and no
  record shows a flood. Section 10 keeps the cap as deferred.

### 3.3 Stage lessons and the closing request

Today a stage leaves a lesson only as its closing answer after `stage_report`.
Under D2 a stage may leave one whenever it happens:

- An open, unanswered request: a `lesson` answers it, as today.
- No request yet (before `stage_report`), or a request already answered: a
  `lesson` is stored as an unasked lesson with the stage source
  (`StageRuleSource` with `taskId`, as corrections record it at
  `roleStage.ts:157-160`). The request is neither created nor consumed.
  `none`, `rewrite` and `problem` keep today's refusals there
  (`LESSON_NOT_REQUESTED`, `LESSON_LIMIT`).
- `applied` and `misled` stay with the closing answer.
- The write goes through the path corrections use today
  (`leaveCorrectionLessons`, `src/lib/memory/roleStore.ts:459-462`), generalized
  to take `correction` as optional.

An agent that leaves a working lesson before `stage_report` then gets the
closing request and usually answers `none`. When it repeats the same text, the
store merges it into the earlier rule (`roleConsolidate.ts:158-180`).

### 3.4 Prompting without nagging

Each reader gets one sentence where it already looks. The design adds no
reminder, wake item, hook on tool errors, per-turn nudge, or check that a
lesson "should" have been left. Leaving one is never required.

| Surface | Reaches | Change |
| --- | --- | --- |
| MCP server instructions (`VIEWER_MCP_BASE_INSTRUCTIONS`, `src/lib/mcp/server.ts:5702`) | Every conversation connected to Delegatus; the project treats them as read by every agent (`docs/design/agent-prompt-contract.md:165`). It is the only surface that reaches spawned agents outside pipelines | One sentence: when a new action failed and another way then worked, or the operator told you how a thing is done here, and it will come back, call `leave_lesson` with `lesson` that turn: the way that works in `rule`, what failed or the answer in `why`; clean roles leave corrections only. |
| `leave_lesson` description (`src/lib/mcp/server.ts:4367-4377`) | Agents that load the tool | T1 and T2 in one sentence each; the admission of 3.2 and 3.3; `:4376` changes "Concrete file paths and broken facts are steered to problem" into "A statement of what is broken goes to problem; a way that works may name the script or file it uses." |
| Stage pointer (`src/lib/memory/roleRender.ts:12`), seat pointer (`:15`), operator pointer (`:21`) | Readers of learned rules | One sentence: a working way found after a failed attempt, or an operator answer that will apply again, goes into `leave_lesson` at once and leaves the closing request alone. |
| Closing request (`src/lib/memory/roleRender.ts:160-167`) | Stages after `stage_report` | `:166` gets the same rewording as `:4376`. |

Working rules (`src/lib/roles/defaults.ts:41-86`) stay unchanged: they also
reach clean roles, which leave corrections only. The project instructions
forbid tests that check prompts for phrases, so these sentences get no tests of
their own; their behaviour is tested through the tool (section 7).

## 4. Storage and delivery

Nothing changes. A lesson from any writer is a row in `role_memory` with its
source, active at once, and rendered as its rule line at each reader's next
engine start (1.3). Spawned agents outside pipelines start without learned
rules and find them with `search_memory`, which returns rule text only.

Legatus's project level is `project:legatus:<install>`, which only Legatus
reads. A Legatus lesson that every agent needs belongs at the machine level.

## 5. Curator rules (decision D4)

The curator recognises a working lesson by its content. No row field marks
it (D1). The scope read already returns the why and the source of each rule
(1.4).

### 5.1 Changes to the checklist

`src/lib/memory/curation/brief.ts:10-16`:

| Check | Change |
| --- | --- |
| 1, Task | A working lesson tells how a recurring action is done here; its why records the attempt that failed first or the operator's answer. Keep it. The file, script, tool, service or failure it names is its content: never transfer it as a problem or archive it as `task-specific` for naming one. Archive it as `task-specific` only when the action itself belongs to one task. |
| 2, Current | For a working lesson, verify that the repository files, scripts and commands it names still exist and that the instruction files do not now require another way. Age alone never makes a lesson stale. A `misled` mark is a reason to check, and archives nothing alone. |
| 5, Duplicates | Working lessons for one action at one level are one class. Merge them, keeping every working way with its condition; keep in why the attempt a reader would otherwise retry. |
| 6, Contradictions | When two working lessons for one action disagree, keep the newer one when its why records that the older way failed, and archive the older as `contradicted` against it. |
| 7, Budget | The order becomes: first rules without a confirmation that are not working lessons; then working lessons without a confirmation; then the rest by fewest backing tasks, fewest applications and oldest unapplied guidance. A confirmation is an `applied` mark, a second backing task, a merge from another writer, or the operator's keep, acceptance or correction. Rewrite the name of a person, account or host in a lesson into its kind. |

Operator-kept, operator-accepted and pending corrections keep their existing
protection (`brief.ts:29`; `roleConsolidate.ts:120-124`).

What counts as excess: narration, duplicates of one action, stale lessons,
lessons already required by instruction files or enforced by code, and, on
overflow, unconfirmed general rules before unconfirmed working lessons.

### 5.2 How staleness is detected

| Signal | Where it comes from | Curator action |
| --- | --- | --- |
| A rewrite of the rule | 2.6; the old text is kept as a version | None: the active row carries the new way |
| A later lesson for the same action with a different way | Check 6 | Keep the newer one when its why records the older way's failure; archive the older as `contradicted` |
| A `misled` mark from a stage that received the rule | `roleStage.ts:75-84`; counted in the scope read | Re-check the way; archive as `stale` with what changed only when the check confirms it |
| A repository file, script, command or tool named in the rule no longer exists | Check 2 | `stale`, with what changed |
| Instruction files now require a different way | Check 2 | `in-instructions` with the file, or `contradicted` against the kept rule |
| The defect behind a workaround was fixed | Check 2 reads the code | `stale` |
| No `applied` mark for a long time | `lastAppliedAt` in the retention evidence (`roleConsolidate.ts:126-129`) | Orders the budget only; never archives alone |

Lessons about outside services (Telegram, a mailbox, a remote host) cannot be
checked against the repository. They leave only for a rewrite or a later lesson
that records the failure, a `misled` mark that a check confirms, or the
operator's deletion in the rules window.

### 5.3 The emergency budget path

When no curator is available and a scope exceeds 125% of its bound, the write
path archives by fewest backing tasks, then fewest applications, then oldest
(`roleConsolidate.ts:133-156`). That order already takes unconfirmed rules
first. It cannot tell a working lesson from another rule, because no field
marks one (D1). It stays unchanged; section 9 lists the consequence.

### 5.4 Operator answers (decision D3)

The decision pass keeps its sources: operator form answers and operator
messages to Legatus (`decisionEvidence.ts:41-80`). An answer given in chat to a
seat or an agent is recorded by that agent (3.1, T2). When both paths record
the same preference, the decision pass reconciles it with the equivalent active
rule (`brief.ts:8`), and duplicates of one action merge (5.1, check 5).

## 6. Privacy and public-repository rules (decision D5)

- **Lessons stay on this machine.** Learned rules live only in local state and
  never enter the repository, a commit, a pull request, an issue or a task.
  Their words are withheld from outgoing text (1.3). Each write refreshes the
  publication gate's known values (`src/lib/memory/roleStore.ts:571`), so the
  gate refuses a push that contains one.
- **Write-time refusals stay as they are.** Identifiers in the rule
  (`LESSON_ABOUT_ONE_TASK`) and home paths (`LESSON_IS_PROBLEM`) are refused.
  Credentials, email addresses and the other detector classes give hints
  stored on the row and shown in the rules window (`roleStore.ts:296-302`).
  Decision D5 kept these as hints.
- **The why.** It gets no structural check (1.2) and stays local like the rule.
  The tool description keeps asking writers to put no names of people,
  accounts, emails, tokens, ids or absolute paths in either field
  (`server.ts:4372`, `roleRender.ts:177`).
- **Identities.** A lesson names people, accounts and hosts by their kind: "the
  operator's personal Telegram account", "the remote gate runner", "account
  A". The curator rewrites any remaining name into its kind (5.1, check 7).
- **Secrets.** A lesson says where a secret lives and how to obtain it (the
  secret request tool, an environment variable's name, a key file named by its
  kind) and never contains the value.
- **Public swarm pack.** Promotion stays an explicit operator step
  (`brief.ts:29`).
- **Team workspaces.** Members leave project-level lessons only (3.2).
- **Public text.** This document, and any pull request or issue about this
  work, describe lessons by their kind and never paste a stored rule.

## 7. Implementation slices

Slice 1 comes first. It alone lets every writer admitted today record a
success-after-failure lesson in the shape the operator chose.

| Slice | Files | Tests (run by explicit path, isolated state) | Size | Order |
| --- | --- | --- | --- | --- |
| **1. Predicate and steering messages** | `src/lib/memory/roleProblems.ts:16-27` (2.3, 2.4); `src/lib/memory/roleStage.ts:206`, `:243` (2.4); `src/lib/memory/roleRender.ts:166` and `src/lib/mcp/server.ts:4376` (the problem sentence, 3.4) | `src/lib/memory/roleProblems.test.ts`: every row of 2.5 with its outcome, plus a rewrite that names a script. `src/lib/mcp/leaveLessonSeat.test.ts`: a seat lesson naming a script is stored through the tool, and R4 returns the new message | S: about 20 lines of product code, 60 of tests | First |
| **2. Who may write (D2)** | `src/lib/memory/roleStage.ts:142-186` (unasked stage lesson, 3.3), `:214-221` (conversation path, 3.2 row 4), `:226` (operator in both positions); `src/lib/memory/roleStore.ts:459-462` (unasked writer with optional correction); `src/lib/memory/roleTypes.ts:91-97` (`roleId: string \| null`); `src/lib/mcp/bindings.ts:3283-3304` (operator proof without the Delegatus-only gate; fallback admits registered conversations) | `src/lib/mcp/leaveLesson.test.ts`: the expectation at `:163` changes from `LESSON_NOT_REQUESTED` to stored; new cases in 7.2. `src/lib/mcp/leaveLessonOperator.test.ts`: operator root while no source is chosen. `src/lib/mcp/workspaceFence.test.ts`: a team member's machine lesson from a spawned agent is still denied | M: about 100 lines of product code, 150 of tests | After 1 |
| **3. Prompting (D3)** | `src/lib/mcp/server.ts:5702` (one sentence), `:4367-4377` (description); `src/lib/memory/roleRender.ts:12`, `:15`, `:21`, `:160-167` | No new tests (prompt phrases are not tested here). The touched test files that render these strings must still pass | S: about 10 lines | After 2, since the sentences promise its admission |
| **4. Curator (D4)** | `src/lib/memory/curation/brief.ts:10-16` (5.1) | `src/lib/memory/curation/curator.eval.test.ts`: fixture cases run only with `LLV_CURATOR_EVAL=1` (7.2, item 10) | S text, M fixture (about 80 lines) | After 1, because curator writes pass through the same predicate (`curation/apply.ts:332`) |

Slices 1–3 fit one build lane; slice 4 can run as a second lane after slice 1
merges.

### 7.1 Shared paths to check

- Every caller of `assertGenericRule`: `roleStage.ts:115`, `:120`, `:175`,
  `:201`, `:238`, and `curation/apply.ts:332`. The predicate change reaches
  all of them on purpose.
- Every writer through `writeLessonAnswer` (`roleStore.ts:476-573`): stage,
  seat, operator, correction and the new unasked and conversation writers.
- Readers of `source.roleId`: `roleStore.ts:484-485` (a role scope needs a
  role, refused earlier for a role-less writer), `:681`, `:806` (the row view,
  which already maps origin `conversation`).
- The tool allowlists (`toolAllowlist.ts:262`, `:277`, `:304`) stay as they
  are: the maintainer, issue reporter and curator keep corrections only.
- The egress matcher and the publication gate's known values: more writers
  produce more rows, and nothing else changes.

### 7.2 Acceptance

Every check runs with isolated `HOME`, XDG directories, `TMPDIR` and
`LLV_STATE_DIR`, and with the Viewer control URL on a closed port. Every case
goes through the tool:

1. Each "must pass" rule of 2.5 is stored by a seat and by a stage's closing
   answer. Each "must still be refused" rule returns its code and stores
   nothing, and a stage's request stays open.
2. A curator apply that rewrites a working lesson naming a script is accepted.
3. A stage lesson before `stage_report` is stored without a request. The
   following `stage_report` asks for the lesson, and `none` closes it.
4. After a closing answer, a further `lesson` is stored and the request stays
   answered; `none` is still refused with `LESSON_LIMIT`.
5. A spawned agent with no role and a concrete project leaves a machine lesson.
   The next seat start and the next stage start carry its rule line, and
   `search_memory` returns it at once.
6. A role conversation outside a pipeline leaves a lesson at its own role.
7. A reviewer conversation outside a pipeline is refused without
   `correction`, and its correction is stored.
8. The operator's root session leaves a project lesson while no memory source
   is chosen. With the engines' memory selected, every writer gets
   `LESSON_SWITCHED_OFF`.
9. A team member's machine-level lesson is denied; an unregistered conversation
   and a conversation with project `*` are refused with `LESSON_NOT_AN_ATTEMPT`.
10. A curator evaluation fixture beside `curation/curator.eval.test.ts` yields:
    a working lesson naming a script is kept; a narration lesson is archived as
    `task-specific`; two working lessons for one action are merged; a lesson
    naming a removed script is archived as `stale`; under budget, an
    unconfirmed general rule is archived before an unconfirmed working lesson.

## 8. Validation against the requirement

| Item | Met by |
| --- | --- |
| R1 Legatus, seats, agents where possible | 3.2 rows 1–4; spawned agents outside pipelines write and find lessons with `search_memory` |
| R2 Success after a failed attempt | T1 (3.1); the predicate (2.3) admits the working way; 3.3 lets a stage record it when it happens |
| R3 Operator answer | T2 (3.1) and D3; the decision pass stays as the net (5.4) |
| R4 "Tried X, it failed; Y works" | `rule` holds Y as an instruction, which may say what to avoid; `why` holds X and its failure (2.1) |
| R5 Inside and outside pipelines | 3.2, including the operator's sessions in both positions where lessons are on |
| R6 The Telegram example, with the way that worked earlier | 2.6 |
| R7 The curator removes excess, keeps working facts | 5.1–5.3 |
| Spec (1) leave_lesson changes; narration, identities and secrets | 2.2–2.5; section 6 |
| Spec (2) Triggers inside and outside, prompting without nagging | 3.1–3.4 |
| Spec (3) Keep, merge, prune, staleness | 5.1, 5.2 |
| Spec (4) Privacy and public-repository rules | 6 |
| Spec (5) Operator decisions | 11 |
| Spec: cite current behaviour | 1.1–1.4, 2.2 |

## 9. Risks

- **Noise.** More writers leave more lessons about one-off episodes. The
  identifier check stops the obvious ones, and the curator archives the rest as
  `task-specific` within its cadence.
- **Defect statements admitted.** The narrower predicate admits statements
  like G1 (2.5). The curator transfers them as problems or archives them.
- **The failure is invisible to agents.** Under D1 the tried way lives in
  `why`, which no agent reads, so an agent can retry it. A writer who wants
  readers to avoid it says so in the instruction ("never as one text
  message"), which passes (P7, P9).
- **Overflow without a curator.** The emergency path (5.3) cannot favour
  working lessons, and unasked lessons start with no backing task. It acts only
  above 125% of a scope's bound while curation is unavailable.
- **Engines that hide server instructions.** This stage saw the MCP server
  instructions in a Claude session. Whether every Codex session shows them was
  not checked here. The learned-rules pointers (3.4) reach every reader of
  rules on both engines regardless; slice 3's reviewer checks the Codex
  surface with the real runner.
- **A wrong lesson spreads.** A lesson is active at once, as today. A `misled`
  mark, a rewrite, a curator check or the operator's deletion removes it.

## 10. Deferred: not currently justified

Kept from the first revision, adapted where the operator's answers changed
them:

- **The three-part `fact` answer** (`goal`, `works`, `failed`, joined into one
  stored line), the row field `form: "fact"`, the `replaces` argument, and the
  curator's handling of that field. The operator chose an ordinary lesson (D1).
- **A write-time refusal of credentials and email addresses**, or holding such
  a lesson archived for the operator. The operator kept detectors as hints (D5).
- **A separate allowance per scope for working lessons.** Not chosen (D4).
- **Widening the curator's decision evidence to answers given to every seat.**
  Not chosen (D3).
- **A row marker that lets the emergency budget path favour working lessons**
  (5.3). It would bring back a new shape, which D1 excludes.
- **Learned rules at start for agents spawned outside pipelines.** They write
  lessons and find them with `search_memory`. Injecting the four-level block
  into every spawn changes the context of every delegated agent, and the
  requirement asks for recording in those sessions only.
- **Unasked lessons from the maintainer.** The maintainer writes no lessons for
  the reasons in `docs/design/orchestrator-role-memory.md` (2.8 there). Its
  `left:` and `attention:` lines reach the seat, which leaves the lesson.
- **Unasked lessons from clean roles.** The operator's "the reviewer is always
  clean" decision (`eligibility.ts:9-11`) and D2 keep them to corrections.
- **Unasked `rewrite` for stages and for conversations outside pipelines.** A
  later lesson plus the curator's checks 5 and 6 replace an outdated way.
- **Server-side detection of failure followed by success** (for example from
  tool errors in transcripts) to prompt the agent. It would be unreliable and
  would nag.
- **A per-conversation cap on unasked lessons.** Add one when a record shows a
  flood.
- **Automatic supersession of an older lesson for the same action.** Two
  lessons for one action can be complementary, so the curator merges them.
- **`applied` and `misled` marks from seats, operator sessions and
  conversations.** They correct a lesson with a rewrite or a later lesson.
- **A separate "Working facts" heading** in the learned-rules block, a label in
  the rules window, or a separate store.
- **Showing a rule's why through `search_memory`.** The operator placed the
  tried way where agents do not see it.
- **Re-check marks on machine lessons** that an install transfer carries to
  another machine.
- **A list of imperative verbs** to recognise instructions in the guard (2.3).

## 11. Operator decisions

The first revision of this document asked five questions. The operator
answered them in a form on 2026-12-09; this revision follows the answers. No
decision remains open.

| Id | Question | Options offered (recommendation first) | Answer | Effect on the design |
| --- | --- | --- | --- | --- |
| D1 | What a working fact looks like | A. A new `fact` answer with goal, what works and what failed, joined into one line. B. Free text "tried X, it failed; Y works" marked as a fact. C. Nothing new: the working way is the rule and the failed attempt stays in why | **C**, against the recommendation | Section 2: an ordinary lesson, a narrower file predicate (2.3) and steering messages (2.4); the fact shape is deferred (10) |
| D2 | Who may leave lessons unasked | A. Every conversation with a concrete project: stages at any time, seats, Legatus, conversations outside pipelines, the operator's own sessions; clean roles and review gates corrections only. B. Only seats, Legatus, the operator's sessions and stages. C. As A, plus clean roles at project and machine level | **A** | 3.2, 3.3 |
| D3 | Operator answers | A. The agent that received the answer records the lesson in the same turn; the curator keeps harvesting forms and messages to Legatus. B. Only the curator, with its evidence widened to every seat. C. Both | **A** | 3.1 (T2), 3.4, 5.4 |
| D4 | How the curator keeps working lessons within the scope limit | A. A lesson stays until evidence shows it stale, superseded, duplicated or contradicted; on overflow, rules without confirmations leave first. B. The same checks and budget order as any rule. C. A separate allowance per scope | **A** | 5.1 (checks 2 and 7), 5.2, 5.3 |
| D5 | Secrets and email addresses at write time | A. Refuse when the existing detector matches. B. Store such a lesson archived for the operator. C. Hints only, as today | **C** | Section 6: no new refusal |
