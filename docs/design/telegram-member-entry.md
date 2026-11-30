# Telegram entry for team members

Status: design only, no product code. Slice I-4 of the approved MVP v2 plan.
Every code reference was read on `origin/main` at `579086aea7` (2026-11-30).
The next slice, I-4a, builds on this document (§6).

## Originating requirement

**Source.** The operator's decision form on the MVP v2 plan, 2026-10-21:
recommended options 3.1, 4.1 and 5.1 were chosen. The plan is kept privately,
so this document paraphrases it. Board tasks: b2fd0fae (this design, I-4) and
c5617f36 (the build, I-4a).

**The need behind it.** In early October 2026 the operator described, by
voice, how they want to delegate their own work to Delegatus: the bot posts
progress into the project's Telegram chat, reads that chat, answers people who
write there and takes some of what they ask into work.

**What the decisions say.**

- Decision 3.1: Telegram entry belongs to MVP v2. Work on an installation can
  start before the entry exists; until then people write to Delegatus in the browser,
  and only the owner's reply to a report reaches the orchestrator from Telegram.
- Decision 4.1: in the chat, Delegatus listens only to members of the
  installation's team who linked their Telegram. A person outside the team gets
  one reply telling them that requests are taken only from team members and that
  they can ask the owner for an invitation. The reason given: every accepted
  request starts agents that run commands on the installation's computer, a group
  can contain people who must not get that, and adding a person to the team costs
  one invitation link.
- The plan's picture of the result: a member writes in the project's chat,
  mentioning the bot or replying to one of its messages. The request reaches the
  project's orchestrator, which answers in the same chat as a reply and, when it
  is work, creates a task and starts it. In Delegatus the orchestrator's chat
  shows who asked and from where.

**The pinned outcome for this slice.** A linked team member writes to Delegatus
in Telegram, and Delegatus knows who they are and what they may do. This
unblocks delivering members' requests to the project orchestrator (I-4a).

**Should this be built?** Yes. The operator named the chat entry as the core of
the delegation they want, and decision 3.1 puts it in MVP v2. Most of the
machinery exists: the identity link (§2.1), a durable receiver that already
delivers the owner's replies to the seat (§2.2), and the seat's reach rules
(§2.5). The design generalises the receiver and adds one spawn rule; it adds no
new identity proof, no new store file and no new screen.

## 1. Earlier work searched

- `docs/design/sign-in-and-team.md` (#2243): members, sessions, message
  authorship and "Link my Telegram" through the installation's own bot (§5.3,
  `:801`). It is the identity this design uses.
- `docs/design/relay-trusted-requesters.md`: elevated relay runs for trusted
  people, per project, with code enrolment (§4.5, `:264`), and a planned binding
  of a relay requester to a member through Telegram (§5.2, `:443`), which is unbuilt.
- `docs/design/per-project-relay-clone.md` §5.4 (`:546`, task ae33841c): a
  member's messenger identity for sending them messages through a clone, with a
  clone link that needs Celestia requests C1 and C3 (§5.4.4, `:692`). Not built.
- `docs/design/workspaces.md` (`:989-1008`): how a seat's reach is decided when
  members write to it, as changed by #3852 and #4158.
- Task f128bd39 (found 2026-11-30, lane 1bc24aa3 building the fix): owner
  connectors reach teammates through spawn admission and voice tools (§2.6).
- Transcript and memory search (`search_transcripts`, `search_memory`, several
  phrasings, project-scoped and unscoped) found no earlier design for members'
  Telegram requests to the seat.

Open pull requests touching files the slices name, read 2026-11-30 00:31 UTC
(`gh pr list --state open`, 64 open): #4205 changes one readiness line in
`src/lib/telegram/bot/reportReplies.ts` (rebase only); #4535, #4360, #4268,
#3756 and #3710 touch `src/lib/agent/spawnCommand.ts` (rebase only; I-4a's
spawn rule is one condition, §6); several touch `src/lib/i18n/en.ts` and
`uk.ts` (rebase only).

## 2. What exists on main

### 2.1 Team members, sessions and Telegram identity (#2243)

| # | Fact | Where |
|---|---|---|
| T1 | A member has `role` owner or member, `status` active or revoked, and at most one Telegram link `{userId, username, firstName, linkedAt}`. | `src/lib/team/contract.ts:13-36` |
| T2 | The link lives in `members.telegram_user_id`, `UNIQUE`, in `team/team.sqlite`; `memberByTelegram` is one indexed read. | `src/lib/team/store.ts:330`, `:551-553` |
| T3 | Linking: the member's browser starts a challenge and gets a deep link; whoever presses Start receives a six-digit code; only the browser that started the challenge can complete it by typing the code back. "Pressing Start is not consent." | `src/lib/team/telegramSignIn.ts:20-42`, `:216-255` |
| T4 | An account already linked to another member is refused (`taken`); a new link replaces the member's old one in one write and records `telegram.linked`. | `telegramSignIn.ts:341-359` |
| T5 | Unlinking is the member's own action from their session and records `telegram.unlinked`. The owner can revoke any member except the owner. | `telegramSignIn.ts:468-476`; `src/app/api/team/telegram/route.ts:10-25`; `src/lib/team/members.ts:544-548` |
| T6 | The relay pairing's owner can stand for the install owner when the owner has no link of their own; an existing link or a revoked member stays decisive. | `src/lib/team/actor.ts:31-43` |
| T7 | Where a member may act: `workspaceScope(store, memberId).canAct(project)` is true for the active owner, and for an active member only when the project sits in a workspace they belong to. | `src/lib/team/workspaceAccess.ts:10-51` (`:34-39`) |
| T8 | Before a person's input is handed to an agent, `admitConversationMember` records that person as the conversation's latest admitted member; the browser send does it for every send. | `src/lib/team/authorship.ts:6-20`; `src/lib/team/store.ts:938-949`; `src/lib/runtime/http.ts:338-344` |
| T9 | The feed names a member's message through an author row claimed before the send and settled after admission. | `authorship.ts:42-80`; `src/lib/runtime/http.ts:363-378` |
| T10 | A member's browser message has origin `operator` ("typed by the human on a Viewer surface"); the member comes from the author row. `channel` has one value today, `voice-delegatus`. | `src/lib/runtime/messageOrigin.ts:23-34`, `:97-101`; `src/lib/runtime/http.ts:346-355` |
| T11 | Team events: a closed list of actions with actor, project, subject and detail; a subject title never carries message text. | `contract.ts:69-99`; `src/lib/team/events.ts:56`, `:82` |
| T12 | The bot's sign-in replies are written in the installation's language (`operatorLocale`). | `telegramSignIn.ts:96-177` |

