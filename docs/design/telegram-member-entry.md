# Telegram entry for team members

Status: design only, no product code. Slice I-4 of the approved MVP v2 plan.
Revision 2 answers the security review of revision 1. Every code reference was
read on `origin/main` at `579086aea7` (2026-11-30).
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
  mentioning the bot or replying to one of its messages. Delegatus answers in
  the same chat as a reply and, when it is work, creates a task and starts it.
  In Delegatus the conversation shows who asked and from where.

**The pinned outcome for this slice.** A linked team member writes to Delegatus
in Telegram, and Delegatus knows who they are and what they may do. This
unblocks delivering members' requests to Delegatus agents (I-4a).

**How revision 2 reads the plan's "orchestrator".** Decision 4.1's own reason is
that an accepted request starts agents with the installation computer's
reach. The project's seat holds installation authority whoever writes to it, and
no server check can narrow its own tool calls per message (§2.5). A member's
request therefore goes to a request desk, a conversation bound to that member's
reach at launch (§3.6). The owner's requests go to the seat, as today. The seat
answering members directly is deferred until it can be bounded per turn (§8).

**Should this be built?** Yes. The operator named the chat entry as the core of
the delegation they want, and decision 3.1 puts it in MVP v2. Most of the
machinery exists: the identity link (§2.1), a durable receiver that already
delivers the owner's replies to the seat (§2.2), the launch-bound member reach
that spawn admission persists (§2.5) and the revocation worker that stops such
work (§2.5). The design adds one grant counter, one conversation kind with a
closed tool list, one reply tool bound to a request and one dispatch check. It
adds no new identity proof and no new screen.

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
  Telegram requests.

Open pull requests touching files the slices name, read 2026-11-30 00:31 UTC
(`gh pr list --state open`, 64 open): #4205 changes one readiness line in
`src/lib/telegram/bot/reportReplies.ts` (rebase only); #4535, #4360, #4268,
#3756 and #3710 touch `src/lib/agent/spawnCommand.ts` (rebase only; I-4a adds
one launch marker there, §6); several touch `src/lib/i18n/en.ts` and `uk.ts`
(rebase only).

## 2. What exists on main

### 2.1 Team members, sessions and Telegram identity (#2243)

| # | Fact | Where |
|---|---|---|
| T1 | A member has `role` owner or member, `status` active or revoked, and at most one Telegram link `{userId, username, firstName, linkedAt}`. | `src/lib/team/contract.ts:13-36` |
| T2 | The link lives in `members.telegram_user_id`, `UNIQUE`, in `team/team.sqlite`; `memberByTelegram` is one indexed read. | `src/lib/team/store.ts:324-337`, `:551-553` |
| T3 | Linking: the member's browser starts a challenge and gets a deep link; whoever presses Start receives a six-digit code; only the browser that started the challenge can complete it by typing the code back. "Pressing Start is not consent." | `src/lib/team/telegramSignIn.ts:20-42`, `:216-255` |
| T4 | An account already linked to another member is refused (`taken`); a new link replaces the member's old one in one write and records `telegram.linked`. | `telegramSignIn.ts:341-359` |
| T5 | Unlinking is the member's own action from their session and records `telegram.unlinked`. The owner can revoke any member except the owner. | `telegramSignIn.ts:468-476`; `src/app/api/team/telegram/route.ts:10-25`; `src/lib/team/members.ts:544-548` |
| T6 | The relay pairing's owner can stand for the install owner when the owner has no link of their own; an existing link or a revoked member stays decisive. | `src/lib/team/actor.ts:31-43` |
| T7 | Where a member may act: `workspaceScope(store, memberId).canAct(project)` is true for the active owner, and for an active member only when the project sits in a workspace they belong to. | `src/lib/team/workspaceAccess.ts:10-51` (`:34-39`) |
| T8 | Before a person's input is handed to an agent, `admitConversationMember` records that person as the conversation's latest admitted member; the browser send does it for every send, before dispatch. | `src/lib/team/authorship.ts:6-20`; `src/lib/team/store.ts:938-949`; `src/lib/runtime/http.ts:338-344` |
| T9 | The feed names a member's message through an author row claimed before the send and settled after the host admitted it; an unsettled claim leaves nothing behind. | `authorship.ts:22-80`; `src/lib/runtime/http.ts:363-378` |
| T10 | A member's browser message has origin `operator` ("typed by the human on a Viewer surface"); the member comes from the author row. `channel` has one value today, `voice-delegatus`. | `src/lib/runtime/messageOrigin.ts:23-34`, `:97-101`; `src/lib/runtime/http.ts:346-355` |
| T11 | Team events: a closed list of actions with actor, project, subject and detail; a subject title never carries message text. | `contract.ts:69-99`; `src/lib/team/events.ts:56`, `:82` |
| T12 | The bot's sign-in replies are written in the installation's language (`operatorLocale`). | `telegramSignIn.ts:96-177` |
| T13 | Nothing counts grants. A relink of the same account writes a new `linkedAt` into the same row; unlinking writes NULL; revoking sets `status` and `revoked_at`, and restoring clears them, leaving the stored link in place. After unlink-and-relink or revoke-and-restore, the pair "Telegram id, member id" reads exactly as before. | `telegramSignIn.ts:355-358`, `:468-475`; `src/lib/team/members.ts:544-567`; `src/lib/team/store.ts:569-576` |

### 2.2 The installation bot's receiver today

