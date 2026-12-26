# Relay hands an owner's decision to the seat that owns it

## As built, 26 December 2026

The branch was brought onto a main that had gained guest handoffs (#4617),
linked seats, preserved service error codes, replied-to messages fetched by id
and one repair of a malformed completion. The sections after this one record
the November diagnosis and design; where they differ, this section holds.

- **Records.** `resolveOwnerPublications` (`ownerPublications.ts`) runs at
  admission and its result is frozen on the turn. Each record carries `pr`;
  `link`, the item's Delegatus page while it has no pull request; and
  `checked_revision`, the commit a review of its lane judged. A list is at most
  6 records and 3 KB. The report the owner replied to directly gets a record as
  well, because `bridge_report` does not name its pull request.
- **Senders.** Main records a clone's message under the clone's route id. A
  published reference that names its sender admits only that sender's receipt.
  An older reference must match exactly one stored sender.
- **One reference resolver.** `src/lib/forge/publicationReference.ts` answers for
  forms, reports and records. A form belongs to the lane that published it, then
  to the pull request its text names, then to its task. A report names its lane,
  task or pull request in its text or its outcome key. Among several pull
  requests only a single open one is named; any other choice would be a guess.
  A revision comes only from a stage that judges: a review loop, a reviewer or a
  visual critic. A report carries one only when it asks something.
  The revision appears beside a pull request only when that is the lane's own:
  the one it delivers to, else the only one its links leave. A pull request
  address counts only in the project's repository, under its current or a former
  name; `#N` and `PR N` mean this project's numbers.
- **A retried form keeps its first message.** The journal refuses a retried key
  whose message changed, so the form's receipt stores the pull request and
  revision its first attempt named until the send settles. A resend after a rate
  limit uses them even when the task has gained a pull request or a review since.
  Readers of the receipt do not get this field.
- **Visible references.** A decision form goes only to the paired owner's private
  chat. It shows "PR #N" with its link and the checked revision; without a pull
  request its own page link is the reference. A report in the owner's own
  private chat gets the same line. A report in any other chat carries no link and
  no id: a reply to it is resolved on this machine. A clone send cannot disable
  link previews, so Telegram may preview the link in the owner's private chat.
- **Handoff.** `send_message_to_orchestrator` quotes only the records of the
  receiving project, all built from the one captured turn. A seat on this
  machine also gets the exact `dismiss_attention` target of an open form. A
  linked seat gets the references alone, because the form waits on this machine.
- **Instructions.** One rule covers every kind of item, and main's seat choice
  step picks the project. The rule is short because the prompt shares its byte
  budget with the chat history.
- **Dropped as redundant.** Main's own parsing of a form reply, its explicit
  forward route and its reply chain replace this branch's copies.

## Requirement

On 30 November 2026 the installation owner corrected the relay through the
seat of another project on the same installation (called project B here). A
decision the owner gives the relay can belong to a seat's task, form or pull
request. The relay itself must recognise that and pass the decision to the seat
so the seat can remove its form. The owner asked for a fix at the cause. The
lane's pinned specification, written the same day, sets five outcomes:

1. the relay agent receives server-resolved records of the Delegatus forms and
   reports a thread refers to;
2. its instructions make it forward any such owner decision verbatim to the
   owning project's seat in the same turn, then confirm to the owner;
3. the receiving seat can settle or withdraw the matching form;
4. only a verified owner-tier relay forwards with operator authority;
5. behaviour tests cover these cases.

The specification also absorbs a same-day request from project B's audit: give
each Delegatus publication a canonical PR, task, review and revision reference.
A bridge report may be read in a public group, so its reference stays
server-side. Source: the lane's pinned specification and project B's seat
message to this project's seat, 30 November 2026, about 06:30 UTC.

## What happened

Sources: the relay request ledger, the relay agent's transcript and project
B's lane brief, all read on 30 November 2026 between 06:35 and 06:45 UTC.

- 00:24 UTC: project B's seat published a decision form with no task to the
  owner's private chat. The form carried its title, its `#proto-<review id>`
  line, the project name, one question and a Delegatus link. It did not name
  the PR.
- 05:35: the owner replied to that form with a question. No request reached
  this relay. The ledger has no claim between 05:31 and 05:38. The paired chat
  service answered with its own assistant, which said it could not check.
- 05:38 and 05:43: two owner requests reached the relay's owner agent in one
  chained session. The 05:43 request asked for the fallback model and its price
  to be checked and then proposed keeping only the primary provider. The agent
  ran the check and agreed with that option. It then asked the owner whether to
  apply the option to project B's pull request. The 05:43 turn used the
  context-file prompt. The agent never called `send_message_to_orchestrator`.
- No later request reached this relay before 06:43. At 06:17 the owner commented
  on project B's next form that they had already answered through the relay.

The decision existed inside the 05:43 turn. The agent had the form in its
conversation and had found the PR itself. Two gaps on this side let the decision
stop there:

1. **Context.** No server record ties a message in a thread to its form, seat or
   PR. `resolveOwnerReplyContext` follows two hops.
   `resolveOwnerOutboundContext` returns nothing when the replied-to message is
   an answer the service delivered. `bridge_report` covers only a direct reply
   to a report.
2. **Instructions.** The rule is "For project work, call
   send_message_to_orchestrator". The agent read it as covering requests for
   work. It treated a choice on another seat's open question as conversation and
   asked the owner again.

The 05:35 routing miss belongs to the paired service's relay-or-direct gate. The
service is fixing that gate in its own lane.

## Current code (main at `f865d3fb22`)

### Where the relay request is built

- `runClaimedRequest` (`src/lib/externalRelay/runner.ts`) detects the owner. It
  first tries the deterministic form answer: `ownerPrototype` (:772) calls
  `matchPrototypeAnswer`, which hands off to `runPrototypeAnswer`. Then it
  resolves the owner context once, at admission (:910–919), with
  `resolveOwnerOutboundContext` and `resolveOwnerBridgeContext`. It freezes that
  context on the run's `ownerTurn` (`context`, `bridgeReport`, :960–975).
  Recovery restores it (:910–912).
- Owner turns that arrive as guest deliveries or run on Cloud first go through
  the intent classifier `ownerHandoffIntentPrompt` (:150). It reads the reply
  chain from `ownerReplyChain` (:135, up to 12 hops).
- `src/lib/externalRelay/ownerRun.ts` assembles the prompt:
  - `ownerRunPromptText` (:229) builds a first turn;
  - `ownerContinuationPromptText` (:343) builds a chained turn;
  - when the prompt is too large, `boundedOwnerPrompt` (:111, fallback at
    :166–181) keeps only `<owner_request>` inline and moves the framing to a
    context file.

### How forms and reports are recorded, and how to index them by message

A Delegatus publication in a relay chat already has three receipts. Each one is
keyed by the message:

| Receipt | Key | Holds |
| --- | --- | --- |
| `relay_published_references` (`publishedReferences.ts`, state.sqlite) | relay API base, target, the service's message key (the conversation row id) | chat id, Telegram message id, topic |
| `relay_outbound` (`src/lib/telegram/bot/outbound.ts:12–18, :96`, bot.sqlite) | bot id, chat id, message id | origin (`review` for forms, `agent` for reports), `sendKey`, sending conversation, publication target, text |
| Form round or bridge report | round id; report id | Round: project, task (null for a seat form), `source` (conversation, pipeline, stage), decision, `telegramPost` with its state only and no message ids (`prototypeReview/types.ts:147`). Report: project, origin seat, server-derived `cards`, `telegram.chat` and `messageIds` (`bridge/types.ts:168–254`). |

A form is sent under `sendKey` `review:<round id>`, or
`review:<round id>:resend:<key>` for a resend (`telegram/bot/service.ts:1381`,
`prototypeReview/http.ts:87`). `resolveOwnerBridgeContext`
(`ownerBridgeContext.ts:37`) finds a report by its chat and message ids.
`taskWorkLinks` (`forge/resolve.ts:98`) returns a task's PR links from the forge
cache without network calls. A pipeline's `lastPassedCommit` is its head.

The specification's index therefore exists as a chain of keyed reads:

1. message key → published reference
2. → outbound row
3. → form round or report
4. → task and pipeline
5. → PR and head

Today only `resolveOwnerBridgeContext` joins any of it, and only for a report
that is the direct parent.

Visible references today:

- **Forms** show a reference line, the project name and a link carrying the
  review id and task id (`telegramPost.ts:207–260`). They go only to the paired
  owner's private chat (`service.ts:1333`).
- **Reports** carry no URLs or ids, by contract
  (`docs/design/orchestrator-reports.md`).

### What the relay agent's instructions say now

- Owner closing rules (`ownerRun.ts:270`, :310): "For project work, call Viewer
  send_message_to_orchestrator before replying … Use the named or paired
  project. Confirm the recipient in one short line." The rules also say "Carry
  the owner's request through to a concrete outcome", followed by board and
  pipeline rules.
- `bridge_report` note (:243, :355): when the owner's request concerns the
  report, forward the owner's words verbatim to the report's source seat.
- The `owner_reply_context` and `local_outbound_context` notes give the agent
  data for interpreting the request, with no authority of their own.
- The tool description (`src/lib/mcp/server.ts:4299`) states the authority
  model.

No rule covers a decision about another seat's form, task or PR. No rule says
the agent must not ask that seat's question again itself.

### The handoff that exists

- **#2759.** Owner relay handoffs quote the report the owner is approving.
- **#4315.** A live owner-tier relay conversation can call
  `send_message_to_orchestrator`.
  - `bindOrchestratorSendCore` (`mcp/bindings.ts:8780`) builds the payload with
    `ownerRelayHandoff` (`ownerAuthority.ts:203`). The payload holds:
    - the owner's request, quoted by the server from the frozen turn;
    - the quoted report;
    - the agent's own text, under "Relay context";
    - origin `{kind: "agent", role: "owner-relay"}`.
  - The recipient is the designated seat of `project`, or of the target's
    paired project.
  - A report approval stays bound to the report's source seat
    (`ownerRelayTargetMatches`, :227).
  - The result is recorded on the turn.
- **#4617 (merged since).** Covers owner handoffs from guest deliveries:
  - an explicit "forward to Delegatus" route;
  - classifier text rewritten for reply chains;
  - a restricted handoff prompt;
  - an owner reply built from the handoff receipt.

  It edits `ownerRun.ts`, `runner.ts`, `ownerAuthority.ts`, `testRelay.ts` and
  `ownerRelay.test.ts`.

### How a seat settles a form from a forwarded decision

- **Withdraw.** The seat calls `dismiss_attention` with target
  `{kind: "prototype", taskId | null, reviewId}` and a one-line reason
  (`mcp/bindings.ts:8427–8445`, `docs/design/form-withdrawal.md`). The project
  comes from the stored round, and `permitAttentionDismissal` admits only that
  project's seat. Withdrawal keeps the question in history and removes the form
  from Waiting.
- **Record an answer.** `decidePrototype` admits:
  - the operator or a member, through the web or a Telegram reply;
  - a seat, only during an autonomy episode (`seat_tick_settings`
    `autonomyDecision`, `bindings.ts:5530–5570`, `decision.ts:266`);
  - Legatus.

The owner asked for the form to be removed, and withdrawal does that today. No
server gap blocks outcome 3.

### Authority checks

- **Owner tier.** Requires the service's verified `is_owner` and a paired-owner
  entry on an enabled target (`ownerTierFor`, `currentRunEntry`).
- **Viewer tools.** Bound to a live owner turn whose process identity matches
  (`conversationRelayAuthority`, `ownerAuthority.ts:161`). `ownerRelayAuthorized`
  checks again at every send.
- **Owner words.** The quoted words come from the frozen turn, never from MCP
  input.
- **Trusted requesters.** Requester tier: their own project only, until their
  lease deadline (`entryAllowsProject`).
- **Guest deliveries.** No Viewer tools unless the author is the verified owner
  and the classifier chose a handoff (`verifiedGuestHandoff`).
- **Members, workers and stages.** Refused (`ownerRelay.test.ts:659`).

### Behaviour fixtures that exist

- `src/lib/orchestrator/ownerRelay.test.ts:580`: a runner-driven report
  approval with a scripted agent (`observe` port). The test writes real
  receipts (`recordPublishedRelayReference`, a report and its Telegram copy). It
  then asserts the frozen context, the recipient, one delivery and the reply.
  The cases at :659 cannot gain authority.
- `ownerPrivateLoop.test.ts`, `runner.test.ts` and
  `prototypeReview/telegramAnswer.test.ts` cover direct replies to a form.
- `testRelay.ts` supplies the test relay server and the classifier fixtures.
- Model judgment is tested only on request: `curator.eval.test.ts:14` runs when
  `LLV_CURATOR_EVAL=1`.
- No existing test asserts the owner prompt text or a decision staying
  unforwarded. None needs updating for the defect. The tests at :564 and :580
  must pass unchanged.

## Design: the smallest change set

### S1. Resolve publication records at admission

Add `resolveOwnerPublications(request, owner, relay)` in
`src/lib/externalRelay/ownerPublications.ts`. Call it beside
`resolveOwnerBridgeContext` (`runner.ts:918`) under the same conditions:
owner tier, not a form answer, not a requester, not recovery. It runs under one
asynchronous deadline of 5 s. Any failure gives `null`, as that site's catch
does today.

- **Candidates (at most 12).**
  - First, the owner message's reply chain from `ownerReplyChain`. This includes
    the last hop's `reply_to` id even when that row is missing from the
    delivered conversation.
  - Then the conversation's rows written by the assistant, newest first.
- **Admission for each candidate.** Both of these must exist:
  - a `relay_published_references` row for this API base and target;
  - a `relay_outbound` row for that chat and message whose publication target
    is this relay, target and owner (`samePublicationTarget`). This is a new
    one-row read by primary key in `outbound.ts`: read-only, the same lock
    admission, no text returned.

  Text is never parsed. A `#proto` line typed by anyone resolves nothing.
- **Classification.**
  - An outbound row with origin `review` and `sendKey` matching
    `review:pr_<32 hex>` maps to a form round. Seat rounds are looked up by id.
    Task rounds come from one task-list read, shared with `ownerPrototype`.
  - A report is matched by chat and message id, as `resolveOwnerBridgeContext`
    does, with one log read per request.
- **Record.** At most 6 records and 3 KB in total. Fields:
  - `message_id`;
  - `relation`: `replied_to`, `reply_chain` or `thread`;
  - `kind`: `decision_form` or `bridge_report`;
  - `project`: key and display name;
  - `task_id`;
  - `review_id` or `report_id`;
  - `state`: for a form, open, answered or withdrawn; for a report, its class;
  - `source_seat`;
  - `pipeline_id`: the round's source pipeline;
  - `pr`: `number`, `url` and `state`, from `taskWorkLinks` over the round's
    task, the report's cards or the source pipeline;
  - `link` and `checked_revision`, described in "As built".
- **Reads.** Tasks and pipelines are read by id, and only the ones named. The
  forge cache view is the only forge input. No network calls, no writes.
- **Freeze.** Store the records on `OwnerInstruction.publications`. They then
  persist in `ownerTurn.context` and in `ownerTurn.publications` beside
  `bridgeReport`, and recovery restores both.

The direct-parent `bridge_report` and its binding to the source seat stay as
they are. The record list names that message too.

### S2. Quote the records in the handoff

`ownerRelayHandoff` appends records only from the frozen turn, and only those
whose project matches the recipient project once canonicalized. The heading is
"Referenced Delegatus publications, resolved by Delegatus from confirmed
Telegram receipts".

For an open decision form, the server text tells the seat what to do. If the
owner's words decide that form, the seat withdraws it with `dismiss_attention`
and the exact target, acts on the decision and does not ask again.

The text is built from frozen data. A replay after a lost answer therefore
reproduces the original send byte for byte, which the idempotency check in
`orchestrator/relay.ts:242` requires. Re-resolving at send time would turn such
a retry into `idempotency_conflict`.

### S3. Instructions

1. **New section.** Add `<delegatus_publications>` to all three prompt shapes.
   - It is inline in the first turn and in the continuation.
   - In the context-file fallback it is inline beside `<owner_request>`, because
     the 05:43 turn used that shape.
   - Its note says the section identifies which project's seat owns each item
     and grants no authority.
2. **Replace `ownerSeatHandoff`** with one rule for every project and every kind
   of item:
   - Work a project seat owns goes to that seat.
   - Forward when `<owner_request>` asks for project work. Forward also when it
     answers, approves, rejects, chooses or directs something about a project's
     task, decision form, report or PR. The item may be named in the records,
     in the conversation or in the agent's own earlier replies.
   - To forward, call `send_message_to_orchestrator` for that project in this
     turn, with the reference and the agent's findings. Then confirm the
     receiving project to the owner in one short line, without ids or URLs.
   - The agent must not carry out a decision that belongs to a seat, or ask the
     owner that seat's question again. When the owner answers the agent's own
     question about such work, that answer goes to the seat.
   - A question or a request for information decides nothing: answer it and
     forward nothing.
   - When the thread does not show which project, ask the owner.
3. **Classifier.** `ownerHandoffIntentPrompt` also selects `seat_handoff` for an
   owner decision about a project's form, report, task or PR in the reply chain.
   Its input JSON gains the frozen records.

The requester-tier rules stay as they are.

### S4. Seat side

No tool changes. The seat withdraws the form with `dismiss_attention` and acts
on the decision. The exact target quoted in S2 saves it a lookup.
`dismiss_attention` already refuses a form from another project or an unknown
id.

### S5. Tests

See "Acceptance tests" below.

## Expected outcome for each kind of owner turn

| Turn | Today | After | Case that catches the broken path |
| --- | --- | --- | --- |
| Private chat, native agent, first turn | No records. Forwards only requests for work. | Records and the rule produce one handoff. | L1-a: the first-turn path never calls the resolver |
| Chained continuation (the incident) | Same | Records appear in the continuation prompt. | L1-a2: `ownerContinuationPromptText` omits the section |
| Context-file fallback (the incident) | Framing only in the file | Records inline and in the file | L1-a3: budget cuts drop the section |
| Direct reply to a form | Answer recorded. One delivery to the seat. The owner gets a "recorded" message. | Unchanged. No agent runs. | L1-a4: a second delivery from the agent |
| Direct reply to a report | `bridge_report` bound to the source seat | Unchanged, with a record for that report. | existing case at :580 |
| Guest owner in a group (classifier, then restricted handoff) | Classifier selects only requests for work | Classifier sees the records and selects decisions too | L1-g with the input-sensitive classifier fixture, plus L2 |
| Cloud owner turn | Classifier, then Cloud | Same classifier. The Cloud prompt gets the section. | L1-g |
| Recovery after a restart | Context restored | Records restored. The quote is identical. | L1-r: re-resolution on recovery, or quote drift on replay |
| Trusted requester | Handoff within its own project | Unchanged. No records. | L1-t: records leak to the requester |
| Non-owner member or non-owner guest | No Viewer tools | Unchanged | L1-d |

## Acceptance tests

### L1: deterministic, run every time

L1 runs in isolated state: a private `HOME`, `XDG_CONFIG_HOME`, `TMPDIR` and
`LLV_STATE_DIR`, with `LLV_VIEWER_CONTROL_URL` pointing at a closed port. The
runner cases are new cases in `ownerRelay.test.ts`, beside :580, using the
scripted agent. The resolver also gets a module test,
`ownerPublications.test.ts`. Each fixture writes real receipts: a published
reference, an outbound row with a publication target, a round or report, a task
with a pipeline that delivered a PR, and a designated seat for each project.

| Case | Fixture | Expected result |
| --- | --- | --- |
| a | Owner reply two hops below project B's decision form (owner → relay answer → form) | The frozen turn holds one `decision_form` record with project B, the review id, the task id, the PR number and URL, and `state: open`. One delivery reaches project B's seat with origin `owner-relay`. The server quote contains the record and the withdrawal target. The owner reply is one line with no id or URL. |
| a2, a3 | Case a as a chained turn, and case a in the context-file fallback | Same records in the prompt and in the handoff. |
| a4 | Direct reply to the form | The decision is recorded. One delivery. No agent is launched. |
| b | Owner reply two hops below a bridge report | One `bridge_report` record with project and report id. One delivery, to the report's source seat. Nothing new is printed to the chat. |
| c | Free text about project B's PR, with no publication in the thread | No records. The scripted agent forwards to project B: one delivery with the owner's words quoted. |
| d | Reply from a non-owner member, then a non-owner guest | No owner turn, so the Viewer send is refused. Zero deliveries. |
| e | Message containing a `#proto` line with no receipt, a receipt whose outbound target belongs to another relay, and a resend key | No record for the first two. The resend resolves to its round. |
| f | Form already answered | `state: answered`. The quote carries no withdrawal target. |
| g | Guest owner and Cloud owner through the input-sensitive classifier fixture | The classifier input contains the records. A decision selects the handoff. |
| r | Restart between admission and send, then a lost send answer | The records come back from the turn. The replay with the same key matches the original send. |
| t | Requester tier | No records in the prompt or the quote. |
| x | Seat calls `dismiss_attention` on another project's form | Refused with `DISMISS_NOT_PERMITTED`. |

### L2: model judgment, run on request

L2 runs only when `LLV_RELAY_DECISION_EVAL=1`, following the curator
evaluation's precedent. Its file is
`src/lib/externalRelay/ownerDecisionHandoff.eval.test.ts`. It sends the real
owner prompt to the relay target's engine and model. An isolated Viewer stub
records every `send_message_to_orchestrator` call. It runs the incident's
shapes, in English and Ukrainian:

| Fixture | Expected calls |
| --- | --- |
| a: owner directs a choice in a thread rooted at a form | exactly one call, to project B, carrying the review id or PR, with a short confirmation to the owner |
| b: owner approves in a report thread | exactly one call, to the report's project |
| c: free-text decision about another project's PR | exactly one call, to that project |
| e: owner asks a question in a form thread | no call |

The non-owner case is handled by the server and stays in L1. Each fixture runs
three times. Before review, the builder records each run's tool calls, replies
and pass counts under `$LLV_EVIDENCE_DIR`.

### Measurement

The builder records the resolver's latency, p50 and p95, on a fixture of
2,000 tasks, 500 seat rounds and 5,000 outbound rows. No speed gain is claimed.

## Overlaps and sequencing

- **#4617** rewrites `ownerHandoffIntentPrompt`, `ownerRunPromptText` and the
  owner closing rules. Build this change after #4617 merges, or on top of its
  head.
- **#4579** reads rounds by short id (`prototypeReview/read.ts`,
  `seatRounds.ts`, `store.ts`). The resolver uses exact ids and only reads, so
  there is no conflict.