### 2.2 The installation bot's receiver today

| # | Fact | Where |
|---|---|---|
| B1 | One receiving bot polls `getUpdates` for `message`, `edited_message`, `channel_post`, `edited_channel_post` and `my_chat_member`. No `callback_query` and no `poll_answer`: the bot reads no button presses or votes. Extra sending bots read nothing; a clone's chats are read by the relay service. | `src/lib/telegram/bot/service.ts:155`, `:957-995`, `:423-441` |
| B2 | After each committed batch the poller admits report replies, then drains them, then answers private `/start` sign-in codes. | `service.ts:980-983`, `:1022-1036` |
| B3 | Admission takes only the active owner's linked Telegram id ("Strict operator reading"); the pairing-owner fallback of T6 is not used here. | `src/lib/telegram/bot/reportReplies.ts:35-39`, `:90-91` |
| B4 | It refuses edits, bots, `sender_chat`, any `forward_*` key, `is_automatic_forward` and messages without `reply_to_message`; it then needs a report whose origin is a project manager, posted by this bot into that project's destination chat and topic, and a chat the project's workspace allows. | `reportReplies.ts:93-112`, `:122-125` |
| B5 | Identity of a request is `sha256(bot:chat:message_id)`, so a redelivered update lands on the same row. The text becomes `Operator reply from Telegram:` plus the report's `[bridge ref=N]` trailer. | `reportReplies.ts:113-118` |
| B6 | The drain delivers to the project's current seat through `enqueueStructuredMessage` with origin `operator`, follows a seat rotation (withdraws an in-flight send, resends when safe), waits while the seat is busy, refuses when the chat stops being allowed, settles the owner's open report question and clears the stored text. | `reportReplies.ts:42-47`, `:132-182` |
| B7 | Rows live in `report_replies` beside the bot's chat store; the store also keeps every inbound message's text, sender name and username, never the sender's id. | `src/lib/telegram/bot/store.ts:273-288`, `:305-308` |
| B8 | Every message the bot sends is recorded in `relay_outbound` with its bot id (30 days); agent sends also go to `messages` with `sent_by_conversation_id`. Operator and system sends (sign-in replies) skip `messages`. | `src/lib/telegram/bot/outbound.ts:55`, `:96-113` |
| B9 | In a group with no assigned bot, a paired clone is tried first for a send; assigning a bot to the chat stops that. | `src/lib/telegram/bot/multiBot.ts:193`, `:324-343`; `service.ts:497-508` |
| B10 | A chat's destination: an explicit project choice, else the workspace's report chat. A workspace also lists `directiveChats`. A workspace manager cannot claim the owner's private chat or another workspace's chat. | `src/lib/projects/settings.ts:388-407`; `src/lib/team/workspaceDefaultsRead.ts:5-9`, `:41-46`; `src/lib/team/workspaceDefaults.ts:9-21` |
| B11 | The bot can set a reaction on a message. | `service.ts:1128-1150` |

### 2.3 Relay clone paths: owner, guest, trusted requester

| # | Fact | Where |
|---|---|---|
| R1 | A relay request never carries platform user ids or chat ids; `author.key` is opaque and stable per target. | `docs/design/relay.md:1500-1502`, `:1570` |
| R2 | The owner tier rests on the service's `requester.is_owner`; a trusted requester is an entry holding one per-target key, proven by a code the person sends to the clone; anyone else gets the restricted answer. | `src/lib/externalRelay/profile.ts:36-73`; `docs/design/relay-trusted-requesters.md` §4.2, §4.5 |
| R3 | An entry's tier is `owner` only when its pairing's owner equals the machine owner's linked Telegram id. | `src/lib/externalRelay/trustedRequesters.ts:39-52`, `:73-83` |
| R4 | Guest delivery has one owner exception: a classified handoff to the project seat. | `profile.ts:44-55` |
| R5 | Binding a relay key to a member (phase 2) is designed and not built. | `relay-trusted-requesters.md:443-452` |

### 2.4 Messenger identity designed for clones

`docs/design/per-project-relay-clone.md` §5.4 keeps the sign-in link as the strongest
proof (`:550-556`), adds a weaker clone link that needs Celestia requests C1 and
C3, and messages members only under a per-clone consent. It is about Delegatus
writing to a person, and none of it is built. This design reads the sign-in
link only, so it stays compatible: a later clone link never becomes a way in
here, as that design already says of sign-in (`:558-559`).

### 2.5 How a request reaches a seat, and what the seat may do