| # | Fact | Where |
|---|---|---|
| B1 | One receiving bot polls `getUpdates` for `message`, `edited_message`, `channel_post`, `edited_channel_post` and `my_chat_member`. No `callback_query` and no `poll_answer`: the bot reads no button presses or votes. Extra sending bots read nothing; a clone's chats are read by the relay service. | `src/lib/telegram/bot/service.ts:155`, `:957-995`, `:423-441` |
| B2 | After each committed batch the poller admits report replies, then drains them, then answers private `/start` sign-in codes. | `service.ts:980-983`, `:1022-1036` |
| B3 | Admission takes only the active owner's linked Telegram id ("Strict operator reading"); the pairing-owner fallback of T6 is not used here. | `src/lib/telegram/bot/reportReplies.ts:35-39`, `:90-91` |
| B4 | The owner's report reply: it refuses edits, bots, `sender_chat`, any `forward_*` key, `is_automatic_forward` and messages without `reply_to_message`; it then needs a report whose origin is a project manager, posted by this bot into that project's destination chat and topic, and a chat the project's workspace allows. It has no check on the chat's type, so an owner's reply in a private report chat is admitted, and media without text or caption becomes a fixed notice, covered by a regression case. | `reportReplies.ts:93-118`, `:122-125`; `reportReplies.test.ts:132-138` |
| B5 | Identity of a request is `sha256(bot:chat:message_id)`, so a redelivered update lands on the same row. The text becomes `Operator reply from Telegram:` plus the report's `[bridge ref=N]` trailer. | `reportReplies.ts:113-118` |
| B6 | The drain delivers to the project's current seat through `enqueueStructuredMessage` with origin `operator`, follows a seat rotation (withdraws an in-flight send, resends when safe), waits while the seat is busy, refuses when the chat stops being allowed, settles the owner's open report question and clears the stored text. A row whose sender is no longer the owner's linked id is skipped for good. | `reportReplies.ts:42-47`, `:132-182` (skip at `:134`) |
| B7 | Rows live in `report_replies` beside the bot's chat store as one JSON text per row with the fields `chatId?`, `key`, `botId`, `senderId`, `project`, `seq`, `text`, `state` (`pending`, `delivered` or `refused`), `refusalReason?`, `attempt`, `recipient`, `operationId`, `refused`, `revision`: no kind, no member and no admission time. A write replaces a row only when the stored text equals the exact text read earlier. The store also keeps every inbound message's text, sender name and username, never the sender's id. | `src/lib/telegram/bot/store.ts:107-123`, `:349-361`, `:273-288`, `:305-308` |
| B8 | Every message the bot sends is recorded in `relay_outbound` with its bot id (30 days); agent sends also go to `messages` with `sent_by_conversation_id`. Operator and system sends (sign-in replies) skip `messages`. | `src/lib/telegram/bot/outbound.ts:55`, `:96-113` |
| B9 | In a group with no assigned bot, a paired clone is tried first for a send; assigning a bot to the chat stops that. | `src/lib/telegram/bot/multiBot.ts:193`, `:324-343`; `service.ts:497-508` |
| B10 | A project's effective report destination is its explicit choice, else its workspace's report chat. The report chat is checked when it is written: it must be a known chat where the bot may post, and a workspace manager cannot claim the owner's private chat or a chat another workspace or project uses. A workspace's `directiveChats` is checked by nothing: a manager writes any chat names there. At admission it works only as a restriction (a non-empty list excludes every other chat), never as a binding. | `src/lib/projects/settings.ts:388-407`; `src/lib/team/workspaceDefaults.ts:9-21` (check), `:36-54` (write: only `reportChat` is checked); `src/lib/team/workspaceDefaultsRead.ts:5-9`, `:41-46`; `reportReplies.ts:122-125` |
| B11 | The bot can set a reaction on a message. | `service.ts:1128-1150` |
| B12 | The agent send route posts replies with `allow_sending_without_reply: true`, so a send whose reply target has gone posts unthreaded instead of failing. | `service.ts:1267` (also `:1507`, `:1603`); `src/app/api/telegram/bot/agent/route.ts:82-101` |
| B13 | The runtime operation behind a delivery can outlive the bot's row. A held delivery is dispatched by whichever host owns the conversation when the hold ends, and a journaled pending send dispatches on its own queue. `withdraw` can still stop either, and answers `withdrawn`, `too-late` or `unknown`. No check at dispatch asks who authorised the text. | `src/lib/runtime/structuredMessageDelivery.ts:1876-1885`, `:2313-2326`; `reportReplies.ts:66-85` |

### 2.3 Relay clone paths: owner, guest, trusted requester

| # | Fact | Where |
|---|---|---|
| R1 | A relay request carries no platform user id; `author.key` is opaque and stable per target. The one chat id it can carry is the optional `owner_delivery` (`chat_id`, reply message id, topic), which only the service supplies for its verified pairing owner. The trigger text and the requester come from the service. | `docs/design/relay.md:1500-1502`, `:1570`; `src/lib/externalRelay/protocol.ts:253-263` |
| R2 | The owner tier rests on the service's `requester.is_owner` and on a target set to owner tier; a trusted requester is an entry holding one per-target key, proven by a code the person sends to the clone; anyone else gets the restricted answer. | `src/lib/externalRelay/profile.ts:36-73`; `docs/design/relay-trusted-requesters.md` §4.2, §4.5 |
| R3 | A paired-owner entry has tier `owner` only when its pairing's owner id equals the machine owner's id. The machine owner's id is the active owner's linked Telegram id; when the active owner has no link, it is the owner id of the pairings, if every pairing names the same one. An owner without a link can therefore hold the relay owner tier. | `src/lib/externalRelay/trustedRequesters.ts:39-52`, `:73-83` |
| R4 | Guest delivery has one owner exception: a classified handoff to the project seat, valid only for an entry of tier owner. | `profile.ts:44-55` |
| R5 | Binding a relay key to a member (phase 2) is designed and not built. | `relay-trusted-requesters.md:443-452` |

### 2.4 Messenger identity designed for clones

`docs/design/per-project-relay-clone.md` §5.4 keeps the sign-in link as the strongest
proof (`:550-556`), adds a weaker clone link that needs Celestia requests C1 and
C3, and messages members only under a per-clone consent. It is about Delegatus
writing to a person, and none of it is built. This design reads the sign-in
link only, so it stays compatible: a later clone link never becomes a way in
here, as that design already says of sign-in (`:558-559`).

### 2.5 How a request reaches a conversation, and what that conversation may do

| # | Fact | Where |
|---|---|---|
| S1 | Relay seat handoff: an owner or trusted-requester relay run calls `send_message_to_orchestrator`. The quoted request, its tier and its project come from the runner's verified owner turn. The MCP text argument is appended after them as "Relay context" and carries no authority. A trusted requester's handoff to another project is refused. | `src/lib/externalRelay/ownerAuthority.ts:203-221`; `src/lib/mcp/bindings.ts:8780-8804` |
| S2 | Bot path: the Viewer itself delivers the owner's Telegram reply to the seat, with no agent in between (B6). | `reportReplies.ts:132-182` |
| S3 | A project's current seat decides its own reach. For an installation-owned seat the resolver returns no principal, whoever wrote last, and the MCP fence then skips every member check, so the seat's calls (spawn, send, the operator's personal connector it was launched with, the bot tools) carry installation authority. | `src/lib/team/workspacePrincipal.ts:76-88`; `src/lib/mcp/workspaceFence.ts:134-137`; `docs/design/workspaces.md:989-1000` |
| S4 | A seat is launched with the operator's personal Telegram connector (`telegram` MCP server) when Telegram is set up. The connector authenticates the installation, never a conversation, so no server check can tell the seat's own call on a member's behalf from the same call on the owner's. | `src/lib/orchestrator/seatCommand.ts:1346-1349`, `:1449-1454`; `src/lib/runtime/telegramConnectorEnv.ts:47-63` |
| S5 | Other conversations resolve their reach in this order: a launch binding (`launchProfile.workspace`, set when a member or a bound caller launched them), then the latest admitted member. A launch binding that is not marked as message-derived wins over any later author, an owner's browser send included. | `workspacePrincipal.ts:90-106` (`:92-97`) |
| S6 | Spawn admission resolves the caller's principal (a member actor, an in-process principal as the seat launch passes it, or the calling conversation's reach), refuses a launch into a project the principal may not act in (`workspace_forbidden`), and writes the principal into the new conversation's launch profile. A caller with no principal, such as an installation seat, writes none. A replay keeps the recorded one. | `src/lib/agent/spawnCommand.ts:167`, `:639-643`, `:742-748`, `:1139`; `src/lib/orchestrator/seatCommand.ts:337` |
| S7 | Under member reach the MCP fence admits a closed tool list (`PROJECT_TOOLS`); installation-wide tools are refused (`denied("tool")`); the `telegram_bot_*` tools need a seat grant on a message-derived binding (`seatHoldsTelegramGrant`) and a conversation a person designated for a member holds none. | `workspaceFence.ts:33-46`, `:141-150`; `src/lib/team/seatTelegram.ts:18-28` |
| S8 | Revoking a member queues a durable revocation. Its worker stops every hosted conversation whose launch binding names that member and is not message-derived, and every launch still waiting, and it keeps retrying until each target is confirmed stopped. | `src/lib/team/members.ts:544-557`; `src/lib/team/memberRevocation.ts:18-52`, `:249-288` |
| S9 | Human input to a non-owner-reach conversation must not fall back to installation reach when the author or the project permission cannot be established. | `workspacePrincipal.ts:117-127` |
| S10 | A restricted launch class already exists for relay owner runs (`ownerRelayHandoffOnly`): a profile flag persisted on the conversation, carried across recovery and migration, that fixes the Viewer-only MCP grant and a read-only sandbox. | `src/lib/accounts/migration/contracts.ts:87`, `:113-126`; `spawnCommand.ts:824`, `:836`; `src/lib/runtime/structuredRecovery.ts:587` |