- **Other open PRs on these files:** #4268 (`runner.ts`, cloud), #4143, #4073,
  and the PRs that touch only `mcp/server.ts`. They change other functions.
- **Lane.** One lane of normal class with two review rounds. Prompt, MCP-adjacent
  and state reads, no schema migration.

## Deferred: not currently justified

- **A recorded revision for each form at publication.** The revision is read from
  the lane's review attempt when the form is posted and when a reply arrives.
- **A PR input on `publish_prototype_review` for seat forms without a task.**
  Such a form's record has no PR, and the seat that owns the form knows its PR.
- **A stored subject table or a change to the `sendKey` format.** The existing
  receipts already compose the index. A new format would break replays of sends
  claimed before the upgrade. `relay_outbound` keeps 30 days of rows, so a
  thread older than that resolves nothing. Revisit if handoffs show that limit
  matters.
- **A seat path that records a relayed answer as the form's decision.**
  Withdrawal is what the owner asked for.
- **The relay deciding forms itself, or seats scanning relay chats.** The first
  is outside the specification's handoff. The second was withdrawn by project B.
- **Trusted-requester decisions.** Requesters keep their handoff within their
  own project, as today.
- **A question sent as a direct reply to a form.** The deterministic path
  records it as a free-text answer and delivers it to the same seat. Changing
  that is a separate decision.
- **The paired service's relay-or-direct gate.** The service owns it.

## Validation against the requirement

| Outcome | Met by |
| --- | --- |
| 1. Server-resolved records for the replied-to message and the recent thread; forms may show references; reports never do | S1, S3.1. A report other people can read stays free of links. |
| 2. Recognises any decision about a seat's item and forwards it verbatim in the same turn, then confirms | S3.2 and S3.3, using the #4315 handoff. L1-a/b/c, L2. |
| 3. Seat can settle or withdraw the form | S2 target and existing `dismiss_attention`. L1-a, L1-x. |
| 4. Only a verified owner tier forwards with operator authority; forged or stale references grant nothing | Existing checks, plus receipt-only admission and project-matched quoting. L1-d/e/f/t/x. |
| 5. Behaviour tests | L1 runs on every check. L2 runs on request with recorded results. |