| # | Fact | Where |
|---|---|---|
| S1 | Relay seat handoff: an owner or trusted-requester relay run calls `send_message_to_orchestrator`; the payload is built from the runner's verified turn, never from MCP input, and a trusted requester's handoff to another project is refused. | `src/lib/externalRelay/ownerAuthority.ts:203-242`; `src/lib/mcp/bindings.ts:8780-8804` |
| S2 | Bot path: the Viewer itself delivers the owner's Telegram reply to the seat, with no agent in between (B6). | `reportReplies.ts:132-182` |
| S3 | A project's current seat decides its own reach: an installation-owned seat keeps installation authority whoever writes to it; a member-bound seat keeps its restriction. Workers and deeper descendants resolve through their ancestry, where a conversation's latest admitted member counts. | `docs/design/workspaces.md:989-1000`; `src/lib/team/workspacePrincipal.ts:76-106` |
| S4 | Under member reach the MCP fence admits a closed tool list; installation-wide tools are refused. | `src/lib/mcp/workspaceFence.ts:33-46`, `:141-150` |
| S5 | A seat keeps the `telegram_bot_*` tools under member reach, with no chat scoping (operator decision of 2026-11-11). | `workspaces.md:1002-1005`; `src/lib/team/seatTelegram.ts:18-28` |
| S6 | Human input to a non-owner-reach conversation must not fall back to installation reach when the author or the project permission cannot be established. | `workspacePrincipal.ts:117-127` |

### 2.6 Connector boundaries (task f128bd39)

| # | Fact | Where |
|---|---|---|
| C1 | A seat is launched with the operator's personal Telegram connector (`telegram` MCP server) when Telegram is set up. | `src/lib/orchestrator/seatCommand.ts:1349`, `:1453`; `src/lib/runtime/telegramConnectorEnv.ts:11-17` |
| C2 | Spawn admission resolves member reach and MCP grants independently; a teammate's role-free root launch received `["viewer","telegram"]`. | `src/lib/agent/spawnCommand.ts:742-764`, `:819-837` |
| C3 | The connector credential is resolved from the server name alone. | `telegramConnectorEnv.ts:47-63` |
| C4 | A seat's explicit child request for `telegram` is granted from the seat's own capability, whoever last wrote to the seat. | `spawnCommand.ts:753-756`, `:786-791`, `:833-834` |
| C5 | Voice tools' MCP status returns the installation view without filtering by caller. | `src/lib/voiceTools/http.ts:80-96` |

Lane 1bc24aa3 fixes C2, C3 and C5 for teammates and delegates and keeps the
owner's explicit grants (seat-attributed Telegram, owner voice calls). C4 is a
different path, and it is the one a member's Telegram request would use: the
member writes, the seat starts a worker for the request, and the worker can
carry the owner's connector. §3.8 closes it.

### 2.7 External facts about Telegram

Read 2026-11-30 from `core.telegram.org` (Bot API 10.5, 2026-11-22).

- `from` is the sender; `sender_chat` is set when a message is sent on behalf
  of a chat; `forward_origin` marks forwards; `is_automatic_forward` marks
  channel posts copied into a discussion group; `via_bot` marks messages sent
  through an inline bot; `reply_to_message` is "For replies in the same chat and
  message thread"; `external_reply` may come "from another chat or forum topic";
  `message_thread_id` names a forum topic; entities include `mention`
  (`@username`) and `bot_command` (`/start@jobs_bot`).
- A bot in privacy mode receives in groups "Commands explicitly meant for them
  (e.g., `/command@this_bot`)" and "Replies to any messages implicitly or
  explicitly meant for this bot"; an admin bot or a bot with privacy mode off
  receives all messages except other bots'. Bots cannot see other bots'
  messages unless a bot-to-bot mode is on. The pages do not say whether a
  plain `@mention` reaches a bot in privacy mode. This design does not depend on
  it (§3.3); I-4a records what a live privacy-mode bot receives.
- A Telegram user id identifies one account; Bot API updates come only from
  Telegram to the poller holding the token. Nothing in the Bot API lets a caller
  supply another user's `from.id`.

## 3. The design

### 3.1 The entry is the installation's receiving bot

Members write to the installation's receiving bot in a project's group chat.
The relay clone paths stay exactly as they are (R2-R4).

- The bot sees `from.id` (§2.7), and the team store already binds `from.id` to
  a member through a proof that cannot be forwarded (T3). Matching is one
  indexed read (T2).
- A relay request carries no platform id (R1). Knowing a member there needs a
  per-clone code link (R5), and that link would still be per target: one more
  enrolment per member per clone, and an installation without a paired relay
  service would have no member entry at all.
- A message addressed to a clone is the relay's to answer. The bot path takes
  only messages addressed to the receiving bot (§3.3), so the two paths never
  answer the same message unless a person addresses both at once.

### 3.2 Linking: binding, proof of control, revocation, relinking

The link is today's "Link my Telegram" (T3-T5). I-4 adds no new proof.

| Step | What happens | Proof or rule |
|---|---|---|
| Bind | The member, signed in, presses "Link my Telegram" on the Team page, presses Start in the bot's chat, reads the six-digit code there and types it into the same browser. | Telegram delivers the code only to the account that pressed Start; only the browser that started the challenge completes it (T3). |
| One account, one member | An account linked to someone else is refused. | `UNIQUE` column and the `taken` branch (T2, T4). |
| Revoke | The member unlinks from their own session, or the owner revokes the member. | A revoked member keeps the stored id but is never admitted (§3.5). |
| Relink | Linking another account replaces the old link in one write. | T4. Requests still waiting from the old account are refused at their next delivery check (§3.6). |
| Owner | The owner links exactly like a member. An owner without a link is unlinked for this entry: the relay-pairing fallback (T6) is not used, as B3 already decides. | The bot path has its own direct proof; a pairing proves something to the relay service only. |
| Solo install | No team store, so nobody is a member and nothing is admitted, as today. | B3 |

What changes for a person: once I-4a ships, a linked account can send requests.
The bot's link confirmation and the Team row say so (I-4d).

### 3.3 Admission: what enters