### 2.6 Connector boundaries (task f128bd39)

| # | Fact | Where |
|---|---|---|
| C1 | Spawn admission resolves member reach and MCP grants independently; a teammate's role-free root launch received `["viewer","telegram"]` through the implicit root grant. | `src/lib/agent/spawnCommand.ts:742-764`, `:819-837` |
| C2 | A launch that names its servers explicitly gets exactly the named, grantable ones plus Viewer. | `src/lib/agent/mcpAllowlist.ts:161-171`; `spawnCommand.ts:415-417` |
| C3 | A delegated launch asking for `telegram` is refused unless its parent is an operator-owned seat. | `spawnCommand.ts:780-784` |
| C4 | Voice tools' MCP status returns the installation view without filtering by caller. | `src/lib/voiceTools/http.ts:80-96` |

Lane 1bc24aa3 fixes C1 and C4 for teammates and delegates and keeps the
owner's explicit grants. This design needs no part of it: the request desk
(§3.6) names its servers explicitly (C2), and its workers are delegated
launches that C3 refuses a connector.

### 2.7 External facts about Telegram

Read 2026-11-30 from `core.telegram.org` (Bot API 10.5, 2026-11-22).

- `from` is the sender; `sender_chat` is set when a message is sent on behalf
  of a chat; `forward_origin` marks forwards; `is_automatic_forward` marks
  channel posts copied into a discussion group; `via_bot` marks messages sent
  through an inline bot; `reply_to_message` is "For replies in the same chat and
  message thread"; `external_reply` may come "from another chat or forum topic";
  `message_thread_id` names a forum topic; `date` is the send time in Unix
  seconds; entities include `mention` (`@username`) and `bot_command`
  (`/start@jobs_bot`).
- A bot in privacy mode receives in groups "Commands explicitly meant for them
  (e.g., `/command@this_bot`)" and "Replies to any messages implicitly or
  explicitly meant for this bot"; an admin bot or a bot with privacy mode off
  receives all messages except other bots'. Bots cannot see other bots'
  messages unless a bot-to-bot mode is on. The pages do not say whether a
  plain `@mention` reaches a bot in privacy mode. This design does not depend on
  it (§3.3); I-4a records what a live privacy-mode bot receives.
- A Telegram user id identifies one account; Bot API updates come only from
  Telegram to the poller holding the token. Nothing in the Bot API lets a caller
  supply another user's `from.id`. Updates a stopped bot missed stay available
  to it for up to 24 hours, so a message can arrive long after it was written.
- `reply_parameters.allow_sending_without_reply: false` makes a send fail when
  the reply target is gone.

## 3. The design

### 3.1 The entry is the installation's receiving bot

Members write to the installation's receiving bot in a project's group chat.
The relay clone paths stay exactly as they are (R2-R4).

- The bot sees `from.id` (§2.7), and the team store already binds `from.id` to
  a member through a proof that cannot be forwarded (T3). Matching is one
  indexed read (T2).
- A relay request carries no platform user id (R1). Knowing a member there needs
  a per-clone code link (R5), and that link would still be per target: one more
  enrolment per member per clone, and an installation without a paired relay
  service would have no member entry at all.
- A message addressed to a clone is the relay's to answer. The bot path takes
  only messages addressed to the receiving bot (§3.3), so the two paths never
  answer the same message unless a person addresses both at once.

### 3.2 Linking: binding, proof of control, revocation, relinking

The link is today's "Link my Telegram" (T3-T5). I-4 adds no new proof. It adds
one counter, the grant (§3.2.1).

| Step | What happens | Proof or rule |
|---|---|---|
| Bind | The member, signed in, presses "Link my Telegram" on the Team page, presses Start in the bot's chat, reads the six-digit code there and types it into the same browser. | Telegram delivers the code only to the account that pressed Start; only the browser that started the challenge completes it (T3). |
| One account, one member | An account linked to someone else is refused. | `UNIQUE` column and the `taken` branch (T2, T4). |
| Revoke | The member unlinks from their own session, or the owner revokes the member. | A revoked member keeps the stored id and is never admitted (§3.5); the grant ends (§3.2.1). |
| Relink | Linking another account, or the same one again, replaces the old link in one write. | T4. The grant ends and a new one starts; requests of the old grant are refused (§3.6). |
| Restore | The owner restores a revoked member. | The grant ends and a new one starts. Requests written before the restore stay refused. |
| Owner | The owner links exactly like a member. An owner without a link is unlinked for this entry: the relay-pairing fallback (T6, R3) is not used, as B3 already decides. | The bot path has its own direct proof; a pairing proves something to the relay service only. |
| Solo install | No team store, so nobody is a member and nothing is admitted, as today. | B3 |

What changes for a person: once I-4a ships, a linked account can send requests.
The bot's link confirmation and the Team row say so (I-4d).

#### 3.2.1 The grant: one uninterrupted link and membership

A grant is the period during which one member held one Telegram link while
active. It is identified by a counter on the member's row, `members.grant_epoch`
(integer, default 0), and a start time `members.grant_since` (Unix seconds). A
database trigger on `members` raises the counter and sets the start time
whenever `telegram_user_id`, `telegram_linked_at` or `status` changes. The
trigger sits in the store, so every writer is covered: the sign-in code, the
unlink route, the revocation and restore paths (T13), another process and a raw
edit. Adding the column and the trigger is an additive migration that compiles on
the oldest SQLite the product supports (no `subsec`, no aggregate `ORDER BY`).

Every decision the Telegram side takes about a person is made against the pair
`(member id, grant_epoch)` read at that moment, and a record that names a
grant admits only while the counter is unchanged:

- Admission reads the member through `memberByTelegram`, requires `active`, and
  requires the message's `date` to be at or after `grant_since`. A message written
  before the link, relink or restore is treated as unlinked traffic and gets
  silence, however late the bot reads it (§2.7).
- A row stores the epoch it was admitted under. The drain, the dispatch check
  (§3.6) and the reply tool (§3.7) compare it with the current one and refuse on
  any difference.
- A new request after a relink or restore carries the new epoch and is admitted
  normally.