The receiver runs these checks in order on each `message` update of a committed
batch, before the update cursor moves (B2). The first failing check decides,
and §3.10 says what the person sees.

1. **A person wrote it.** `from` present, `from.is_bot === false`, no
   `sender_chat`, no `forward_origin` or other `forward_*` key, not
   `is_automatic_forward`, no `via_bot`, no `edit_date`. Edited updates are never
   read. These are B4's checks plus `via_bot`.
2. **It is addressed to the receiving bot.** In a private chat every message
   is. In a group, one of:
   - a reply whose `reply_to_message` is in the same chat and whose
     `reply_to_message.from.id` is the receiving bot's id (B1); Telegram
     builds that object, so nothing the sender writes can forge it, and an
     `external_reply` alone never counts;
   - a `bot_command` entity at offset 0 equal to `/ask@<bot username>`,
     case-insensitive in the username, which privacy mode delivers (§2.7);
   - a `mention` entity equal to `@<bot username>`, when Telegram delivers it.
   Nothing else is a request: ambient chat is never read as one, even when the
   bot sees all messages. A message refused at step 1 gets its line (§3.10)
   only when it is addressed and its chat is bound; otherwise it gets silence.
3. **The chat is a group or supergroup bound to a project** (§3.4). A private
   chat goes to step 3b. An unbound group gets no answer at all.
   - 3b. In a private chat, `/start` stays sign-in (B2). Other text from a
     linked active member gets the `private_chat` line; anyone else gets nothing.
4. **The sender is a member.** `memberByTelegram(String(from.id))` (T2) finds a
   member whose status is `active`. Display names and usernames are never
   compared.
5. **The member may act in the project.** `workspaceScope(store,
   member.id).canAct(project)` (T7), the same rule the browser's project routes
   apply (`docs/workspace-human-routes.md:220`). The owner always passes.
6. **There is text.** The message text or caption, with the addressing mention
   or command removed and whitespace trimmed, is non-empty. A caption counts; the
   attachment itself is not passed on yet (I-5), and the delivered text says one
   came.
7. **The project has a seat**, or a designation in progress, which the drain
   waits for as B6 does (`reportReplies.ts:53-57`).
8. **The queue has room:** fewer than 20 undelivered requests for the project.

An admitted message writes one durable row (§3.6) and the bot sets a 👀 reaction
on it, best effort, once (B11). A refused message writes no request row.

### 3.4 Which project a chat belongs to

A chat belongs to project P when it is P's effective report destination (B10),
in the same topic when the destination names one, or when it is listed in P's
workspace `directiveChats`; and `workspaceDirectiveChatAllowed(store, P, chat)`
holds (`reportReplies.ts:122-125`). Chats are compared by resolved chat id,
never by title or alias.

- One project: that project.
- Several projects: a reply decides it. A reply to a report takes the report's
  project (B4's match); a reply to another message the bot sent takes the
  project of the conversation that sent it (`sent_by_conversation_id`, B8).
  Anything else is `ambiguous`.
- None: not bound.

The map is built once per batch that holds at least one addressed human
message, from `project-settings.json` and the team store's workspace rows. A
batch without such a message reads nothing new (§3.11).

**A chat whose poster is a clone.** If a clone or another sending bot posts the
project's reports (B9), replies to those posts reach that bot and never this
receiver. Members can still mention the receiving bot or use `/ask@`. To make
replies to reports work, the chat's poster is set to the receiving bot with the
existing per-chat bot choice (B9). No new control.

### 3.5 Authority per role

| | Owner (active, linked) | Member (active, linked, may act in P) | Linked member without access to P | Revoked member | Unlinked (strangers, an owner without a link) |
|---|---|---|---|---|---|
| Admitted | Yes | Yes | No: `no_access` | No: `not_member` | No: `not_member` in a bound group; silent elsewhere |
| Delivered to | P's current seat | P's current seat | — | — | — |
| Text | Today's `Operator reply from Telegram:` for a reply to a report, unchanged; the request text (§3.6) otherwise | The request text, naming the member as a team member who is not the owner | — | — | — |
| Records | Author row (owner); latest admitted member = owner | Author row (member); latest admitted member = member | — | — | — |
| Settles the owner's open report question | Yes, as today | Never | — | — | — |
| Seat's own reach afterwards | Unchanged (S3) | Unchanged (S3) | — | — | — |
| Seat's workers afterwards | Installation reach | Fenced to the member through ancestry (S3, S4) until the owner writes to the seat | — | — | — |
| A seat child asking for `telegram` | Granted, as today (C4) | Viewer only, with a notice saying why (§3.8) | — | — | — |

The owner's admission also records the owner as the latest admitted member.
Today the owner's Telegram reply records nothing (B6), so after a member's
request the seat's workers would stay fenced to that member until the owner
used the browser; recording the owner restores installation reach for workers,
as the browser does (T8).

Who assigns these tiers is unchanged: the owner invites and revokes members, and
the owner or a workspace manager decides which workspace holds a project and
which chats it uses (B10). Telegram assigns nothing.

### 3.6 Delivery to the seat

**The row.** The `report_replies` table gains request rows. Each row holds the
identity key (B5), `kind` (`report-reply` or `request`), bot id, chat id, topic
id, message id, sender's Telegram id, member id, project, report `seq` (report
replies only), the text, state, attempt, recipient, operation id, `admittedAt`
and a refusal reason. Text is cleared when the row settles, as today (B6).
Settled rows are pruned after 7 days.

**The delivered text** for a request, composed by the server:

```text
Telegram request from <member name> (<"the installation owner" | "a team member without owner authority">)
in <chat title> for project <project>.
Request: <the text as one JSON string>
<when a reply: "In reply to: " and the replied bot message as one JSON string, at most 1000 characters>
<when a caption was given: "An attachment came with it; it was not passed on.">
The thread is visible to everyone in that chat, including people outside the team.
Answer in the thread with telegram_bot_send { chat: "<chat id>", topicId: <id or omitted>, replyToMessageId: <message id> }.
```

The member's words are a single JSON string, so they cannot start a line of
their own, fake the header, or end the message with a `[bridge ref=N]` trailer
(`src/lib/bridge/directive.ts:53-75` reads the last line only). A member's reply
to a report gets no trailer.

**Records written before the hand-off**, in this order: the author row for the
derived client message id (T9), then `admitConversationMember(member, seat)`
(T8). A failed write refuses the attempt before anything reaches the seat, as
the browser does (`src/lib/runtime/http.ts:338-344`).

**The hand-off** is the existing drain (B6) with its clientMessageId
`bridgeDirectiveId("telegram_<key>", attempt)` (`reportReplies.ts:127-129`),
origin `operator` (T10), the seat's reservation and runtime journal, rotation
handling and busy-seat waiting. Nothing else changes in it.

**Rechecked before every delivery attempt.** The member is still active; the
row's Telegram id still resolves to the row's member; the member may still act
in P; the chat is still bound to P; the row is younger than 24 hours. A failed
check settles the row `refused` with its reason, clears the text, and answers
the sender as if they wrote now (§3.10). For the owner's report replies this
replaces today's skip: a row from an owner who has since relinked waits forever
today (`reportReplies.ts:134`); it is refused now.

**Settlement.** `delivered` when the runtime confirms delivery; `refused` as
above; `expired` after 24 hours undelivered. Only a delivered owner report reply
records the answer to the owner's report question (`reportReplies.ts:140-143`).

### 3.7 The answer in the thread

The seat answers with the existing `telegram_bot_send`, whose `chat`, `topicId`
and `replyToMessageId` already post a threaded reply
(`src/app/api/telegram/bot/agent/route.ts:82-101`; `service.ts:1198`, `:1262-1269`). The
delivered text gives the exact arguments. When the chat's poster is the
receiving bot (§3.4), the member's next reply to that answer reaches the
receiver again, so a thread can go on. When the seat takes the request into
work, it reports progress in the project's report chat as it does today.

This design adds no reply binding: the seat already reaches every chat the
agent route serves (S5), so a server-bound reply tool would only add a second
way to post.

### 3.8 What a member's message can trigger, and what it never can

**It can** put a request in front of P's current seat, under the member's name.
The seat then does what it does with any person's message: answers a question
in the thread, creates a task on P's board, or starts a worker or a pipeline in
P, and reports progress in P's chat. Pending requests follow a seat rotation to
the successor (B6). The Telegram side runs no agent, and no request is handed to
another project or another seat.

**It never can**, each kept by a server check:

| Never | Kept by |
|---|---|
| Start an agent or grant a tool by itself | The receiver only writes a row and enqueues a message to the existing seat (§3.6). |
| Reach a project the sender cannot act in | `canAct` at admission and before every delivery attempt (§3.3 step 5, §3.6). |
| Reach a conversation other than P's current seat | The seat is resolved from the project (B6), never from the text. |
| Pass as the owner | The author row, the latest admitted member and the server-written header name the member; the text is one JSON string (§3.6). |
| Settle the owner's open report question | Only a delivered owner row records the answer (§3.6). |
| Get the owner's personal connector into the work it causes | **New in I-4a.** While a non-owner member is the seat's latest admitted member (`latestConversationMember`, `src/lib/team/store.ts:938-943`), a seat child request for `telegram` (C4) starts with Viewer only and a one-line notice saying the tool is withheld because a team member's request is the seat's latest input. Today's notice for a missing tool says the connection is off (`telegramConnectorEnv.ts:8`), which would mislead here. The owner's next message to the seat, from Telegram or the browser, restores the grant. |
| Use installation-wide tools in the workers it causes | Workers resolve to the member through ancestry (S3), so the MCP fence applies (S4), and it fails closed for a revoked member (T7). Read from the resolver; I-4a acceptance 12 proves it. |
| Approve a confirmation (file sends, trusted requesters, voice tools) | Those need the owner's own browser session (`authenticatedOwner`, `src/lib/team/actor.ts:59-77`); a Telegram message is no session. |
| Answer a decision form or a prototype review | Those are answered on the board, or by the relay owner's reply through the relay path (`docs/guide/telegram.md:153-156`); this receiver reads no button presses or votes (B1). |
| Become a relay owner turn or a trusted requester | The bot path never writes the relay store; those paths keep their own proofs (R2-R4). |

**Left to the seat's judgement.** An installation-owned seat keeps installation
authority whoever writes to it (S3), so in its own turn it can still use its
own connector and bot tools on any chat (S5). The delivered text names the author
as a team member who is not the owner and reminds the seat that the thread is
visible to people outside the team. It is guidance, and no server check stands
behind it. Narrowing the seat's own tools while a member's request is its newest
human input would need authority per turn, which no part of Delegatus has: MCP
calls are attributed by conversation, and the connector authenticates the
installation's token, never a conversation (C3). §5 records this as decision D2.

### 3.9 Audit trail

| Record | Holds | Kept |
|---|---|---|
| Team event `telegram.request` (new action, T11) | Actor member, project, subject = the seat conversation, detail `{ state, reason }` for delivered, refused or expired | As team events |
| Team event `telegram.request_refused` (new action) | A linked member refused at admission: actor member, project when known, detail `{ reason }` | As team events |
| Request row (§3.6) | Ids, state, reason; text until settled | 7 days after settling |
| Fixed-line ledger (§3.10) | Chat id, sender's Telegram id, reason, time | 24 hours |
| The seat's feed | The delivered text under the member's name (T9) | As the transcript |
| Bot chat store | The inbound message, as for every chat today (B7) | As today |
| Console | One line per settlement: kind, state, reason code; no ids, no text | As logs |

No event, log line or MCP answer carries message text. Strangers leave only the
24-hour ledger row and the message the store already keeps. The owner reads the
member events on the Team page's "who did what" view
(`docs/design/sign-in-and-team.md:1178`).

### 3.10 Failure messages

Each is a reply to the sender's message, in the installation's language (T12).
A status reason answers a given sender in a given chat at most once per 24
hours, through the ledger; per-request outcomes answer each request once.
Silence means nothing is sent.

| Reason | When | English | Українською |
|---|---|---|---|
| accepted | §3.3 passed | 👀 reaction, no text | 👀 реакція, без тексту |
| `not_member` | Unlinked or revoked sender in a bound group (status) | I take requests here only from members of this project's team. Ask the owner of this Delegatus to invite you, then link your Telegram on the Team page. | Тут я беру прохання лише від учасників команди цього проєкту. Попросіть власника цього Delegatus запросити вас, а потім привʼяжіть свій Telegram на сторінці «Команда». |
| `no_access` | Linked member who cannot act in P (status) | Your Delegatus account has no access to this project. Ask the owner to add you to its workspace. | Ваш обліковий запис у Delegatus не має доступу до цього проєкту. Попросіть власника додати вас до його простору. |
| `ambiguous` | Chat serves several projects (status) | This chat serves several projects. Reply to a report of the project you mean. | Цей чат обслуговує кілька проєктів. Відповідайте на звіт того проєкту, який маєте на увазі. |
| `anonymous` | `sender_chat` set, addressed (status) | Requests sent on behalf of a group or channel are not taken. Write as yourself. | Прохання від імені групи чи каналу я не беру. Напишіть від себе. |
| `forwarded` | Forwarded and addressed (status) | Forwarded messages are not taken as requests. Write the request yourself. | Переслані повідомлення я не беру як прохання. Напишіть прохання самі. |
| `private_chat` | Linked active member, private chat (status) | Write requests in your project's chat, mentioning me or replying to my message. | Пишіть прохання в чаті свого проєкту: згадайте мене або відповідайте на моє повідомлення. |
| `empty` | Nothing left after the mention (request) | Write the request after the mention. | Напишіть прохання після згадки. |
| `media_only` | No text or caption (request) | I can pass on text only for now. Write the request in words. | Поки що я передаю лише текст. Напишіть прохання словами. |
| `no_seat` | P has no seat (request) | This project has no orchestrator in Delegatus yet, so the request was not passed on. | У цього проєкту ще немає оркестратора в Delegatus, тож прохання не передано. |
| `queue_full` | 20 requests waiting (request) | Too many requests are waiting for this project's orchestrator. Try again in a while. | Оркестратора цього проєкту чекає забагато прохань. Спробуйте трохи пізніше. |
| `expired` | Undelivered for 24 hours (request) | Your request waited a day and was not delivered. Write it again if it still matters. | Ваше прохання чекало добу й не було доставлене. Напишіть його ще раз, якщо воно ще актуальне. |
| delivery recheck failed | Status changed while waiting | The line the sender would get if they wrote now (`not_member` or `no_access`) | Так само |
| not addressed, unbound group, stranger in a private chat, edits, bots | — | Silence | Тиша |

### 3.11 Cost on the poll loop

The receiver runs inside the bot's long poll (B1). Today it reads the whole
bridge report log for every batch when the owner is linked
(`reportReplies.ts:92`). I-4a moves that read and the chat map of §3.4 behind
the first addressed human message of a batch, so a batch without one costs one
`bot()` read for the username and nothing more. The drain reads pending rows,
bounded by 20 per project. I-4a claims no speed gain; its tests count reads
through the ports.

## 4. Threats and abuse cases