### 3.3 Admission: what enters

The receiver runs these checks in order on each `message` update of a committed
batch, before the update cursor moves (B2). The first failing check decides,
and §3.10 says what the person sees.

The owner's reply to one of the project's own reports keeps its legacy path
unchanged: the existing admission of B4 and B5, with its private-chat and
unsupported-media behaviour, runs first and decides those messages. The checks
below apply to every other message, which includes the owner's mentions and
commands and every member message (D4).

1. **A person wrote it.** `from` present, `from.is_bot === false`, no
   `sender_chat`, no `forward_origin` or other `forward_*` key, not
   `is_automatic_forward`, no `via_bot`, no `edit_date`. Edited updates are never
   read. These are B4's checks plus `via_bot`.
2. **It is addressed to the receiving bot.** In a group, one of:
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
   chat goes to step 3b. A chat bound to no project gets no answer at all.
   - 3b. In a private chat, `/start` stays sign-in (B2). Other text from a
     linked active member gets the `private_chat` line; anyone else gets nothing.
     The owner's reply to a report in a private report chat is the legacy path's.
4. **The sender is a member in a live grant.** `memberByTelegram(String(from.id))`
   (T2) finds a member whose status is `active`, and the message's `date` is at
   or after the grant's start (§3.2.1). Display names and usernames are never
   compared.
5. **The member may act in the project.** `workspaceScope(store,
   member.id).canAct(project)` (T7), the same rule the browser's project routes
   apply (`docs/workspace-human-routes.md:220`). The owner always passes.
6. **There is text.** The message text or caption, with the addressing mention
   or command removed and whitespace trimmed, is non-empty. A caption counts; the
   attachment itself is not passed on yet (I-5), and the delivered text says one
   came.
7. **There is somewhere to deliver it.** For an owner request, the project has a
   seat or a designation in progress, which the drain waits for as B6 does
   (`reportReplies.ts:53-57`). For a member request, the project's workspace
   exists and its desk can be launched or reused (§3.6).
8. **The queue has room:** fewer than 20 undelivered requests for the project.

An admitted message writes one durable row (§3.6) and the bot sets a 👀 reaction
on it, best effort, once (B11). A refused message writes no request row.

### 3.4 Which project a chat belongs to

A chat and topic belong to project P only when both are P's effective report
destination (B10), compared as resolved chat ids and exactly equal topics,
`(destination.topicId ?? null) === (message.message_thread_id ?? null)`, as B4
already does. Nothing else binds a chat. A workspace's `directiveChats` remains
what B10 says it is: a restriction that can exclude a chat from a project it
would otherwise serve (`workspaceDirectiveChatAllowed`, `reportReplies.ts:122-125`).
It never adds a chat, because a workspace manager can write any chat name into
it without the ownership and posting checks a report chat gets.

The report destination itself is verified again when intake reads it, because a
stored destination can predate a rule or come from the owner's explicit choice:
the chat must be known to the bot with posting allowed, must not be the owner's
private chat, and must not be the destination of a project in a different
workspace. I-4a exports the predicate that `assertReportDestination` already
applies (`workspaceDefaults.ts:9-21`) so both places run the same code.

Resolution, by the projects whose destination equals the message's chat and
topic:

- None: the chat is not bound. Silence, and no project-specific answer of any
  kind, including `ambiguous`. A chat that appears only in a directive list, a
  forum topic other than the destination's, and a chat that fails the check
  above all land here.
- One: that project.
- Several: a reply decides it. A reply to a report takes the report's project
  (B4's match); a reply to another message the bot sent takes the project of the
  conversation that sent it (`sent_by_conversation_id`, B8). The decided project
  must be one of the candidates, or the message gets silence. A mention or
  command with no reply answers `ambiguous`, which names no project.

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
| Delivered to | P's current seat (installation authority, as today) | The member's request desk for P (§3.6), launched with the member's reach | — | — | — |
| Text | Today's `Operator reply from Telegram:` for a reply to a report, unchanged; the request text (§3.6) otherwise | The request text, naming the member as a team member who is not the owner | — | — | — |
| Records | Author row (owner) | Author row (member), written when the host admits the delivery; nothing is written for a refused or withdrawn one | — | — | — |
| Settles the owner's open report question | Yes, as today | Never | — | — | — |
| Reach of the receiving conversation | Installation seat (S3) | Launch-bound member reach: closed desk tool list, no personal connector, no way to address a seat (§3.8) | — | — | — |
| Work the request causes | Whatever the seat does | Workers launched by the desk carry the member's launch binding durably (S6); a later author never changes it (S5) | — | — | — |
| After revocation | — | The revocation worker stops the desk and its workers (S8) | — | — | — |

The owner's request goes to the seat because the owner holds installation
authority anyway and the link proves who wrote. A member's request never reaches
a conversation with installation authority.

Who assigns these tiers is unchanged: the owner invites and revokes members, and
the owner or a workspace manager decides which workspace holds a project and
which chats it uses (B10). Telegram assigns nothing.

### 3.6 Delivery

**The row.** The `report_replies` table gains request rows. A request row holds
the identity key (B5), `kind: "request"`, bot id, chat id, topic id, message id,
sender's Telegram id, member id, grant epoch, project, recipient kind (`seat` or
`desk`), the text, state, attempt, recipient, operation id, `admittedAt`, a
`withdrawing` reason when one is set, and a refusal reason. Text is cleared when
the row settles, as today (B6). Settled rows are pruned after 7 days. New
terminal states are `expired` and `refused`; a row in a new state is never
`pending`, so a build from before this change that reads the table ignores it.

**Rows from before the change.** A row with no `kind` is a legacy owner report
reply, and the code treats a missing `kind` as `report-reply` without rewriting
the row: the reader returns the stored object as it is, because a write replaces
a row only when its stored text still equals the text read (B7), and a reader
that filled in defaults would make every later write of that row fail. A legacy
row is delivered and settled by the existing drain under the existing rules,
with its existing recipient, operation id, attempt and frozen client message id
(`bridgeDirectiveId("telegram_<key>", attempt)`, `reportReplies.ts:127-129`). The
new member-grant rules apply to rows that carry a `kind`. So an upgrade neither
drops a waiting owner reply nor sends it a second time.

**The request desk.** The first admitted request of a member in project P
launches the desk, and later requests reuse it while its record is live and was
launched for this member, this project and this grant epoch. The launch goes
through spawn admission with:

- the member's workspace principal as the launch binding, passed in process the
  way the seat launch passes its own (S6), so that the binding is persisted, wins over every later
  author (S5) and is what the revocation worker stops (S8);
- `mcpServers: ["viewer"]`, named explicitly (C2), so that no personal connector
  is configured and the implicit root grant of C1 never applies;
- a profile marker `telegramDesk` (S10 gives the precedent), persisted with the
  conversation and carried across recovery and migration like the relay marker,
  so the fence can recognise the desk and every worker below it;
- a client attempt id derived from `(project, member, grant epoch)`, so a retry
  of the launch attaches to the same conversation instead of starting a second;
- the project's own directory and the project's account rules for a member
  launch (`authorizeLaunch`, S6), which refuse a project outside the member's
  workspace with `workspace_forbidden`.