| # | Case | What an attacker tries | Mitigation | Where |
|---|---|---|---|---|
| A1 | Impersonation by name | Set a display name or username equal to a member's or the owner's | Only `from.id` is matched; names are never compared | §3.3 step 4 |
| A2 | Taking over a link | Link someone else's account to one's own member | The code reaches only the account that pressed Start; only the starting browser completes; `taken` refuses an account linked elsewhere | T3, T4 |
| A3 | Forged addressing | Make a message look like a reply to the bot | `reply_to_message.from.id` is built by Telegram; `external_reply` alone never counts | §3.3 step 2 |
| A4 | Forwarded messages | Forward an owner's or member's old message so it reads as theirs | Every `forward_*` key, `is_automatic_forward` and `via_bot` refuse; the sender gets `forwarded` | §3.3 step 1 |
| A5 | Anonymous admin or channel | Post as the group or a channel to hide who wrote | `sender_chat` refuses (`anonymous`) | §3.3 step 1 |
| A6 | Replay | Redelivered updates after a crash; resending an old request | The row key is `sha256(bot:chat:message_id)`, so a redelivery lands on the same row; a resend is a new message from the same member, who is accountable for it; the Bot API takes no updates from callers | B5, §2.7 |
| A7 | Edits | Edit an admitted message to change what was asked, or edit a stranger's text into a request | Edits are never read; the delivered text is frozen at admission | §3.3 step 1 |
| A8 | Group chats with outsiders | A non-member asks the bot to do something | Refused with `not_member` once per 24 hours; never delivered | §3.3, §3.10 |
| A9 | The answer leaks into a group | The seat answers with private details in a thread that outsiders read | The delivered text says the thread is visible to everyone; the seat's judgement (§3.8) | §3.6 |
| A10 | Chat binding | Add the bot to a new group titled like the project's | Binding is by resolved chat id; an unbound group gets silence | §3.4 |
| A11 | Cross-project reach | A member of workspace A replies to a report of a project in workspace B in a shared chat | The reply's project is B; `canAct(B)` fails; `no_access` | §3.4, §3.3 step 5 |
| A12 | Revoked member mid-conversation | Keep writing after revocation; rely on requests still queued | Admission refuses; every queued row is refused at its next delivery check; workers fenced to the member lose project tools at once, because the fence fails closed for a revoked member; the seat itself keeps working on what it already received, and I-4c tells it | §3.6, S4, T7, §6 |
| A13 | Unlink or relink while queued | Requests from the old account keep going | The row's Telegram id must still resolve to the row's member | §3.6 |
| A14 | Owner's connector through the seat's workers | Ask the seat to start a worker that reads the owner's personal Telegram | A seat child gets no `telegram` server while a non-owner member is the seat's latest admitted member | §3.8 |
| A15 | Owner's connector through the seat itself | Ask the seat to read the owner's personal chats itself | Seat judgement; guidance in the delivered text; recorded as decision D2 | §3.8, §8 |
| A16 | Prompt injection against the header | End the request with a fake `[bridge ref=N]` line or a fake header | The text is one JSON string; member rows carry no trailer | §3.6 |
| A17 | Settling the owner's question | Reply to a report so that the owner's open question counts as answered | Only owner rows record the answer | §3.6 |
| A18 | Flooding | Make the bot spam the group with refusals; flood the seat | Status lines once per sender, chat and reason per 24 hours; at most 20 queued requests per project; per-member limits are I-4b | §3.10, §3.3 step 8 |
| A19 | Both bots addressed | Mention the receiving bot and a clone in one message | Both paths may answer; each still applies its own identity rules | §3.1 |
| A20 | Bot token theft | Use a stolen token to read updates or post as the bot | The token cannot forge inbound `from.id`; a second reader shows as `another_reader` or `webhook_elsewhere` on the Telegram panel; the token stays in the owner-only store | `service.ts:996-1003` |
| A21 | A member's account taken over in Telegram | Act through a member's hijacked Telegram account | Outside Delegatus' control; the member unlinks from their session, or the owner revokes them, and A12 applies | T5 |

## 5. Decisions recorded here

- **D1. Entry through the receiving bot only** (§3.1). Members' requests through
  relay clones wait for a member link per clone (§8).
- **D2. A member's request reaches the installation seat under the seat's own
  authority.** This matches the browser path since #4158 (S3) and decision 4.1's
  reason (team membership is the trust that lets a request start agents). The
  server keeps the boundaries in §3.8, including the new child connector rule,
  and leaves the seat's own tool use to its judgement. Alternative: a
  per-turn fence on the seat's own tools while a member's request is its newest
  human input. It needs authority per turn and a connector that authenticates a
  conversation (C3), so it is cut (§8).
- **D3. No per-chat switch.** A chat takes members' requests when it is bound to
  a project (§3.4). The owner or a workspace manager stops it by unbinding the
  chat, by moving the project out of the member's workspace, or by revoking the
  member.
- **D4. The owner's reply to a report keeps its exact text and trailer** (B5);
  only new kinds of rows use the request text.

## 6. Implementation slices

Each slice runs its touched test files by path in an isolated state directory
and passes the pre-push hook. Fixtures use invented Telegram ids, chat ids and
names that match no real account.

### Slice I-4a (next): a linked member's request reaches the seat and is answered in the thread

Depends on lane 1bc24aa3 (f128bd39) having merged, because both change
`src/lib/agent/spawnCommand.ts`.

Touched files:

- `src/lib/telegram/bot/reportReplies.ts`: admission (§3.3), chat map (§3.4),
  request text (§3.6), rechecks, expiry, owner-only answer recording; it may
  split into a `memberRequests.ts` beside it with shared ports.
- `src/lib/telegram/bot/store.ts`: `kind`, member id, `admittedAt` and reason on
  rows; the fixed-line ledger table with 24-hour pruning in `retain`.
- `src/lib/telegram/bot/service.ts`: pass the receiving bot's id and username;
  send fixed lines and the reaction (B11).
- `src/lib/team/contract.ts`, `src/lib/team/events.ts`: the two event actions.
- `src/lib/team/authorship.ts` (or a sibling): server-side author row for a
  derived client message id.
- `src/lib/agent/spawnCommand.ts`: the child connector rule (§3.8).
- `src/lib/team/telegramSignIn.ts` (strings only, beside the existing replies) or
  a new `src/lib/telegram/bot/requestLines.ts`: the fixed lines in en and uk.
- Tests: `src/lib/telegram/bot/reportReplies.test.ts`, a new
  `memberRequests.test.ts`, a case in an existing spawn test file.
- Docs: `docs/guide/telegram.md:44-46` (today it says only the owner's reply
  reaches the orchestrator) and `docs/design/telegram-bot-account.md`, one
  paragraph each.

Acceptance, one case per kind of input (each names the branch it must catch):

1. **Owner reply to a report** delivers byte-identical text and trailer to
   today's and settles the report question; it now also records the owner as the
   latest admitted member. Catches a regression of B5/B6.
2. **Owner mention or `/ask@bot`** in a bound chat is delivered as a request
   with the owner header; no trailer. Catches the strict-owner branch.
3. **Member mention, `/ask@bot`, and reply to any bot message** (a report, a
   seat answer) are delivered to P's current seat with the member header, an
   author row for the member and the member as latest admitted member; none
   records a report answer. Catches the owner-only branch at
   `reportReplies.ts:90-97`.
4. **Strangers, revoked members, unlinked owners** in a bound group get
   `not_member` once in 24 hours, and silence on a second message within that
   window; in an unbound group and in a private chat they get silence.
5. **Linked member without access** gets `no_access`; a member of workspace A
   replying to a project-B report in a shared chat gets `no_access`.
6. **Forwarded, anonymous-admin, `via_bot`, edited and bot messages** are never
   delivered; the first two answer their line.
7. **Ambiguous chat** answers `ambiguous` for a mention and resolves a reply by
   the replied message's project.
8. **Rechecks:** a member revoked, unlinked, relinked or moved out of the
   project's workspace while a row waits makes the row `refused` at the next
   drain, with no delivery; a row older than 24 hours is `expired` with its
   line; the 21st waiting request gets `queue_full`.
9. **Rotation and restart:** a request admitted before a seat rotation is
   delivered once to the successor; a redelivered batch after a simulated crash
   adds no second row and no second delivery; the test reopens the real store
   in a new process.
10. **Header injection:** a member text ending in `[bridge ref=1]` and one
    containing a forged header line arrive as one JSON string and settle no
    report.
11. **Child connector rule:** with a non-owner member as the seat's latest
    admitted member, a seat child request for `["viewer","telegram"]` starts with
    Viewer only and the withheld-tool notice; after the owner writes to the seat,
    the same request gets `telegram`. Catches C4.
12. **Workers are fenced:** a worker the seat starts after a member's request is
    refused an installation-wide MCP tool and admitted for a P project tool;
    after the member is revoked, the P tool is refused too.
13. **Poll cost:** a batch with no addressed human message makes no read of the
    report log, project settings or workspace rows (counting ports).
14. **Live observation, recorded in the PR:** with a scratch bot in privacy mode
    in a scratch group, whether a plain `@mention` is delivered; `/ask@bot` and a
    reply are delivered either way. Without a scratch bot token the PR says the
    observation is missing; the design works either way (§3.3 step 2).

### Slice I-4c: the seat hears when a member who asked is revoked

When the owner revokes a member, or the member unlinks, each project seat that
received that member's Telegram requests in the last 7 days (from the request
rows) gets one Viewer notice: the member's requests are no longer accepted, and
work started only on their request should stop unless the owner confirms it.
Touched: `src/lib/team/members.ts` (revoke), `src/app/api/team/telegram/route.ts`
(unlink), `src/lib/telegram/bot/reportReplies.ts` (rows by member), tests.
Acceptance: one notice per seat per revocation, under a derived message key so a
retried route delivers once; no notice for a member with no rows; the notice
carries no message text.

### Slice I-4d: "from Telegram" in the feed, and the link text says what it enables

`MessageChannel` gains `telegram` (`src/lib/runtime/messageOrigin.ts:97-101`),
stamped by I-4a's delivery and drawn in the seat's feed as "<member> · from
Telegram". The bot's link confirmation and the Team page's Telegram row say
that a linked account can send requests in project chats. Touched:
`messageOrigin.ts`, the feed's sender line, `src/lib/team/telegramSignIn.ts`
(the link reply), `src/components/team/MembersTab.tsx`, `src/lib/i18n/en.ts`,
`src/lib/i18n/uk.ts`. Acceptance: rendered evidence through the
conversation-window driver
(`src/components/conversation/conversationWindow.browser.test.tsx`) in en and
uk, light and dark, desktop and phone widths, with an owner row and a member row
side by side; the channel grants nothing (a test that a `telegram` channel with
origin `operator` changes no authority decision).

## 7. Validation against the requirement

| Requirement | Where it holds |
|---|---|
| Delegatus knows who wrote | `from.id` against the sign-in link (§3.3 step 4); the author row and header name the member (§3.6) |
| … and what they may do | The authority table (§3.5) and the never-list with its checks (§3.8) |
| Only team members who linked their Telegram (4.1) | §3.3 steps 4-5 |
| An outsider gets one reply asking them to get an invitation (4.1) | `not_member`, once per 24 hours (§3.10) |
| Mentioning the bot or replying to its message | §3.3 step 2, with `/ask@bot` as the form privacy mode documents |
| The request reaches the project's orchestrator | §3.6; I-4a acceptance 3 and 9 |
| The answer comes back in the same thread | §3.7 |
| Who asked and from where, in Delegatus | Author row and header in I-4a; the "from Telegram" label in I-4d |
| Accepted requests can start agents; outsiders must not | §3.8, §4 A8, A14 |
| Connectors do not cross member boundaries (f128bd39) | Lane 1bc24aa3 for member launches; §3.8 child rule for work a member's request causes; D2 for the seat itself |

## 8. Deferred — not currently justified

- **Members through relay clones.** Needs a per-clone code link from a relay key
  to a member (`docs/design/relay-trusted-requesters.md` §5.2) and adds an
  enrolment per member per clone; installations without a paired relay service
  gain nothing from it.
- **Requests in a private chat with the bot.** The plan's picture is the project
  chat, and a private chat names no project. A member gets `private_chat`.
- **Photos, files and voice messages** (plan item I-5). A caption is passed on
  as text with a note.
- **Per-member and per-installation limits** (plan item I-4b). The 20-request
  queue bound and the installation's worker cap hold until then.
- **A per-turn fence on the seat's own tools** (D2). Needs authority per turn
  and a connector that can tell conversations apart.
- **Chat scoping of the seat's Telegram bot tools.** The operator decided on
  2026-11-11 that a seat keeps every chat (S5); this design does not reopen it.
- **Replies to messages posted by a clone or another sending bot.** They never
  reach the receiver (§3.4); the per-chat bot choice covers it.
- **Accepting edits** as corrections to a waiting request.
- **A per-chat switch** for members' requests (D3).
- **Slack or other messengers.** The identity column is Telegram's; a second
  messenger needs its own proof first.
- **A Telegram-side agent** that answers simple questions before the seat sees
  them. The seat answers in the thread; a second agent would add a second
  authority to keep in step.