A desk is an ordinary conversation to the Viewer: it appears on the board and
its tasks, pipelines and workers are visible there. Its brief, written by the
server, says who the member is, that the thread is public, which tool answers
(§3.7) and what it may not do.

**The delivered text** for a request, composed by the server:

```text
Telegram request from <member name> (<"the installation owner" | "a team member without owner authority">)
in <chat title> for project <project>.
Request: <the text as one JSON string>
<when a reply: "In reply to: " and the replied bot message as one JSON string, at most 1000 characters>
<when a caption was given: "An attachment came with it; it was not passed on.">
The thread is visible to everyone in that chat, including people outside the team.
Answer with telegram_request_reply { request: "<request handle>", text: "..." }.
```

The member's words are a single JSON string, so they cannot start a line of
their own, fake the header, or end the message with a `[bridge ref=N]` trailer
(`src/lib/bridge/directive.ts:53-75` reads the last line only). A request row
carries no trailer.

**The hand-off** is the existing drain (B6) with its client message id
`bridgeDirectiveId("telegram_<key>", attempt)`, generalised in one place: the
drain resolves the recipient from the row (the seat for an owner request, the
desk for a member request) instead of always asking for the seat. The seat's
reservation, the runtime journal, rotation handling and busy-recipient waiting
are unchanged. The command carries an authority record,
`{source: "telegram-request", rowKey, memberId, grantEpoch, admittedAt}`, which
stays with a held delivery and with the journal entry.

**The dispatch check.** The runtime delivery path gains one synchronous check at
the moment before the host receives a command that carries such a record, at
both points B13 names (the end of a migration hold, and a journaled pending
send). It passes only when every one of these holds, read at that moment:
the member is active and `grant_epoch` equals the record's; the member may still
act in the project; the bot row is still `pending` and not withdrawing; the
row's chat is still bound to the project (§3.4); the row is younger than 24
hours; and, for a desk, the recipient conversation is the desk launched for this
member and epoch. A failing check delivers nothing and ends the operation with
the receipt `authority withdrawn` and the reason code. No state is written about
the author before the check passes: the author row (T9) is claimed before the
send and settled only after the host admitted it, so a withdrawn delivery
leaves no author.

**Withdrawal.** When the drain, the revocation worker, the unlink and relink
paths or the expiry sweep find a row whose grant, membership, access or chat has
gone, they set `withdrawing` with the reason and call `withdraw` for its
operation (B13). The result decides the row:

| `withdraw` answers | The row settles as | Why |
|---|---|---|
| `withdrawn`, or no operation was ever created | `refused` with the reason; text cleared | Nothing was delivered. |
| `too-late` | `delivered`, with the reason recorded as `after-grant-ended` | The host already holds the text. A revoked member's desk and workers are stopped by S8. An unlinked or relinked member's desk is not, and work it already started stands (§4, A13). |
| `unknown` | stays `pending` with `withdrawing` set; retried on every drain; reported as uncertain, never as refused | The operation may be delivered; the dispatch check still stops it if it has not been. |

The push (the withdrawal call) shortens the wait. The dispatch check is what
guarantees that nothing authorised by an ended grant is delivered, even when a
process stops between the revocation and the call.

**Settlement.** `delivered` when the runtime confirms delivery; `refused` as
above; `expired` after 24 hours undelivered. Only a delivered owner report reply
records the answer to the owner's report question (`reportReplies.ts:140-143`).
A refusal answers the sender as if they wrote now (§3.10).

### 3.7 The answer in the thread

A member's desk and the owner's seat answer with one tool, `telegram_request_reply
{ request, text }`, new in I-4a. The server resolves everything else from the
request row, never from arguments:

- **Who may call.** The caller conversation must be the row's recipient, or a
  conversation the row was handed to by seat rotation. A worker below the desk
  cannot call it.
- **What it posts.** One message through the receiving bot (the row's bot), into
  the row's chat and topic, as a reply to the row's message, with
  `allow_sending_without_reply: false`. A target that has gone fails with
  `reply_target_gone` and posts nothing; the tool never falls back to an
  unthreaded post (B12). The send is keyed by the caller's own client request id,
  so a retry is answered from the record.
- **While it works.** The row's grant epoch equals the member's current one, the
  member is active, the chat is still bound to the project, and the row is less
  than 24 hours old. Otherwise the tool refuses with `grant_ended`,
  `chat_unbound` or `request_expired`. The owner's row checks the owner's grant
  the same way.
- **How much.** At most five replies per request.

A desk has no other way to post: the `telegram_bot_*` tools are refused to it
(§3.8), and it holds no personal connector. The member's next reply to the
bot's answer reaches the receiver as a new request (§3.3 step 2), is checked
afresh, and goes to the same desk, so a conversation can go on. When the
request becomes work, the desk reports progress in the thread through the same
tool while the request is open, and in the Viewer afterwards.

An unavailable desk (it cannot be launched, or the member's accounts for the
project are exhausted) leaves the row `pending` under the existing busy-recipient
wait, and expiry after 24 hours answers `expired`. Nothing is answered from a
conversation with wider reach.

### 3.8 What a member's message can trigger, and what it never can

**It can** put a request in front of the member's desk for P. The desk then does
what a member's own browser conversation does inside that member's reach: it
answers a question in the thread, creates a task on P's board, and starts a
worker or a pipeline in P. Workers and pipelines it starts carry the member's
launch binding (S6). Pending requests follow a desk replacement
(a new epoch launches a new desk). No request is handed to another project.

**The desk's closed list.** A conversation with the `telegramDesk` marker, and
every conversation below one (the fence resolves the marker through the same
ancestry walk as the principal), may call only: `spawn_agent`, `create_task`,
`update_task`, `create_pipeline`, `pipeline_action`, `pipeline_checks`,
`link_task_to_pipeline`, `stage_report`, `leave_lesson` (project scope),
`get_task`, `list_tasks`, `get_pipeline`, `list_pipelines`, `board_snapshot`,
`list_conversations`, `get_conversation`, `conversation_messages`,
`search_transcripts`, `search_memory`, `agent_activity`, `message_receipt`, and
`send_message` or `conversation_action` toward its own descendants. For the
desk itself, `telegram_request_reply` is added (§3.7). Everything else in the
fence's vocabulary is refused with `workspace_forbidden (desk-tool)`: the
installation-wide tools, which S7 already refuses, and every seat-addressed tool
in `PROJECT_TOOLS`, so a desk cannot ask the seat to do what it may not. A new
tool is refused for the desk until the list names it.

**It never can**, each kept by a server check:

| Never | Kept by |
|---|---|
| Start an agent or grant a tool by itself | The receiver only writes a row and enqueues a message to a conversation (§3.6). |
| Reach a project the sender cannot act in | `canAct` at admission, the dispatch check and the reply tool (§3.3 step 5, §3.6, §3.7); the desk's launch binding, which spawn admission applies to every launch under it (S6). |
| Reach an installation-authority conversation | The desk's closed list refuses every tool that addresses a seat, and the fence refuses any call whose target resolves to a current seat when the caller carries the marker. |
| Use an owner-only operation | The closed list, which excludes the tools the installation-wide fence already refuses (S7), including deployment, account, relay and voice administration. |
| Read or write the owner's personal Telegram connector | The desk is launched with `mcpServers: ["viewer"]` (C2), and a delegated worker asking for `telegram` is refused (C3). |
| Read or send in any other chat through the bot | `telegram_bot_*` is refused to the desk and below (it holds no seat grant, S7), and `telegram_request_reply` takes no chat argument. |
| Pass as the owner | The author row, the launch binding and the server-written header name the member; the text is one JSON string (§3.6). |
| Keep authority after a later author | The launch binding wins over every later author, an owner's browser send included (S5); the dispatch check does not read latest-author state. |
| Settle the owner's open report question | Only a delivered legacy owner row records the answer (§3.6). |
| Approve a confirmation (file sends, trusted requesters, voice tools) | Those need the owner's own browser session (`authenticatedOwner`, `src/lib/team/actor.ts:59-77`); a Telegram message is no session. |
| Answer a decision form or a prototype review | Those are answered on the board, or by the relay owner's reply through the relay path (`docs/guide/telegram.md:153-156`); this receiver reads no button presses or votes (B1). |
| Become a relay owner turn or a trusted requester | The bot path never writes the relay store; those paths keep their own proofs (R2-R4). |

**What stays outside this boundary.** The owner's own requests go to the seat,
and the seat's own tool use stays as S3 and S4 describe. A member in the browser
can still write to the seat, as since #4158; that is the existing product
decision and this design leaves it as it is. What changes is that Telegram, whose
answers are public in a group, no longer adds a second route to the seat.

### 3.9 Audit trail

| Record | Holds | Kept |
|---|---|---|
| Team event `telegram.request` (new action, T11) | Actor member, project, subject = the recipient conversation, detail `{ state, reason, recipientKind }` for delivered, refused, expired or delivered after the grant ended | As team events |
| Team event `telegram.request_refused` (new action) | A linked member refused at admission: actor member, project when known, detail `{ reason }` | As team events |
| Request row (§3.6) | Ids, grant epoch, state, reason; text until settled | 7 days after settling |
| Fixed-line ledger (§3.10) | Chat id, sender's Telegram id, reason, time | 24 hours |
| The recipient's feed | The delivered text under the member's name (T9) | As the transcript |
| Reply record | Each `telegram_request_reply` post through the existing outbound records (B8), with the desk as sender | As B8 |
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
| `ambiguous` | Chat serves several projects and a mention has no reply (status) | This chat serves several projects. Reply to a report of the project you mean. | Цей чат обслуговує кілька проєктів. Відповідайте на звіт того проєкту, який маєте на увазі. |
| `anonymous` | `sender_chat` set, addressed (status) | Requests sent on behalf of a group or channel are not taken. Write as yourself. | Прохання від імені групи чи каналу я не беру. Напишіть від себе. |
| `forwarded` | Forwarded and addressed (status) | Forwarded messages are not taken as requests. Write the request yourself. | Переслані повідомлення я не беру як прохання. Напишіть прохання самі. |
| `private_chat` | Linked active member, private chat (status) | Write requests in your project's chat, mentioning me or replying to my message. | Пишіть прохання в чаті свого проєкту: згадайте мене або відповідайте на моє повідомлення. |
| `empty` | Nothing left after the mention (request) | Write the request after the mention. | Напишіть прохання після згадки. |
| `media_only` | No text or caption (request) | I can pass on text only for now. Write the request in words. | Поки що я передаю лише текст. Напишіть прохання словами. |
| `no_seat` | An owner request in a project with no seat (request) | This project has no orchestrator in Delegatus yet, so the request was not passed on. | У цього проєкту ще немає оркестратора в Delegatus, тож прохання не передано. |
| `queue_full` | 20 requests waiting (request) | Too many requests are waiting for this project's orchestrator. Try again in a while. | Оркестратора цього проєкту чекає забагато прохань. Спробуйте трохи пізніше. |
| `expired` | Undelivered for 24 hours (request) | Your request waited a day and was not delivered. Write it again if it still matters. | Ваше прохання чекало добу й не було доставлене. Напишіть його ще раз, якщо воно ще актуальне. |
| delivery recheck failed | Status changed while waiting | The line the sender would get if they wrote now (`not_member` or `no_access`) | Так само |
| not addressed, a chat bound to no project, stranger in a private chat, edits, bots, a message written before the current grant | — | Silence | Тиша |

A message the legacy path of B4 refuses keeps its legacy outcome, which is
silence.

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
| A6 | Replay | Redelivered updates after a crash; resending an old request; a message written under an earlier link read late | The row key is `sha256(bot:chat:message_id)`, so a redelivery lands on the same row; a resend is a new message from the same member, who is accountable for it; a message dated before the current grant is refused | B5, §3.2.1 |
| A7 | Edits | Edit an admitted message to change what was asked, or edit a stranger's text into a request | Edits are never read; the delivered text is frozen at admission | §3.3 step 1 |
| A8 | Group chats with outsiders | A non-member asks the bot to do something | Refused with `not_member` once per 24 hours; never delivered | §3.3, §3.10 |
| A9 | The answer leaks into a group | The desk answers with private details in a thread that outsiders read | The desk has only what the member's reach gives (§3.8) and no connector; the delivered text says the thread is public | §3.6, §3.8 |
| A10 | Chat binding by a manager | A workspace manager adds a foreign chat to the workspace's directive list, or a topic of another project's forum, to make it an intake route | Only a verified report destination in the exact topic binds a chat; a directive list binds nothing; a chat with no destination gets silence and no project answer | §3.4 |
| A11 | Cross-project reach | A member of workspace A replies to a report of a project in workspace B in a shared chat | The reply's project is B; `canAct(B)` fails; `no_access`. A reply whose project is outside the chat's candidates gets silence | §3.4, §3.3 step 5 |
| A12 | Revoked member mid-conversation | Keep writing after revocation; rely on requests queued or journaled | Admission refuses; the dispatch check refuses any command whose grant ended; withdrawal stops a held or journaled operation; the revocation worker stops the desk and its workers | §3.6, S8 |
| A13 | Unlink, relink, or revoke-and-restore while queued | Requests from the old link keep going; the same account relinked looks identical | The row's grant epoch must equal the member's current one at the drain, at dispatch and at every reply; the trigger raises the epoch on every writer. Work a desk already started when the member only unlinked stands, and the owner can revoke the member to stop it | §3.2.1, §3.6 |
| A14 | The owner's connector through a member's request | Ask for a read of the owner's personal chats | No conversation that receives a member's request holds the connector or a way to a conversation that does | §3.8 |
| A15 | An unrelated chat through the bot | Ask the desk to read or post in another chat | `telegram_bot_*` is refused to the desk; the reply tool takes no chat | §3.8, §3.7 |
| A16 | Prompt injection against the header | End the request with a fake `[bridge ref=N]` line or a fake header | The text is one JSON string; request rows carry no trailer | §3.6 |
| A17 | Settling the owner's question | Reply to a report so that the owner's open question counts as answered | Only legacy owner rows record the answer | §3.6 |
| A18 | Flooding | Make the bot spam the group with refusals; flood a desk | Status lines once per sender, chat and reason per 24 hours; at most 20 queued requests per project; at most five replies per request; per-member limits are I-4b | §3.10, §3.3 step 8, §3.7 |
| A19 | Both bots addressed | Mention the receiving bot and a clone in one message | Both paths may answer; each still applies its own identity rules | §3.1 |
| A20 | Bot token theft | Use a stolen token to read updates or post as the bot | The token cannot forge inbound `from.id`; a second reader shows as `another_reader` or `webhook_elsewhere` on the Telegram panel; the token stays in the owner-only store | `service.ts:996-1003` |
| A21 | A member's account taken over in Telegram | Act through a member's hijacked Telegram account | Outside Delegatus' control; the member unlinks from their session, or the owner revokes them, and A12 applies | T5 |
| A22 | Reply target gone | Delete the message so the answer lands elsewhere | The reply tool posts with `allow_sending_without_reply: false` and fails closed | §3.7 |
| A23 | Upgrade in flight | A waiting owner reply is dropped or sent twice when the store is reopened by the new build | Legacy rows keep their shape, recipient and operation identity and the legacy rules | §3.6 |

## 5. Decisions recorded here

- **D1. Entry through the receiving bot only** (§3.1). Members' requests through
  relay clones wait for a member link per clone (§8).
- **D2. A member's request goes to a request desk bound to that member's
  reach, never to the installation seat.** The reason: the seat keeps
  installation authority whoever writes to it (S3), its personal connector
  cannot be fenced per message (S4), and its answers can be posted into a
  group that outsiders read. A server-enforced boundary has to hold before any
  delivery, and a launch binding with a closed tool list is the mechanism the
  product already enforces and revokes (S5, S6, S8). The plan's picture
  of "the orchestrator answers" is met by a desk that answers, creates tasks and
  starts work inside the member's reach. A seat that answers members under a
  per-turn fence is deferred (§8). Browser behaviour toward the seat is not
  changed.
- **D3. No per-chat switch.** A chat takes members' requests when it is a
  project's verified report destination (§3.4). The owner or a workspace manager
  stops it by changing the destination, by moving the project out of the
  member's workspace, or by revoking the member.
- **D4. The owner's reply to a report keeps its exact text, trailer, private
  chat and media behaviour** (B4, B5). The legacy path runs first and decides
  those messages. The owner's other messages, and every member message, use the
  request rows.
- **D5. Grants are counted in the team store by trigger** (§3.2.1), because the
  link, the unlink, the revocation and the restore are written by several
  paths, and a counter kept by one of them would let another's change go
  unnoticed.

## 6. Implementation slices

Each slice runs its touched test files by path in an isolated state directory
and passes the pre-push hook. Fixtures use invented Telegram ids, chat ids and
names that match no real account. A case that guards the boundary is shown
failing on main before the change and passing after it.

### Slice I-4a (next): a linked member's request reaches the member's desk and is answered in the thread

Depends on lane 1bc24aa3 (f128bd39) having merged, because both change
`src/lib/agent/spawnCommand.ts`. The slice lands in this order inside one pull
request, and the last commit is the one that turns member requests on; the
earlier commits are tested without any Telegram input:

1. The grant counter (§3.2.1).
2. The desk marker, its closed tool list and the seat-addressing refusal (§3.8).
3. The reply tool (§3.7) and the dispatch check with withdrawal (§3.6).
4. Intake, rows, lines and the drain's recipient (§3.3, §3.4, §3.6, §3.10).

Touched files:

- `src/lib/team/store.ts`, `src/lib/team/contract.ts`: `grant_epoch` and
  `grant_since` on `members`, the trigger, a read of both for one member; the
  event actions in `src/lib/team/events.ts`.
- `src/lib/telegram/bot/reportReplies.ts`: the legacy path stays; a sibling
  `src/lib/telegram/bot/memberRequests.ts` holds admission (§3.3), the chat map
  (§3.4), request text, rechecks, expiry and withdrawal, with shared ports; the
  drain resolves its recipient from the row.
- `src/lib/telegram/bot/store.ts`: `kind`, member id, grant epoch, `admittedAt`,
  `withdrawing` and reason on rows, read without rewriting legacy rows; the
  fixed-line ledger table with 24-hour pruning in `retain`.
- `src/lib/telegram/bot/service.ts`, `src/app/api/telegram/bot/`: pass the
  receiving bot's id and username; send fixed lines and the reaction (B11); the
  bound reply send and its route.
- `src/lib/mcp/workspaceFence.ts`, `src/lib/mcp/bindings.ts`: the desk list,
  the seat-addressing refusal, `telegram_request_reply`.
- `src/lib/accounts/migration/contracts.ts`, `src/lib/agent/spawnCommand.ts`,
  `src/lib/runtime/structuredRecovery.ts`: the `telegramDesk` profile marker,
  carried as `ownerRelayHandoffOnly` is (S10); `spawnCommand.ts` accepts it only
  from the in-process desk launcher.
- `src/lib/runtime/structuredMessageDelivery.ts`: the authority record on the
  command and the one dispatch check at both dispatch points (B13).
- `src/lib/team/memberRevocation.ts`: confirm the desk and its workers are
  targets (S8), plus a call to withdraw the member's pending requests.
- `src/lib/team/workspaceDefaults.ts`: export the destination predicate.
- `src/lib/team/authorship.ts` (or a sibling): author claim for a derived client
  message id.
- Fixed lines in `src/lib/team/telegramSignIn.ts` (strings only, beside the
  existing replies) or a new `src/lib/telegram/bot/requestLines.ts`, en and uk.
- Tests: `reportReplies.test.ts`, a new `memberRequests.test.ts`, a store test
  for the trigger, a fence test, a delivery test and a spawn test, each
  in the existing file of its area where there is one.
- Docs: `docs/guide/telegram.md:44-46` (today it says only the owner's reply
  reaches the orchestrator) and `docs/design/telegram-bot-account.md`, one
  paragraph each.

Acceptance, one case per kind of input (each names the branch it must catch).

Boundary, shown with a member's desk conversation holding an open request:

1. **Owner-only operation refused.** From the desk, and from a worker the desk
   starts, an installation-wide call (`account_limits`, `deploy_exact_sha`,
   `relay_trusted_requesters`) is refused `workspace_forbidden`; the same calls
   from the owner's seat succeed in the same run.
2. **Personal connector refused.** The desk's persisted launch profile lists
   `["viewer"]` only; a worker the desk starts and asks for `telegram` is
   refused; the desk calling `telegram_bot_chats` and `telegram_bot_messages` is
   refused. The owner's seat keeps its connector.
3. **No way to a seat.** From the desk and below, `send_message`,
   `send_message_to_orchestrator` and `ask_orchestrator_in_parallel` aimed at
   the project's installation seat are refused; `send_message` to the desk's own
   worker succeeds.
4. **The intended reply succeeds and nothing else posts.** The desk's
   `telegram_request_reply` posts one threaded message in the row's chat and
   topic as a reply to the row's message through the row's bot; a send aimed at
   a different chat, with another request's handle, or by a worker below the desk,
   is refused. A deleted reply target posts nothing (`reply_target_gone`).
5. **Authority survives a later author.** Queue an owner browser send to the
   desk while a member's turn runs, then call an owner-only tool and ask for the
   connector: both stay refused, and the dispatch check reads no author state.
   A worker the desk launched keeps its persisted member binding across the
   owner's send, a launch retry and a resume; a launch into a project outside the
   member's workspace is refused at admission.

Admission and binding:

6. **Owner reply to a report** delivers byte-identical text and trailer to
   today's and settles the report question; a reply in a private report chat and
   a voice-only reply (exact existing notice and trailer) behave as on main. The
   member path refuses a private chat.
7. **Owner mention or `/ask@bot`** in a bound chat is delivered to the seat as a
   request with the owner header; no trailer.
8. **Member mention, `/ask@bot`, and reply to any bot message** go to that
   member's desk with the member header and an author row once the host admits
   the delivery; none records a report answer. Two members get two desks.
9. **Strangers, revoked members, unlinked owners** in a bound group get
   `not_member` once in 24 hours and silence on a second message in the window;
   a chat bound to no project and a private chat get silence.
10. **Chat binding.** With project B's report destination in topic 10 of a forum
    and B's directive list empty, a workspace-A manager adds the chat to A's
    directive list: an addressed message in topic 11 gets silence and no project
    answer; so does a message in a chat that appears only in a directive list; a
    reply whose project is outside the candidates gets silence; a destination
    that fails the read-time check (owner's private chat, another workspace's
    chat) binds nothing.
11. **Linked member without access** gets `no_access`; a member of workspace A
    replying to a project-B report in a shared chat gets `no_access`.
12. **Forwarded, anonymous-admin, `via_bot`, edited and bot messages** are never
    delivered; the first two answer their line.
13. **Ambiguous chat** answers `ambiguous` for a mention and resolves a reply by
    the replied message's project.

Grants, dispatch and restart:

14. **Grant transitions between two drain passes.** Unlink then relink of the
    same account, and revoke then restore of the member, each refuse the waiting
    row and a message dated before the new grant start, and each admit a fresh
    request under the new grant. Message dates are derived from the stored
    `grant_since`, so no real clock is read.
15. **Held and journaled operations.** Admit a request, pause it after the
    journal accepts it, then revoke the member, unlink, let the row expire,
    and resume delivery, once for a migration hold and once for a journaled send,
    restarting the real process before the resume: zero deliveries, the receipt
    reads `authority withdrawn` with the reason, the row is `refused` or
    `expired`, and the desk is stopped for a revocation. An operation the host
    already holds settles `delivered` with `after-grant-ended`; one whose
    withdrawal is uncertain stays `pending` with the reason and is not reported
    as refused.
16. **Seat rotation and crash:** an owner request admitted before a seat rotation
    is delivered once to the successor; a redelivered batch after a simulated
    crash adds no second row and no second delivery; the test reopens the real
    store in a new process.
17. **Upgrade:** a store written by the current build holds a legacy owner row
    never sent and one in flight (recipient and operation id set); reopened by
    the new build, each is delivered or settled once under its own recipient and
    frozen client message id, and neither row's stored text changes on read.
18. **Header injection:** a member text ending in `[bridge ref=1]` and one
    containing a forged header line arrive as one JSON string and settle no
    report.
19. **Full conversation:** request, threaded answer, member's follow-up reply,
    second answer; plus the defined outcomes for an unavailable desk (row
    `pending`, then `expired` with its line), a revoked member (`grant_ended`)
    and a deleted target. The 21st waiting request gets `queue_full`.
20. **Poll cost:** a batch with no addressed human message makes no read of the
    report log, project settings or workspace rows (counting ports).
21. **Live observation, recorded in the PR:** with a scratch bot in privacy mode
    in a scratch group, whether a plain `@mention` is delivered; `/ask@bot` and a
    reply are delivered either way. Without a scratch bot token the PR says the
    observation is missing; the design works either way (§3.3 step 2).

### Slice I-4d: "from Telegram" in the feed, and the link text says what it enables

`MessageChannel` gains `telegram` (`src/lib/runtime/messageOrigin.ts:97-101`),
stamped by I-4a's delivery and drawn in the recipient's feed as "<member> · from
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

Revision 1 listed a slice I-4c that told a seat when a member who had asked was
revoked. It is cut: the seat no longer receives members' requests, and the
revocation worker already stops the desk and its workers (S8).

## 7. Validation against the requirement

| Requirement | Where it holds |
|---|---|
| Delegatus knows who wrote | `from.id` against the sign-in link in a live grant (§3.2.1, §3.3 step 4); the author row and header name the member (§3.6) |
| … and what they may do | The authority table (§3.5) and the never-list with its checks (§3.8) |
| Only team members who linked their Telegram (4.1) | §3.3 steps 4-5 |
| An outsider gets one reply asking them to get an invitation (4.1) | `not_member`, once per 24 hours (§3.10) |
| Mentioning the bot or replying to its message | §3.3 step 2, with `/ask@bot` as the form privacy mode documents |
| The request reaches Delegatus, which can start work | §3.6; I-4a acceptance 8 and 19 |
| The answer comes back in the same thread | §3.7; I-4a acceptance 4 and 19 |
| Who asked and from where, in Delegatus | Author row and header in I-4a; the "from Telegram" label in I-4d |
| Accepted requests can start agents; outsiders must not | §3.8, §4 A8, A14 |
| Connectors do not cross member boundaries (f128bd39) | The desk's explicit grant and closed list for the work a member's request causes (§3.8, I-4a acceptance 1-3); lane 1bc24aa3 for member launches elsewhere |

## 8. Deferred — not currently justified

- **The installation seat answering members directly.** It needs authority per
  turn (a conversation's calls judged by who wrote its newest input) and a
  connector that authenticates a conversation (S3, S4). The desk gives members
  the entry without either.
- **Members through relay clones.** Needs a per-clone code link from a relay key
  to a member (`docs/design/relay-trusted-requesters.md` §5.2) and adds an
  enrolment per member per clone; installations without a paired relay service
  gain nothing from it.
- **Requests in a private chat with the bot.** The plan's picture is the project
  chat, and a private chat names no project. A member gets `private_chat`.
- **Photos, files and voice messages** (plan item I-5). A caption is passed on
  as text with a note.
- **Per-member and per-installation limits** (plan item I-4b). The 20-request
  queue bound, the five-reply bound and the installation's worker cap hold until
  then.
- **Chat scoping of the seat's Telegram bot tools.** The operator decided on
  2026-11-11 that a seat keeps every chat; this design does not reopen it.
- **Refusing a stale owner row on relink.** A legacy owner row whose sender is
  no longer the owner's linked id waits as it does today (B6); changing that
  belongs to a separate fix.
- **Replies to messages posted by a clone or another sending bot.** They never
  reach the receiver (§3.4); the per-chat bot choice covers it.
- **Accepting edits** as corrections to a waiting request.
- **A per-chat switch** for members' requests (D3).
- **Slack or other messengers.** The identity column is Telegram's; a second
  messenger needs its own proof first.
- **A Telegram-side agent** that answers simple questions before a desk sees
  them. The desk answers in the thread; a second agent would add a second
  authority to keep in step.
