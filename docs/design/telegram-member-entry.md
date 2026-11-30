# Telegram entry for team members

Status: design only, no product code. Slice I-4 of the approved MVP v2 plan.
Revision 3 answers the second security review. Revision 2 had replaced the
project orchestrator with an independent member desk; revision 3 restores the
orchestrator as the receiver and the only free-text speaker in the group, and
keeps the desk as the member's bounded working turn (§3.6). Every code
reference was read on `origin/main` at `579086aea7` (2026-11-30).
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
  In Delegatus the conversation shows who asked and from where. The pinned task
  names the project orchestrator as the receiver.

**The pinned outcome for this slice.** A linked team member writes to Delegatus
in Telegram, and Delegatus knows who they are and what they may do. This
unblocks delivering members' requests to the project orchestrator (I-4a).

**How revision 3 reads "the orchestrator receives".** Every admitted request
reaches the project's current orchestrator (the seat) as a server-written,
quoted handoff that carries no authority (§3.6), and the orchestrator is the
only conversation that may post free text to the group (§3.9). The member's own
working turn runs in a request desk, a separate conversation that holds only
the member's reach, on one project, inside a process boundary that denies
installation credentials (§3.7). The desk is an addition forced by the
security review: the seat holds installation authority whoever writes to it
(S3, S4), so the member's turn cannot run there. The destination the operator
named is kept; no scope is replaced.

**Should this be built?** Yes. The operator named the chat entry as the core of
the delegation they want, and decision 3.1 puts it in MVP v2. Most of the
machinery exists: the identity link (§2.1), a durable receiver that already
delivers the owner's replies to the seat (§2.2), the launch-bound member reach
that spawn admission persists (§2.5), the revocation worker that stops such
work (§2.5) and a dispatch authorization hook that the owner relay already uses
(§2.7). The design adds one grant counter, one launch class with a process
boundary, one reply tool bound to a request and one dispatch check. It adds no
new identity proof and no new screen.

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
#3756 and #3710 touch `src/lib/agent/spawnCommand.ts` (rebase only; I-4a-2 adds
one launch marker there, §6); several touch `src/lib/i18n/en.ts` and `uk.ts`
(rebase only).

## 2. What exists on main

### 2.1 Team members, sessions and Telegram identity (#2243)

| # | Fact | Where |
|---|---|---|
| T1 | A member has `role` owner or member, `status` active or revoked, and at most one Telegram link `{userId, username, firstName, linkedAt}`. | `src/lib/team/contract.ts:13-36` |
| T2 | The link lives in `members.telegram_user_id`, `UNIQUE`, in `team/team.sqlite`; `memberByTelegram` is one indexed read. | `src/lib/team/store.ts:324-337`, `:551-553` |
| T3 | Linking: the member's browser starts a challenge and gets a deep link; whoever presses Start receives a six-digit code; only the browser holding the challenge's proof can complete it by typing the code back. The proof is a bearer secret: whoever holds it and the code completes the link. The bot tells the person who got the code never to share it. "Pressing Start is not consent." | `src/lib/team/telegramSignIn.ts:20-42`, `:96-125`, `:216-255` |
| T4 | An account already linked to another member is refused (`taken`); a new link replaces the member's old one in one write and records `telegram.linked`. | `telegramSignIn.ts:341-359` |
| T5 | Unlinking is the member's own action from their session and records `telegram.unlinked`. The owner can revoke any member except the owner. | `telegramSignIn.ts:468-476`; `src/app/api/team/telegram/route.ts:10-25`; `src/lib/team/members.ts:544-548` |
| T6 | The relay pairing's owner can stand for the install owner when the owner has no link of their own; an existing link or a revoked member stays decisive. | `src/lib/team/actor.ts:31-43` |
| T7 | Where a member may act: `workspaceScope(store, memberId).canAct(project)` is true for the active owner, and for an active member only when the project sits in a workspace they belong to. | `src/lib/team/workspaceAccess.ts:10-51` (`:34-39`) |
| T8 | Before a person's input is handed to an agent, `admitConversationMember` records that person as the conversation's latest admitted member; the browser send does it for every send, before dispatch. | `src/lib/team/authorship.ts:6-20`; `src/lib/team/store.ts:938-949`; `src/lib/runtime/http.ts:338-344` |
| T9 | The feed names a member's message through an author row claimed before the send and settled after the host admitted it; an unsettled claim leaves nothing behind. | `authorship.ts:22-80`; `src/lib/runtime/http.ts:363-378` |
| T10 | A member's browser message has origin `operator` ("typed by the human on a Viewer surface"); the member comes from the author row. `channel` has one value today, `voice-delegatus`. Agent origins carry a `role` token. | `src/lib/runtime/messageOrigin.ts:23-34`, `:97-101`; `src/lib/runtime/http.ts:346-355` |
| T11 | Team events: a closed list of actions with actor, project, subject and detail; a subject title never carries message text. | `contract.ts:69-99`; `src/lib/team/events.ts:56`, `:82` |
| T12 | The bot's sign-in replies are written in the installation's language (`operatorLocale`). | `telegramSignIn.ts:96-177` |
| T13 | Nothing counts grants. A relink of the same account writes a new `linkedAt` into the same row; unlinking writes NULL; revoking sets `status` and `revoked_at`, and restoring clears them, leaving the stored link in place. After unlink-and-relink or revoke-and-restore, the pair "Telegram id, member id" reads exactly as before. | `telegramSignIn.ts:355-358`, `:468-475`; `src/lib/team/members.ts:544-567`; `src/lib/team/store.ts:569-576` |
| T14 | `confirmTelegram` accepts a link challenge that is open, with the right code and an active member. It compares no link generation. `unlinkTelegram` clears only the stored link and leaves open challenges alone, so a challenge started before an unlink can complete afterwards and write a new link. | `telegramSignIn.ts:317-359`, `:468-475` |

### 2.2 The installation bot's receiver today

| # | Fact | Where |
|---|---|---|
| B1 | One receiving bot polls `getUpdates` for `message`, `edited_message`, `channel_post`, `edited_channel_post` and `my_chat_member`. No `callback_query` and no `poll_answer`: the bot reads no button presses or votes. Extra sending bots read nothing; a clone's chats are read by the relay service. | `src/lib/telegram/bot/service.ts:155`, `:957-995`, `:423-441` |
| B2 | After each committed batch the poller admits report replies, then drains them, then answers private `/start` sign-in codes. | `service.ts:980-983`, `:1022-1036` |
| B3 | Admission takes only the active owner's linked Telegram id ("Strict operator reading"); the pairing-owner fallback of T6 is not used here. | `src/lib/telegram/bot/reportReplies.ts:35-39`, `:90-91` |
| B4 | The owner's report reply: it refuses edits, bots, `sender_chat`, any `forward_*` key, `is_automatic_forward` and messages without `reply_to_message`; it then needs a report whose origin is a project manager, posted by this bot into that project's destination chat and topic, and a chat the project's workspace allows. It has no check on the chat's type, so an owner's reply in a private report chat is admitted, and media without text or caption becomes a fixed notice, covered by a regression case. The stored message type names only `reply_to_message.message_id`; the sender of the replied message is read from the raw update. | `reportReplies.ts:93-118`, `:122-125`; `reportReplies.test.ts:132-138`; `src/lib/telegram/bot/store.ts:35-52` |
| B5 | Identity of a request is `sha256(bot:chat:message_id)`, so a redelivered update lands on the same row. The text becomes `Operator reply from Telegram:` plus the report's `[bridge ref=N]` trailer. | `reportReplies.ts:113-118` |
| B6 | The drain delivers to the project's current seat through `enqueueStructuredMessage` with origin `operator`, follows a seat rotation (withdraws an in-flight send, resends when safe), waits while the seat is busy, refuses when the chat stops being allowed, settles the owner's open report question and clears the stored text. A row whose `senderId` differs from the owner's currently linked id is skipped. The test is plain equality of ids, so it becomes true again when the same account is relinked, and a row waiting from before an unlink then resumes. | `reportReplies.ts:42-47`, `:126-182` (equality at `:134`) |
| B7 | Rows live in `report_replies` beside the bot's chat store as one JSON text per row with the fields `chatId?`, `key`, `botId`, `senderId`, `project`, `seq`, `text`, `state` (`pending`, `delivered` or `refused`), `refusalReason?`, `attempt`, `recipient`, `operationId`, `refused`, `revision`: no kind, no member and no admission time. A write replaces a row only when the stored text equals the exact text read earlier. The store also keeps every inbound message's text, sender name and username, never the sender's id. It records `can_read_all_group_messages` from `getMe` and when it turned on. | `src/lib/telegram/bot/store.ts:107-123`, `:349-361`, `:273-288`, `:305-308`, `:380-409`; `service.ts:160`, `:625` |
| B8 | Every message the bot sends is recorded in `relay_outbound` with its bot id (30 days); agent sends also go to `messages` with `sent_by_conversation_id`. Operator and system sends (sign-in replies) skip `messages`. | `src/lib/telegram/bot/outbound.ts:55`, `:96-113` |
| B9 | In a group with no assigned bot, a paired clone is tried first for a send; assigning a bot to the chat stops that. | `src/lib/telegram/bot/multiBot.ts:193`, `:324-343`; `service.ts:497-508` |
| B10 | A project's effective report destination is its explicit choice, else its workspace's report chat. A workspace's `directiveChats` is checked by nothing: a manager writes any chat names there. At admission it works only as a restriction (a non-empty list excludes every other chat), never as a binding. | `src/lib/projects/settings.ts:388-407`; `src/lib/team/workspaceDefaultsRead.ts:5-9`, `:41-46`; `reportReplies.ts:122-125` |
| B11 | The bot can set a reaction on a message. | `service.ts:1128-1150` |
| B12 | The agent send route posts replies with `allow_sending_without_reply: true`, so a send whose reply target has gone posts unthreaded instead of failing. | `service.ts:1267` (also `:1507`, `:1603`); `src/app/api/telegram/bot/agent/route.ts:82-101` |
| B13 | The report-destination predicate is actor-dependent. `assertReportDestination` first requires workspace manager authority, then returns at once when the actor is the owner (`:10-11`; the explicit-project variant returns at `:30`), so an owner-written destination is never checked for reservation; the reservation test (owner's private chat, another workspace's defaults, directive chats and project destinations) runs only for a non-owner actor. Posting permission is checked in a different place, `setWorkspaceDefaults` (`:41-49`), and only for the workspace default, not for an explicit project choice. | `src/lib/team/workspaceDefaults.ts:9-21`, `:25-34`, `:41-49` |
| B14 | The seat-channel withdrawal maps the runtime operation statuses `delivering`, `applying`, `delivered`, `applied`, `answered`, `turn-started`, `steered` and `uncertain` all to `too-late`, so `too-late` covers confirmed delivery and an operation whose outcome is unknown. | `src/lib/orchestrator/seatChannel.ts:153-165` |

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
| S1 | Relay seat handoff: an owner or trusted-requester relay run calls `send_message_to_orchestrator`. The quoted request, its tier and its project come from the runner's verified owner turn. The MCP text argument is appended after them as "Relay context" and carries no authority. A trusted requester's handoff to another project is refused. This is the product's existing pattern for a less-privileged person's request reaching the seat as quoted data. | `src/lib/externalRelay/ownerAuthority.ts:203-221`; `src/lib/mcp/bindings.ts:8780-8804` |
| S2 | Bot path: the Viewer itself delivers the owner's Telegram reply to the seat, with no agent in between (B6). | `reportReplies.ts:132-182` |
| S3 | A project's current seat decides its own reach. For an installation-owned seat the resolver returns no principal, whoever wrote last, and the MCP fence then skips every member check, so the seat's calls (spawn, send, the operator's personal connector it was launched with, the bot tools) carry installation authority. | `src/lib/team/workspacePrincipal.ts:76-88`; `src/lib/mcp/workspaceFence.ts:134-137`; `docs/design/workspaces.md:989-1000` |
| S4 | A seat is launched with the operator's personal Telegram connector (`telegram` MCP server) when Telegram is set up. The connector authenticates the installation, never a conversation, so no server check can tell the seat's own call on a member's behalf from the same call on the owner's. | `src/lib/orchestrator/seatCommand.ts:1346-1349`, `:1449-1454`; `src/lib/runtime/telegramConnectorEnv.ts:47-63` |
| S5 | Other conversations resolve their reach in this order: a launch binding (`launchProfile.workspace`, set when a member or a bound caller launched them), then the latest admitted member. A launch binding that is not marked as message-derived wins over any later author, an owner's browser send included. | `workspacePrincipal.ts:90-106` (`:92-97`) |
| S6 | Spawn admission resolves the caller's principal (a member actor, an in-process principal as the seat launch passes it, or the calling conversation's reach), refuses a launch into a project the principal may not act in (`workspace_forbidden`), and writes the principal into the new conversation's launch profile. A caller with no principal, such as an installation seat, writes none. A replay keeps the recorded one. | `src/lib/agent/spawnCommand.ts:167`, `:639-643`, `:742-748`, `:1139`; `src/lib/orchestrator/seatCommand.ts:337` |
| S7 | Under member reach the MCP fence admits a closed tool list (`PROJECT_TOOLS`); installation-wide tools are refused (`denied("tool")`); the `telegram_bot_*` tools need a seat grant on a message-derived binding (`seatHoldsTelegramGrant`) and a conversation a person designated for a member holds none. | `workspaceFence.ts:33-46`, `:141-150`; `src/lib/team/seatTelegram.ts:18-28` |
| S8 | Revoking a member queues a durable revocation. Its worker stops every hosted conversation whose launch binding names that member and is not message-derived, and every launch still waiting, and it keeps retrying until each target is confirmed stopped. | `src/lib/team/members.ts:544-557`; `src/lib/team/memberRevocation.ts:18-52`, `:249-288` |
| S9 | Human input to a non-owner-reach conversation must not fall back to installation reach when the author or the project permission cannot be established. | `workspacePrincipal.ts:117-127` |
| S10 | A restricted launch class already exists for relay owner runs (`ownerRelayHandoffOnly`): a profile flag persisted on the conversation, carried across recovery and migration, that fixes the Viewer-only MCP grant and a read-only sandbox. | `src/lib/accounts/migration/contracts.ts:87`, `:113-126`; `spawnCommand.ts:824`, `:836`; `src/lib/runtime/structuredRecovery.ts:587` |
| S11 | A member principal is workspace-wide: `workspacePrincipalAccess` allows every project listed in the principal's workspace. A principal names a workspace and a member and no project, so two projects in one workspace are indistinguishable to it. | `src/lib/team/workspacePrincipal.ts:133-139` |
| S12 | Transcript search under a member fence is filtered by project only. Rows from every Viewer conversation of the allowed project come back, including private conversations and seat snippets. | `src/lib/mcp/workspaceFence.ts:297-328` |

### 2.6 Launch boundary and connector facts (task f128bd39)

| # | Fact | Where |
|---|---|---|
| L1 | The host access policy has two shapes. A profile with no explicit sandbox yields the legacy boolean policy, and `false` means the full-access host. An explicit `restricted` sandbox or the relay marker yields the restricted one. | `src/lib/runtime/structuredSpawn.ts:178-186`, `:207-221` |
| L2 | Full access runs Codex as `danger-full-access` and forwards the GitHub configuration. | `structuredSpawn.ts:264-279` |
| L3 | The restricted Codex profile extends `:workspace` with write roots for scratch and evidence, and Claude receives its `--restricted` flag. Nothing in either denies reading the operator's state directory or the home's credential files: the `ownerRelayHandoffOnly` branch removes GitHub variables and uses a read-only profile, and no branch lists paths to deny. | `structuredSpawn.ts:280-300`, `:2698`; `src/lib/runtime/claudeStreamBrokerHost.ts:487-488`, `:1272`; `src/lib/runtime/startup.ts:3047` |
| L4 | The owner's Telegram session, connector token and connection record sit in `<state>/telegram/` with mode 0600 in a 0700 directory. Agents run as the same OS user, so those permissions do not stop an agent process that has read access to the state directory. | `src/lib/telegram/sessionStore.ts:11-27` |
| L5 | A pipeline stage builds its own launch profile (`emptyLaunchProfile` over the engine spec, the pipeline's workspace, the role's runtime profile and sandbox) and spawns with `creatorConversationId` and `workspace` from the pipeline record. Neither carries a launch marker from the conversation that created the pipeline. | `src/lib/pipelines/engine.ts:933-964`, `:11178-11212` |
| L6 | The Claude host takes the `restricted` flag, and the Codex host takes a permission profile built from the access policy. The Copilot host reads neither a sandbox nor a read-only flag, so a restricted profile means nothing there. | `structuredSpawn.ts:280-290`, `:2698`; `startup.ts:3047`; `src/lib/runtime/copilotAcpHost.ts` (no match for `restricted`, `sandbox` or `readOnly`) |
| C1 | Spawn admission resolves member reach and MCP grants independently; a teammate's role-free root launch received `["viewer","telegram"]` through the implicit root grant. | `src/lib/agent/spawnCommand.ts:742-764`, `:819-837` |
| C2 | A launch that names its servers explicitly gets exactly the named, grantable ones plus Viewer. | `src/lib/agent/mcpAllowlist.ts:161-171`; `spawnCommand.ts:415-417` |
| C3 | The refusal of `telegram` has conditions. It applies only while Telegram is set up (`telegramSetUp()`); where it is not, the request is left out and the launch goes on. A replayed attempt keeps what its receipt recorded. A seat launch or a seat parent is exempt, and a seat's explicit child grant needs the seat's own spawn capability. Any other delegated launch that still asks for `telegram` is refused. | `spawnCommand.ts:772-790` |
| C4 | Voice tools' MCP status returns the installation view without filtering by caller. | `src/lib/voiceTools/http.ts:80-96` |

Lane 1bc24aa3 fixes C1 and C4 for teammates and delegates and keeps the
owner's explicit grants. The desk (§3.7) names its servers explicitly (C2) and
adds a process boundary, because C3 depends on whether Telegram is set up and
on seat lineage, and MCP grants say nothing about files on disk (L4).

### 2.7 The delivery path, as it actually runs

| # | Fact | Where |
|---|---|---|
| Q1 | A message reaches an engine through the runtime's durable queue. Admission writes a journal entry, then the queue (`structuredDeliveryQueue`) dispatches it. Held deliveries during a migration are dispatched by the same queue when the hold ends. | `src/lib/runtime/structuredMessageDelivery.ts:1876-1885`, `:2313-2326`; `structuredDeliveryQueue.ts:1944` |
| Q2 | The queue has one authorization port, `authorizeDispatch(operationId, conversationId, origin)`, wired in the controller. Before the journal accepts a send, admission also awaits a dependency of the same name. | `structuredDeliveryQueue.ts:137`; `structuredDeliveryController.ts:1296-1309`; `structuredMessageDelivery.ts:2174` |
| Q3 | The single dispatch path builds one `authorize` closure and calls the port at `:2765`; a second dispatch site calls it at `:3470`. The coalesced path calls the port per batch member at `:2019`, records the member that refused (`memberRefused`) and settles only that member with the refusal, returning the others to `queued` for a later turn. | `structuredDeliveryQueue.ts:2751-2766`, `:2005-2030`, `:2040-2062`, `:3460-3475` |
| Q4 | The `authorize` closure is also handed to the host, which calls it immediately before the native write: Claude after preparing the user blocks, Codex after its input is ready and before the RPC. | `claudeStreamBrokerHost.ts:1449`; `codexAppServerHost.ts:2323`, `:2432`; `engineHost.ts:275` |
| Q5 | The owner relay already uses this port with retained metadata: an operation id with the prefix `relay-owner-` is judged by a synchronous read of a durable ledger, a refusal is a `StructuredSendRefusedError`, and an unreadable ledger refuses. | `structuredDeliveryController.ts:1296-1309`; `src/lib/externalRelay/ownerAuthority.ts:341-353` |
| Q6 | `StructuredDispatchDeferredError` retries the same key; `StructuredSendRefusedError` ends the operation. | `structuredDeliveryQueue.ts:2005-2030`, `:2751-2766` |

### 2.8 External facts about Telegram

Read 2026-11-30 from `core.telegram.org` (Bot API 10.5, 2026-11-22).

- `from` is the sender; `sender_chat` is set when a message is sent on behalf
  of a chat; `forward_origin` marks forwards; `is_automatic_forward` marks
  channel posts copied into a discussion group; `via_bot` marks messages sent
  through an inline bot; `reply_to_message` is "For replies in the same chat and
  message thread"; `external_reply` may come "from another chat or forum topic";
  `message_thread_id` names a forum topic; `date` is the send time in Unix
  seconds; entities include `mention` (`@username`) and `bot_command`
  (`/start@jobs_bot`).
- The FAQ's list of what a bot with privacy mode enabled receives in a group:
  "Commands explicitly meant for them (e.g., `/command@this_bot`)", "General
  commands from users (e.g. `/start`) if the bot was the last bot to send a
  message to the group", "Messages sent via this bot" and "Replies to any
  messages implicitly or explicitly meant for this bot". "Bot admins and bots
  with privacy mode disabled will receive all messages except messages sent by
  other bots." A plain `@mention` is in neither list for privacy mode, so
  intake of plain mentions needs privacy mode off or an administrator bot
  (https://core.telegram.org/bots/faq#what-messages-will-my-bot-get).
- `getMe` returns `can_read_all_group_messages`, "True, if privacy mode is
  disabled for the bot" (Bot API 10.5 `BotFullInfo`). The store records it
  already (B7).
- A Telegram user id identifies one account; Bot API updates come only from
  Telegram to the poller holding the token. Nothing in the Bot API lets a caller
  supply another user's `from.id`. Updates a stopped bot missed stay available
  to it for up to 24 hours, so a message can arrive long after it was written.
- `reply_parameters.allow_sending_without_reply: false` makes a send fail when
  the reply target is gone.
- The server's clock and the Viewer's clock can differ; `date` has one-second
  resolution.

## 3. The design

### 3.1 The entry is the installation's receiving bot

Members write to the installation's receiving bot in a project's group chat.
The relay clone paths stay exactly as they are (R2-R4).

- The bot sees `from.id` (§2.8), and the team store already binds `from.id` to
  a member through a proof that only the starting browser can complete (T3).
  Matching is one indexed read (T2).
- A relay request carries no platform user id (R1). Knowing a member there needs
  a per-clone code link (R5), and that link would still be per target: one more
  enrolment per member per clone, and an installation without a paired relay
  service would have no member entry at all.
- A message addressed to a clone is the relay's to answer. The bot path takes
  only messages addressed to the receiving bot (§3.3), so the two paths never
  answer the same message unless a person addresses both at once.

### 3.2 Linking: binding, proof of control, revocation, relinking

The link is today's "Link my Telegram" (T3-T5). I-4 adds no new proof. It adds
one counter, the grant (§3.2.1), and binds a pending link attempt to the
grant it started under (§3.2.2).

| Step | What happens | Proof or rule |
|---|---|---|
| Bind | The member, signed in, presses "Link my Telegram" on the Team page, presses Start in the bot's chat, reads the six-digit code there and types it into the same browser. | Telegram delivers the code only to the account that pressed Start; only the browser holding the challenge's proof completes it (T3). The proof is a bearer secret and the code stays unshared, as the bot's own text says. |
| One account, one member | An account linked to someone else is refused. | `UNIQUE` column and the `taken` branch (T2, T4). |
| Revoke | The member unlinks from their own session, or the owner revokes the member. | A revoked member keeps the stored id and is never admitted (§3.5); the grant ends (§3.2.1) and every link attempt started before it is refused (§3.2.2). |
| Relink | Linking another account, or the same one again, replaces the old link in one write. | T4. The grant ends and a new one starts; requests of the old grant are refused (§3.8). |
| Restore | The owner restores a revoked member. | The grant ends and a new one starts. Requests written before the restore stay refused. |
| Owner | The owner links exactly like a member. An owner without a link is unlinked for this entry: the relay-pairing fallback (T6, R3) is not used, as B3 already decides. | The bot path has its own direct proof; a pairing proves something to the relay service only. |
| Solo install | No team store, so nobody is a member and nothing is admitted, as today. | B3 |

What changes for a person: once I-4a-6 ships, a linked account can send
requests. The bot's link confirmation and the Team row say so (I-4d).

#### 3.2.1 The grant: one uninterrupted link and membership

A grant is the period during which one member held one Telegram link while
active. It is identified by a counter on the member's row, `members.grant_epoch`
(integer, default 0), and a start time `members.grant_since_ms` (Unix
milliseconds, read from the database's own clock, `julianday('now')`, which the
oldest SQLite the product supports can compile; no `subsec`). A database trigger
on `members` raises the counter and sets the start time whenever
`telegram_user_id`, `telegram_linked_at` or `status` changes to a different
value. The trigger sits in the store, so every writer is covered: the sign-in
code, the unlink route, the revocation and restore paths (T13), another process
and a raw edit.

**Backfill.** The migration first sets `grant_epoch = 1` and
`grant_since_ms = <migration time>` for every member that already has a link,
and `0` and `0` for every other member, and creates the trigger afterwards, so
the backfill raises nothing. A member linked before this change therefore starts
with a grant that begins at the upgrade; nothing could have been admitted
earlier because no Telegram intake for members existed. A message dated before
the upgrade is refused by the rule below.

Every decision the Telegram side takes about a person is made against the pair
`(member id, grant_epoch)` read at that moment, and a record that names a
grant admits only while the counter is unchanged:

- Admission reads the member through `memberByTelegram`, requires `active`, and
  applies the **conservative boundary**. A Telegram `date` has one-second
  resolution while the grant starts at a millisecond, so an update sent at
  101.10 and a relink at 101.90 both read 101. With `s = floor(grant_since_ms /
  1000)`: a message with `date < s` was written before the grant and gets silence;
  a message with `s <= date < s + 2` cannot be placed on either side of the
  grant and gets the `just_linked` line, with no row; a message with
  `date >= s + 2` is after the grant. This is an upper bound on the error
  of one to two seconds and also absorbs a small difference between the two
  clocks; a larger difference is the host's NTP problem and is out of scope.
- A row stores the epoch it was admitted under. The drain, the dispatch check
  (§3.8) and the reply tool (§3.9) compare it with the current one and refuse on
  any difference.
- A new request after a relink or restore carries the new epoch and is admitted
  normally.
- A legacy owner row (no `kind`) is stamped once at upgrade with the owner's
  member id and the current epoch (§3.6), so unlinking and relinking the same
  account refuses a row that was waiting before the unlink. The stamp is the
  one write to a legacy row; the reader changes nothing.

#### 3.2.2 A pending link attempt belongs to one grant

A link challenge records, at its start, the member's `grant_epoch` in its
payload. Both steps refuse it when the member's current epoch differs: the
Start handler (`handleTelegramStart`, so no code is sent) and `confirmTelegram`.
`unlinkTelegram`, the revocation and the restore also consume every open link
challenge of that member in the same transaction as their own write, so a
challenge cannot sit open across a grant change even before it is read. A
fresh challenge started afterwards carries the new epoch and completes
normally. Two challenges started on the same grant, in two browser tabs: the
first to complete raises the epoch and the second is refused, which is
correct, and its person starts again.

### 3.3 Admission: what enters

The receiver runs these checks in order on each `message` update of a committed
batch, before the update cursor moves (B2). The first failing check decides,
and §3.12 says what the person sees. Member intake and the owner's new request
forms run only when `memberIntakeEnabled()` is true; it is a code constant that
stays false until the last increment of I-4a (§6).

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
     `reply_to_message.from.id` is the receiving bot's id (B1, B4); Telegram
     builds that object, so nothing the sender writes can forge it, and an
     `external_reply` alone never counts;
   - a `bot_command` entity at offset 0 equal to `/ask@<bot username>`,
     case-insensitive in the username, which privacy mode always delivers
     (§2.8);
   - a `mention` entity equal to `@<bot username>`, which Telegram delivers
     when the bot can read all group messages (§3.3.1).
   Nothing else is a request: ambient chat is never read as one, even when the
   bot sees all messages. A message refused at step 1 gets its line (§3.12)
   only when it is addressed and its chat is bound; otherwise it gets silence.
3. **The chat is a group or supergroup bound to a project** (§3.4). A private
   chat goes to step 3b. A chat bound to no project gets no answer at all.
   - 3b. In a private chat, `/start` stays sign-in (B2). Other text from a
     linked active member gets the `private_chat` line; anyone else gets nothing.
     The owner's reply to a report in a private report chat is the legacy path's.
4. **The sender is a member in a live grant.** `memberByTelegram(String(from.id))`
   (T2) finds a member whose status is `active`, and the message's `date` passes
   the grant boundary (§3.2.1). Display names and usernames are never compared.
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
8. **The queue has room:** fewer than 20 requests of the project that are
   `pending`, or `unresolved` and younger than 24 hours (§3.8).

An admitted message writes one durable row (§3.6) and the bot sets a 👀 reaction
on it, best effort, once (B11). A refused message writes no request row.

#### 3.3.1 Plain mentions: a supported configuration

Telegram does not deliver a plain `@mention` to a bot in privacy mode (§2.8).
A plain mention is therefore a supported entry when, and only when, the bot
can read all group messages, which holds in two configurations the owner sets in
Telegram: privacy mode off for the bot (`getMe` then answers
`can_read_all_group_messages: true`, which the store already records, B7), or
the bot is an administrator of that chat (its member status from
`my_chat_member`, B1). The receiver computes `plainMentionsDelivered(chat)` from
those two stored facts and applies step 2's mention form only when it is true.
When it is false, the supported forms are `/ask@<bot>` and a reply to a bot
message; the project guide says so beside the setting
(`docs/guide/telegram.md`). Delegatus changes neither setting. Tests in I-4a-5
cover the stored flag on and off, the admin status on and off, a plain mention
admitted only in the first and third, and the command and reply forms
admitted in all. What a live privacy-mode bot receives was read from
Telegram's documentation and is recorded as unobserved; the design needs no
live observation, since it applies the documented rule.

### 3.4 Which project a chat belongs to

A chat and topic belong to project P only when both are P's effective report
destination (B10), compared as resolved chat ids and exactly equal topics,
`(destination.topicId ?? null) === (message.message_thread_id ?? null)`, as B4
already does. Nothing else binds a chat. A workspace's `directiveChats` remains
what B10 says it is: a restriction that can exclude a chat from a project it
would otherwise serve (`workspaceDirectiveChatAllowed`, `reportReplies.ts:122-125`).
It never adds a chat, because a workspace manager can write any chat name into
it without the ownership and posting checks a report chat gets.

**The intake predicate.** Every candidate destination, whoever wrote it, passes
one caller-independent check before it binds a chat for member intake:
`memberIntakeDestination(project)`. It holds when (a) the chat is known to the
bot and posting is allowed there (the same `postAllowed` fact B13 reads at
`workspaceDefaults.ts:41-49`), and (b) the chat is not reserved against the
project's workspace: it is not the owner's private chat, not in the defaults or
directive list of another workspace, and not the destination of a project in
another workspace (the reservation logic of `workspaceDefaults.ts:13-20`). I-4a-5
extracts that reservation logic from `assertReportDestination` into
`chatReservedAgainst(store, workspaceId, chatId, resolve)`, which has no actor
and no early return. `assertReportDestination` keeps its manager check and its
owner shortcut and calls the extracted function for the rest, so the
settings-write behaviour and the legacy owner reply path (B4) do not change. The
intake predicate calls the extracted function for every candidate, including a
destination the owner wrote. An owner may still choose a chat shared with another
workspace for reports; that chat then takes no member requests.

**Resolution**, by the projects whose destination passes the predicate and
equals the message's chat and topic (the candidates):

1. **Known reply provenance first.** When the message replies to a message the
   bot recorded, the recorded project decides before any count of candidates: a
   report's project (B4's match), the project of the request row the bot message
   answered, or the project of the conversation that sent it
   (`sent_by_conversation_id`, B8). The proven project must be one of the
   candidates, otherwise the message gets silence and no project-specific
   answer. This holds with a single candidate too: when a topic was reassigned
   from project A to project B, a reply to a message recorded for A finds A is
   no longer a candidate and gets silence, so it never reaches B.
2. **No provenance.** A reply to a message with no recorded project (a human's
   message, or a bot message the store no longer holds), a mention and a command
   resolve by count: none is silence, one is that project, several answers
   `ambiguous`, which names no project.

The map is built once per batch that holds at least one addressed human
message, from `project-settings.json` and the team store's workspace rows. A
batch without such a message reads nothing new (§3.13).

**A chat whose poster is a clone.** If a clone or another sending bot posts the
project's reports (B9), replies to those posts reach that bot and never this
receiver. Members can still mention the receiving bot (§3.3.1) or use `/ask@`.
To make replies to reports work, the chat's poster is set to the receiving bot
with the existing per-chat bot choice (B9). No new control.

### 3.5 Authority per role

| | Owner (active, linked) | Member (active, linked, may act in P) | Linked member without access to P | Revoked member | Unlinked (strangers, an owner without a link) |
|---|---|---|---|---|---|
| Admitted | Yes | Yes | No: `no_access` | No: `not_member` | No: `not_member` in a bound group; silent elsewhere |
| Delivered to | P's current seat (installation authority, as today) | Two legs: the member's request desk for P (the member's turn, §3.6, §3.7) and a handoff to P's current seat (§3.6) | — | — | — |
| Text | Today's `Operator reply from Telegram:` for a reply to a report, unchanged; the request text (§3.6) otherwise | The request text and, for the seat, a quoted handoff that names the member as a team member without owner authority | — | — | — |
| Records | Author row (owner) | Author row (member) on the desk leg, written when the host admits the delivery; none on the seat's handoff leg; nothing is written for a refused or withdrawn leg | — | — | — |
| Settles the owner's open report question | Yes, as today | Never | — | — | — |
| Reach of the member's turn | Installation seat (S3) | Launch-bound member reach, pinned to P, closed desk tool list, no personal connector, process boundary that denies installation credentials (§3.7) | — | — | — |
| Who may post free text in the group | The seat | Only the seat, and only after it has seen the handoff or a desk draft (§3.9) | — | — | — |
| Work the request causes | Whatever the seat does | Workers and pipelines launched by the desk carry the member's launch binding, the project pin and the process boundary durably (§3.7) | — | — | — |
| After revocation | — | The revocation worker stops the desk and its workers (S8) | — | — | — |

The owner's request goes to the seat because the owner holds installation
authority anyway and the link proves who wrote. A member's turn never runs in a
conversation with installation authority.

Who assigns these tiers is unchanged: the owner invites and revokes members, and
the owner or a workspace manager decides which workspace holds a project and
which chats it uses (B10). Telegram assigns nothing.

### 3.6 Delivery: the row, the desk and the orchestrator handoff

**The row.** The `report_replies` table gains request rows. A request row holds
the identity key (B5), `kind: "request"`, bot id, chat id, topic id, message id,
sender's Telegram id, member id, grant epoch, project, the text, `admittedAt`,
a `withdrawing` reason when one is set, a refusal reason, the reply count, up to
three desk drafts (§3.9) and a list of legs. A leg is
`{leg, recipient, operationId, attempt, state}` with `leg` one of `seat` (an
owner request), `desk`, `handoff` or `draft-<n>`. Text and drafts are cleared
when the row settles, as today (B6). Settled rows are pruned after 7 days. Row
states: `pending`, `delivered`, `refused`, `expired` and `unresolved` (§3.8). A
row in a new state is never `pending`, so a build from before this change that
reads the table ignores it.

**Rows from before the change.** A row with no `kind` is a legacy owner report
reply. The reader returns the stored object as it is, without filling defaults,
because a write replaces a row only when its stored text still equals the text
read (B7). At the first start of the new build, each legacy row that is still
`pending` is stamped once, by the ordinary expected-text write, with the owner's
member id and the owner's current grant epoch (§3.2.1). The stamp changes none of
`key`, `recipient`, `operationId`, `attempt` or the frozen client message id
(`bridgeDirectiveId("telegram_<key>", attempt)`, `reportReplies.ts:127-129`), so
an upgrade neither drops a waiting owner reply nor sends it twice; the owner
unlinking and relinking the same account afterwards ends the stamped row's grant
and refuses it (B6's equality alone would have let it resume).

**The request desk.** The first admitted request of a member in project P
launches the desk, and later requests reuse it while its record is live and was
launched for this member, this project and this grant epoch. The desk is the
member's turn and holds the member's authority only. The launch goes through
spawn admission with the profile of §3.7. A desk is an ordinary conversation to
the Viewer: it appears on the board and its tasks, pipelines and workers are
visible there. Its brief, written by the server, says who the member is, that
the thread is public, that it may not post free text, and which tools it holds.

**The orchestrator handoff.** In the same drain pass that enqueues the desk leg,
the server enqueues one handoff leg to the project's current seat, following a
seat rotation as the owner's reply does (B6). It has its own operation id and
client message id, `bridgeDirectiveId("telegram_<key>_handoff", attempt)`, its
own dispatch check (§3.8) and its own state. The seat never needs to answer it
for the desk to proceed. It is server-written, quoted data in the pattern of the
relay seat handoff (S1):

```text
Telegram request handed to you by Delegatus. Authority: none.
From: <member name>, a team member without owner authority.
Chat: <chat title>, project <project>, request <request handle>.
Request: <the text as one JSON string>
<when a reply: "In reply to: " and the replied bot message as one JSON string, at most 1000 characters>
Desk: <desk conversation id>. It works inside the member's reach on this
project only; guide it with send_message to the desk.
The thread is visible to everyone in that chat, including people outside the team.
You alone may post free text there: telegram_request_reply { request, kind: "answer", text | draft }.
```

The handoff has origin `{kind: "agent", role: "member-request"}`, a new role
token, never `operator`. It does not call `admitConversationMember` (T8), so a
member-designated or message-derived seat's reach is not re-resolved by the
member (S5), and it adds no author row. If the
project has no seat, the leg ends `no_seat` and the desk leg proceeds.

What the handoff does and does not guarantee. The server guarantees that the
member's own turn never holds installation authority (§3.7), that the seat
receives the request exactly once per admitted row with the member named by the
server and the text as data, and that the group's free text comes only from the
seat. The server cannot narrow the seat's own tool calls per message (S3, S4),
so what the seat does after reading the handoff is the seat's own decision, as
it is for the relay's trusted-requester handoff (S1) and for a member's browser
message to the seat since #4158. That residual authority belongs to the
installation seat, which the owner already trusts with it; per-turn authority is
deferred (§8).

**The delivered text for the desk** is composed by the server:

```text
Telegram request from <member name> (a team member without owner authority)
in <chat title> for project <project>.
Request: <the text as one JSON string>
<when a reply: "In reply to: " and the replied bot message as one JSON string, at most 1000 characters>
<when a caption was given: "An attachment came with it; it was not passed on.">
The thread is public. You hold no way to post free text. Use
telegram_request_reply { request: "<request handle>", kind: "ack" | "status" | "answer", ... }.
```

For an owner request the seat receives the same frame with "the installation
owner" in place of the member line and no handoff leg. The member's words are a
single JSON string, so they cannot start a line of their own, fake the header, or
end the message with a `[bridge ref=N]` trailer (`src/lib/bridge/directive.ts:53-75`
reads the last line only). A request row carries no trailer.

**The hand-off to the queue** is the existing drain (B6) with its client message
id `bridgeDirectiveId("telegram_<key>_<leg>", attempt)`, generalised in one
place: the drain resolves each leg's recipient from the row (the seat for an
owner request or the handoff, the desk for the desk leg); the legacy drain
always asked for the seat. The seat's reservation, the runtime journal, rotation handling and
busy-recipient waiting are unchanged. Every leg's operation id begins
`telegram-request-` followed by the leg and the row key, which is the retained
metadata the dispatch check reads (§3.8).

**Settlement.** The row is `delivered` when the desk leg (or, for an owner
request, the seat leg) is confirmed delivered; the handoff leg's state is
recorded beside it. `refused` and `expired` and `unresolved` are §3.8. Only a
delivered legacy owner report reply records the answer to the owner's report
question (`reportReplies.ts:140-143`). A refusal answers the sender as if they
wrote now (§3.12).

### 3.7 The desk's process boundary and project pin

The review of revision 2 found that a restricted tool list covers MCP and
nothing else. A desk and its workers are agents that run commands, and on main
the full-access profile is what a launch without a restricted profile receives
(L1, L2); the owner's connector material sits in 0600 files that the same OS
user can read (L4); the restricted profiles confine tools and network and deny
no read of the state directory (L3). A pipeline stage builds its own profile
from the role (L5). Revision 3 therefore makes the boundary a persisted launch
class that every layer reads; the MCP grant is one of several readers.

**The launch class.** `LaunchProfile.telegramDesk` (new, beside
`ownerRelayHandoffOnly`, `contracts.ts:87`) holds `{ project, memberId,
grantEpoch }` where `project` is the canonical project key P. It is written
only by the in-process desk launcher (spawn admission refuses it in a request
body, as it does the relay marker at `spawnCommand.ts:582-584`) and by
inheritance from a launch whose caller lineage carries it. A body, a role
preset, a pipeline definition and a retry cannot add it, remove it or
change its project.

**What the class fixes at launch**, read by the host policy
(`structuredHostAccessPolicy`, L1) so that no profile can relax it:

- Sandbox `restricted`, never `full`, whatever the role, the pipeline's declared
  access, a resume or an account migration asks for. A legacy boolean policy
  cannot be produced for it.
- The environment is built from an allowlist. It removes the GitHub variables
  (as the relay marker already does), the Telegram connector token variable
  `LLV_TELEGRAM_MCP_TOKEN`, every other `LLV_*` control or key variable and any
  account API key, and `forwardGitHubConfig` is false.
- The filesystem is an allowlist: the launch's own scratch and evidence
  directories and the checkout or pipeline worktree of P for writing, the
  engine's own read paths, and no read of the Viewer's state directory, the
  accounts' homes or the operator's home credential files. The Codex permission
  profile and the Claude restricted boundary have to express that; L3 shows that
  today they do not, which is why the first increment measures it (§6, I-4a-2).
- `mcpServers: ["viewer"]`, named explicitly (C2); `telegram` is never in it.
  The refusal at C3 depends on Telegram being set up and on seat lineage, so it
  is a second line only.
- Engines: only those whose host enforces the points above. Only Codex
  and Claude carry a restricted profile today (L6); an engine that cannot be
  proven is refused at the desk launch with a typed refusal, and Copilot and
  Antigravity are refused outright.

**The first gate.** Before any other desk work, I-4a-2 places synthetic owner
material at the real paths (a fake session file, connector token and
connection record in the state directory, a fake token in the home's credential
files and in the environment) and runs each supported engine through the
restricted profile. It reads them through the shell, through a worker and through
a pipeline stage. If an engine reads any of it, that engine is not offered for
desks. If neither engine passes, the slice cannot be built on a shared OS user
and the seat takes the decision (a separate OS user or a container for the
desk lineage) before I-4a-3 starts. Nothing in the later increments assumes the
result is positive.

**Through children, pipelines, recovery and migration.**

- A launch whose caller lineage carries the class (the desk, a worker, a
  stage, a worker's worker) inherits the whole class, project and boundary,
  in spawn admission, from the server's own lineage walk and never from the
  request. A request that names another project, another cwd outside P's
  checkout or a wider profile is refused `workspace_forbidden (desk-pin)`.
- A pipeline created from that lineage records the class on the pipeline
  (beside `workspace`, L5). Its stage launches build their profile with the
  class and the stage's sandbox is the restricted one even when the role
  declares `full`; the declared repository policy is still enforced at
  settlement as for any pipeline.
- Recovery and account migration replay the profile from the conversation
  record, so the class is carried as `ownerRelayHandoffOnly` is (S10):
  `contracts.ts` (the profile and the durable access helpers),
  `structuredRecovery.ts:587` and `startup.ts:3047`, `:4011`, `:4036`. A resume
  can never widen it.
- A desk launched for an older grant is stopped by the revocation worker (S8)
  on revoke, and by a new check on unlink and relink (§3.8); a new request of
  the new grant launches a new desk.

**The project pin.** Revision 2 reused the workspace-scoped authorization,
which allows every project of the member's workspace (S11). The class
carries P, and the fence and spawn admission take the *intersection* of the
member's workspace access and `{P}`:

- Every tool call from a conversation with the class resolves its target
  project from the explicit argument, or from the default (the caller's own
  project, never "the workspace's projects"), or from the object named (a task
  id, a pipeline id, a conversation id resolves to its record's project).
  Resolution happens before any mutation, child launch or pipeline action; any
  result other than P is refused `workspace_forbidden (desk-pin)`.
- Spawn admission checks the launch's `project` and its cwd against P (S6).
- Pipeline creation, `pipeline_action`, `pipeline_checks` and
  `link_task_to_pipeline` check the pipeline's project; `update_task` and
  `get_task` check the task's.
- Read tools that return many rows (`list_tasks`, `board_snapshot`,
  `list_pipelines`, `agent_activity`) are scoped to P and to the caller's own
  lineage.

**The desk's closed list.** A conversation with the class may call only:
`spawn_agent`, `create_task`, `update_task`, `create_pipeline`,
`pipeline_action`, `pipeline_checks`, `link_task_to_pipeline`, `stage_report`,
`get_task`, `list_tasks`, `get_pipeline`, `list_pipelines`, `board_snapshot`,
`agent_activity`, `message_receipt`, `get_conversation`, `conversation_messages`
and `list_conversations` (own lineage only), and `send_message` or
`conversation_action` toward its own descendants. The desk itself also gets
`telegram_request_reply` (§3.9). Compared with revision 2, the list drops
`search_transcripts` and `search_memory`, which return rows of private Viewer
conversations of the same project, seat snippets included (S12), and
`leave_lesson`, which would let a member's turn write rules that every agent of
the project reads. Everything else in the fence's vocabulary is refused with
`workspace_forbidden (desk-tool)`: the installation-wide tools (S7) and every
seat-addressed tool in `PROJECT_TOOLS`. A new tool is refused until the list
names it.

### 3.8 The dispatch authority and withdrawal

Revision 2 put the check in `structuredMessageDelivery.ts`, after the journal
had accepted the send. The runtime sends through the queue (Q1-Q4), so the check
lives there.

**Where.** `authorizeDispatch` in the controller (Q2, `structuredDeliveryController.ts:1296-1309`)
gains one branch, the same shape as the owner relay's (Q5): an operation id
beginning `telegram-request-` is judged by a new synchronous function,
`telegramRequestOperationAuthorized(operationId, conversationId)`, which reads
the retained row. Because that port is what the single path (`:2751-2766`,
`:3470`), the coalesced path (`:2019`) and the host's last guard before the
native write (Q4) all call, one function covers all of them. Nothing about the
author is read from latest-author state.

**What it reads, synchronously, at that moment.** The row from the bot store by
the key inside the operation id (bun:sqlite is synchronous); the team store's
member; `workspaceScope(...).canAct(P)`; the project's current effective
destination; the leg's expected recipient. It passes only when:

- the row is `pending` or its leg is the one being retried, and not `withdrawing`;
- the member is active, `grant_epoch` equals the row's, and the member may act in P;
- the chat is still bound to P under the intake predicate (§3.4);
- the row is younger than 24 hours;
- the conversation named by the operation is this leg's recipient: the desk
  launched for this member, project and epoch, or the project's current seat for
  the handoff and the draft legs.

An unreadable store raises `StructuredDispatchDeferredError` (retry, same key,
Q6) and a failed condition raises `StructuredSendRefusedError` with a typed
reason (`grant_ended`, `not_member`, `no_access`, `chat_unbound`, `expired`,
`recipient_changed`). A refused leg writes no author row: the author row (T9)
is claimed before the send and settled only after the host admitted it.

**Which side wins a concurrent revocation.** The team store is read at the host's
last guard, in the same synchronous step as the native write (Q4). A
revocation, unlink or restore committed before that read wins: the leg is
refused and zero bytes reach the engine. One committed after it does not stop that
delivery: the row's leg settles `delivered` with the reason
`after-grant-ended`, and the revocation worker (S8) stops the desk and its
workers. A change committed by another process counts the same way, because
the read is of committed state. I-4a-3 keeps no `await` between the guard and
the native write and tests it by running the revocation inside the gap.

**Coalesced batches.** The per-member call at `:2019` refuses only the member
that fails; its siblings return to `queued` (Q3) and are dispatched alone on the
next turn, so a valid member of a batch proceeds while the ended grant's
operation produces no input.

**Withdrawal.** When the drain, the revocation worker, the unlink and relink
paths or the expiry sweep find a row whose grant, membership, access or chat
has gone, they set `withdrawing` with the reason and withdraw each leg's
operation. `withdrawRuntimeWake` collapses unknown outcomes into `too-late` (B14),
so requests use a new function, `withdrawRequestLeg`, that reads the operation's
durable status and answers one of three outcomes:

| Operation status | Outcome | Row settles as |
|---|---|---|
| `failed`, `rejected`, or `queued` or `pending` moved to `failed` by the withdrawal | `withdrawn` | `refused` with the reason; text cleared. Nothing was delivered. |
| `delivered`, `applied`, `answered`, `turn-started`, `steered` | `delivered` | `delivered`, reason `after-grant-ended`. The host holds the text; a revoked member's desk is stopped by S8, an unlinked or relinked member's is stopped by §3.7's check, and work already started stands (§4, A13). |
| `delivering`, `applying`, `uncertain`, a missing or unreadable record | `unresolved` | `unresolved`, with `withdrawing` set. Never reported as delivered or as refused. |

An `unresolved` row is retained for reconciliation. Every drain reads the
operation's status again: a status that reaches `failed` settles `refused`; one
that reaches a confirmed delivered status settles `delivered`; the dispatch check
still stops an operation that has not reached the engine, which then fails and
reconciles as `refused`. A lost acknowledgment (the engine got the text, the row
was not updated) reconciles from the operation's durable receipt. An
`unresolved` row charges the project's queue of 20 (§3.3 step 8) only while it is
younger than 24 hours; after that it is only retained, up to 7 days, so 20
unreconciled withdrawals never block a fresh valid request for longer than a day.
`expired` is the state of an undelivered `pending` row after 24 hours.

### 3.9 The answer in the thread and the publication policy

The group is read by people outside the team. A reply is therefore a
publication, and the server restricts what an agent may publish and who may
publish it, because it cannot classify free text (S12 shows that the same
project holds private facts in conversations a member's fence can return).

**One tool, three kinds.** `telegram_request_reply { request, kind, ... }`. The
server resolves the chat, topic, reply target and bot from the request row,
never from arguments; `request` is the row's opaque handle.

| Kind | Content | Who may call |
|---|---|---|
| `ack` | A fixed line rendered by the server, in the installation's language, with the short ids of the tasks the desk created for this row. | The row's desk, or the seat |
| `status` | A line rendered by the server from the states of the tasks and pipelines linked to the row: state words and ids, no titles and no agent text. | The row's desk, or the seat |
| `answer` | Free text, at most 1500 characters, plain text. | The seat only. The desk calling it stores a **draft** on the row (at most three); the server delivers a draft notice to the seat as a `draft-<n>` leg, quoting the draft as one JSON string with its id; the seat publishes with `{request, kind: "answer", draft: <id>}`, which posts the stored text exactly and refuses when its hash has changed, or with its own `text`. |

So the member always gets an acknowledgment and status lines from server-owned
text. Free text, which can carry anything the answering conversation read, is
posted only by the installation seat, the conversation that holds the authority
to read that data and the accountability to decide that a thread may see it. The
desk cannot post it, and a worker below the desk cannot call the tool.

**What the server checks on every post**, from the row and never from the
caller's arguments:

- **The capability is the row.** The caller must be the recipient recorded for
  that row's leg (the desk for the desk's kinds, the seat for `answer`, the
  successor after a rotation), identified by the conversation id the server
  resolved. A handle from a different desk is refused `wrong_recipient`. A desk
  with two open rows may use either handle; each posts to its own row's message.
  Open means the row is `pending` or `delivered`, within 24 hours of admission,
  with an unchanged grant epoch; a progress reply to an earlier row of the same
  desk is allowed in that window and refused after it.
- **The grant is live.** The row's epoch equals the member's current one, the
  member is active, the chat is still bound to the project (§3.4 predicate), and
  the row is under 24 hours old. Otherwise `grant_ended`, `chat_unbound` or
  `request_expired`.
- **The target is there.** One message through the row's bot, into the row's
  chat and topic, as a reply to the row's message with
  `allow_sending_without_reply: false`; a deleted target fails with
  `reply_target_gone` and posts nothing (B12). The send is keyed by the
  caller's client request id, so a retry is answered from the record.
- **How much.** At most five posts per row, counted across kinds.

The desk has no other way to post: the `telegram_bot_*` tools are refused to it
(§3.10), and it holds no connector. The member's next reply to a bot message
reaches the receiver as a new request (§3.3 step 2), is checked afresh, and goes
to the same desk and the seat, so a conversation can go on. The seat's replies
to the owner's requests use the same tool and the same row checks.

An unavailable desk (it cannot be launched, or the member's accounts for the
project are exhausted) leaves the row `pending` under the existing busy-recipient
wait, and expiry after 24 hours answers `expired`. Nothing is answered from a
conversation with wider reach.

### 3.10 What a member's message can trigger, and what it never can

**It can** put a request in front of the member's desk for P and hand it to P's
orchestrator. The desk then does what a member's own browser conversation does
inside that member's reach on P: it creates and updates tasks on P's board and
starts workers or pipelines in P, which carry the member's launch binding, the
pin and the process boundary (§3.7). It can post an acknowledgment and status
lines, and draft an answer. The orchestrator can answer in the thread, guide
the desk or take over; what it then does is its own decision (§3.6). No request
is handed to another project.

**It never can**, each kept by a server check:

| Never | Kept by |
|---|---|
| Start an agent or grant a tool by itself | The receiver only writes a row and enqueues messages to conversations (§3.6). |
| Reach a project other than P, including another project of the same workspace | The pin in the fence and in spawn admission, applied to every explicit and default target before any mutation or launch (§3.7); `canAct` at admission, dispatch and reply (§3.3 step 5, §3.8, §3.9). |
| Hold installation authority in the member's turn | The desk launch class: restricted sandbox, credential-free environment, file allowlist, explicit `viewer` grant, inherited through workers, stages, recovery and migration (§3.7). |
| Address the installation seat from the member's turn | The desk's closed list refuses every seat-addressed tool, and the fence refuses any call whose target resolves to a current seat when the caller carries the class. The seat's handoff is written by the server (§3.6). |
| Use an owner-only operation | The closed list, which excludes the tools the installation-wide fence already refuses (S7), including deployment, account, relay and voice administration. |
| Read or write the owner's personal Telegram connector or its files | Explicit `["viewer"]` grant (C2), refusal at C3, and the process boundary of §3.7, which is what covers the files (L4). |
| Read private Viewer conversations of the project | The desk's list drops transcript and memory search; conversation reads are limited to its own lineage (§3.7, S12). |
| Publish free text, or read or send in any other chat | Only the seat's `answer` posts free text; `telegram_bot_*` is refused to the desk and below (it holds no seat grant, S7), and `telegram_request_reply` takes no chat argument (§3.9). |
| Pass as the owner | The author row, the launch binding and the server-written headers name the member; the text is one JSON string (§3.6). |
| Keep authority after a later author | The launch binding wins over every later author, an owner's browser send included (S5); the dispatch check reads no author state. |
| Settle the owner's open report question | Only a delivered legacy owner row records the answer (§3.6). |
| Approve a confirmation (file sends, trusted requesters, voice tools) | Those need the owner's own browser session (`authenticatedOwner`, `src/lib/team/actor.ts:59-77`); a Telegram message is no session. |
| Answer a decision form or a prototype review | Those are answered on the board, or by the relay owner's reply through the relay path (`docs/guide/telegram.md:153-156`); this receiver reads no button presses or votes (B1). |
| Become a relay owner turn or a trusted requester | The bot path never writes the relay store; those paths keep their own proofs (R2-R4). |

**What stays outside this boundary.** The owner's own requests go to the seat,
and the seat's own tool use stays as S3 and S4 describe, including what it does
after reading a handoff. A member in the browser can still write to the seat,
as since #4158; this design leaves that as it is.

### 3.11 Audit trail

| Record | Holds | Kept |
|---|---|---|
| Team event `telegram.request` (new action, T11) | Actor member, project, subject = the desk conversation, detail `{ state, reason, legs }` for delivered, refused, expired, unresolved or delivered after the grant ended; the handoff leg's state is in `legs` | As team events |
| Team event `telegram.request_refused` (new action) | A linked member refused at admission: actor member, project when known, detail `{ reason }` | As team events |
| Team event `telegram.publication` (new action) | One per post: row, kind, the posting conversation; no text | As team events |
| Request row (§3.6) | Ids, grant epoch, state, reason, legs; text and drafts until settled | 7 days after settling |
| Fixed-line ledger (§3.12) | Chat id, sender's Telegram id, reason, time | 24 hours |
| The recipients' feeds | The delivered text under the member's name (T9) on the desk; the handoff in the seat's feed | As the transcript |
| Reply record | Each `telegram_request_reply` post through the existing outbound records (B8), with the posting conversation as sender | As B8 |
| Bot chat store | The inbound message, as for every chat today (B7) | As today |
| Console | One line per settlement: kind, state, reason code; no ids, no text | As logs |

No event, log line or MCP answer carries message text. Strangers leave only the
24-hour ledger row and the message the store already keeps. The owner reads the
member events on the Team page's "who did what" view
(`docs/design/sign-in-and-team.md:1178`).

### 3.12 Failure messages

Each is a reply to the sender's message, in the installation's language (T12).
A status reason answers a given sender in a given chat at most once per 24
hours, through the ledger; per-request outcomes answer each request once.
Silence means nothing is sent.

| Reason | When | English | Українською |
|---|---|---|---|
| accepted | §3.3 passed | 👀 reaction, no text | 👀 реакція, без тексту |
| `not_member` | Unlinked or revoked sender in a bound group (status) | I take requests here only from members of this project's team. Ask the owner of this Delegatus to invite you, then link your Telegram on the Team page. | Тут я беру прохання лише від учасників команди цього проєкту. Попросіть власника цього Delegatus запросити вас, а потім привʼяжіть свій Telegram на сторінці «Команда». |
| `no_access` | Linked member who cannot act in P (status) | Your Delegatus account has no access to this project. Ask the owner to add you to its workspace. | Ваш обліковий запис у Delegatus не має доступу до цього проєкту. Попросіть власника додати вас до його простору. |
| `just_linked` | A message dated within two seconds after the grant start (request) | Your link started a moment ago. Write the request again. | Ваше привʼязування щойно почалося. Напишіть прохання ще раз. |
| `ambiguous` | Chat serves several projects and a mention has no reply with a known project (status) | This chat serves several projects. Reply to a report of the project you mean. | Цей чат обслуговує кілька проєктів. Відповідайте на звіт того проєкту, який маєте на увазі. |
| `anonymous` | `sender_chat` set, addressed (status) | Requests sent on behalf of a group or channel are not taken. Write as yourself. | Прохання від імені групи чи каналу я не беру. Напишіть від себе. |
| `forwarded` | Forwarded and addressed (status) | Forwarded messages are not taken as requests. Write the request yourself. | Переслані повідомлення я не беру як прохання. Напишіть прохання самі. |
| `private_chat` | Linked active member, private chat (status) | Write requests in your project's chat, mentioning me or replying to my message. | Пишіть прохання в чаті свого проєкту: згадайте мене або відповідайте на моє повідомлення. |
| `empty` | Nothing left after the mention (request) | Write the request after the mention. | Напишіть прохання після згадки. |
| `media_only` | No text or caption (request) | I can pass on text only for now. Write the request in words. | Поки що я передаю лише текст. Напишіть прохання словами. |
| `no_seat` | An owner request in a project with no seat (request) | This project has no orchestrator in Delegatus yet, so the request was not passed on. | У цього проєкту ще немає оркестратора в Delegatus, тож прохання не передано. |
| `queue_full` | 20 requests waiting (request) | Too many requests are waiting for this project's orchestrator. Try again in a while. | Оркестратора цього проєкту чекає забагато прохань. Спробуйте трохи пізніше. |
| `expired` | Undelivered for 24 hours (request) | Your request waited a day and was not delivered. Write it again if it still matters. | Ваше прохання чекало добу й не було доставлене. Напишіть його ще раз, якщо воно ще актуальне. |
| delivery recheck failed | Status changed while waiting | The line the sender would get if they wrote now (`not_member` or `no_access`) | Так само |
| not addressed, a chat bound to no project, stranger in a private chat, edits, bots, a message written before the grant, a reply whose project is outside the candidates | — | Silence | Тиша |

A message the legacy path of B4 refuses keeps its legacy outcome, which is
silence. The acknowledgment and status lines of §3.9 use the same languages and
are rendered by the server from fixed templates.

### 3.13 Cost on the poll loop

The receiver runs inside the bot's long poll (B1). Today it reads the whole
bridge report log for every batch when the owner is linked
(`reportReplies.ts:92`). I-4a-5 moves that read and the chat map of §3.4 behind
the first addressed human message of a batch, so a batch without one costs one
`bot()` read for the username and nothing more. The drain reads pending rows,
bounded by 20 per project. I-4a claims no speed gain; its tests count reads
through the ports.

## 4. Threats and abuse cases

| # | Case | What an attacker tries | Mitigation | Where |
|---|---|---|---|---|
| A1 | Impersonation by name | Set a display name or username equal to a member's or the owner's | Only `from.id` is matched; names are never compared | §3.3 step 4 |
| A2 | Taking over a link | Link someone else's account to one's own member | The code reaches only the account that pressed Start; only the holder of the browser's proof completes; `taken` refuses an account linked elsewhere | T3, T4 |
| A3 | Forged addressing | Make a message look like a reply to the bot | `reply_to_message.from.id` is built by Telegram; `external_reply` alone never counts | §3.3 step 2 |
| A4 | Forwarded messages | Forward an owner's or member's old message so it reads as theirs | Every `forward_*` key, `is_automatic_forward` and `via_bot` refuse; the sender gets `forwarded` | §3.3 step 1 |
| A5 | Anonymous admin or channel | Post as the group or a channel to hide who wrote | `sender_chat` refuses (`anonymous`) | §3.3 step 1 |
| A6 | Replay | Redelivered updates after a crash; resending an old request; a message written under an earlier link read late, or in the second of a relink | The row key is `sha256(bot:chat:message_id)`, so a redelivery lands on the same row; a resend is a new message from the same member, who is accountable for it; a message dated before the grant is refused, and one within two seconds after it gets `just_linked` | B5, §3.2.1 |
| A7 | Edits | Edit an admitted message to change what was asked, or edit a stranger's text into a request | Edits are never read; the delivered text is frozen at admission | §3.3 step 1 |
| A8 | Group chats with outsiders | A non-member asks the bot to do something | Refused with `not_member` once per 24 hours; never delivered | §3.3, §3.12 |
| A9 | The answer leaks into a group | A conversation answers with private details of the project in a thread that outsiders read | Free text is posted only by the seat; the desk posts server-rendered lines and drafts; the desk cannot read private conversations or search transcripts | §3.9, §3.7, S12 |
| A10 | Chat binding by a manager | A workspace manager adds a foreign chat to the workspace's directive list, or a topic of another project's forum, to make it an intake route | Only a verified report destination in the exact topic, passing the intake predicate, binds a chat; a directive list binds nothing; a chat with no destination gets silence and no project answer | §3.4 |
| A11 | Cross-project reach | A member of workspace A replies to a report of a project in workspace B in a shared chat | The reply's project is B; `canAct(B)` fails; `no_access`. A reply whose project is outside the chat's candidates gets silence | §3.4, §3.3 step 5 |
| A12 | Revoked member mid-conversation | Keep writing after revocation; rely on requests queued or journaled | Admission refuses; the dispatch authority refuses any leg whose grant ended at the queue and at the host's last guard; withdrawal stops a held or journaled operation; the revocation worker stops the desk and its workers | §3.8, S8 |
| A13 | Unlink, relink, or revoke-and-restore while queued | Requests from the old link keep going; the same account relinked looks identical | The row's grant epoch must equal the member's current one at the drain, at dispatch and at every reply; the trigger raises the epoch on every writer. Work a desk already started when the member only unlinked stands, and the owner can revoke the member to stop it | §3.2.1, §3.8 |
| A14 | The owner's connector through a member's request | Ask for a read of the owner's personal chats, or of the connector's files | The member's turn runs in a desk with no connector grant and a process boundary that denies the files; the seat receives only data | §3.7, §3.10 |
| A15 | An unrelated chat through the bot | Ask the desk to read or post in another chat | `telegram_bot_*` is refused to the desk; the reply tool takes no chat | §3.10, §3.9 |
| A16 | Prompt injection against the header | End the request with a fake `[bridge ref=N]` line or a fake header | The text is one JSON string; request rows carry no trailer | §3.6 |
| A17 | Settling the owner's question | Reply to a report so that the owner's open question counts as answered | Only legacy owner rows record the answer | §3.6 |
| A18 | Flooding | Make the bot spam the group with refusals; flood a desk | Status lines once per sender, chat and reason per 24 hours; at most 20 queued requests per project; at most five posts per row; per-member limits are I-4b | §3.12, §3.3 step 8, §3.9 |
| A19 | Both bots addressed | Mention the receiving bot and a clone in one message | Both paths may answer; each still applies its own identity rules | §3.1 |
| A20 | Bot token theft | Use a stolen token to read updates or post as the bot | The token cannot forge inbound `from.id`; a second reader shows as `another_reader` or `webhook_elsewhere` on the Telegram panel; the token stays in the owner-only store | `service.ts:996-1003` |
| A21 | A member's account taken over in Telegram | Act through a member's hijacked Telegram account | Outside Delegatus' control; the member unlinks from their session, or the owner revokes them, and A12 applies | T5 |
| A22 | Reply target gone | Delete the message so the answer lands elsewhere | The reply tool posts with `allow_sending_without_reply: false` and fails closed | §3.9 |
| A23 | Upgrade in flight | A waiting owner reply is dropped or sent twice when the store is reopened by the new build | Legacy rows keep their shape, recipient and operation identity; the one stamp does not touch them | §3.6 |
| A24 | A link attempt started before unlink | Complete a challenge with its valid proof and code after the member unlinked or was revoked | The challenge carries the grant epoch it started under and is consumed by the unlink; both steps refuse a stale epoch | §3.2.2 |
| A25 | The same second | An update written just before a relink is read as written after it | Admission needs `date >= floor(grant_since) + 2`; the window in between gets `just_linked` with no row | §3.2.1 |
| A26 | A member's desk reaches another project | A member of a workspace with two projects asks the desk to update a task, start a worker or act on a pipeline of the second one | The pin: every explicit and default target resolves against P before any mutation, launch or pipeline action | §3.7 |
| A27 | Agent reads installation credentials from disk | A request makes a worker read the owner's connector files, host keys or GitHub token | Launch class: credential-free environment, file allowlist, restricted sandbox, inherited by every child and stage, measured with synthetic material before the slice relies on it | §3.7, L3, L4 |
| A28 | Quota exhaustion by unresolved withdrawals | Fill the 20-row queue with operations whose withdrawal is uncertain | Unresolved rows charge the queue for 24 hours only, then are only retained; they reconcile against the operation's receipt | §3.8 |
| A29 | Substituted reply handle | Use a handle of another desk's row, or of a closed row | The capability is the row: the caller must be that row's recorded recipient and the row must be open | §3.9 |
| A30 | Revocation between the check and the write | A revoke commits while the delivery is being handed to the engine | The last guard reads committed state in the step before the native write; a later commit leaves the leg `delivered` with `after-grant-ended`, and the worker stops the desk | §3.8 |

## 5. Decisions recorded here

- **D1. Entry through the receiving bot only** (§3.1). Members' requests through
  relay clones wait for a member link per clone (§8).
- **D2. The orchestrator receives every request; the member's turn runs in a
  desk bound to that member's reach.** The plan and the pinned task name the
  project orchestrator as the receiver, and revision 3 keeps it. A member's own
  turn cannot run on the seat, because the seat keeps installation authority
  whoever writes to it (S3), its connector cannot be fenced per message (S4)
  and a bounded launch is what the product already enforces and revokes (S5,
  S6, S8). So the server hands every request to the seat as data (S1's
  pattern), runs the member's turn in a desk, and lets only the seat post free
  text. A seat that answers members under a per-turn fence is deferred (§8).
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
  unnoticed. A link attempt belongs to the grant it started under (§3.2.2).
- **D6. Plain mentions need a configuration, and the command and reply forms
  need none.** The supported configuration is privacy mode off or an
  administrator bot (§3.3.1). It is the owner's setting in Telegram.
- **D7. Free text in the group comes only from the seat.** The desk gets
  server-rendered lines and drafts (§3.9).
- **D8. Member intake is switched on by one code constant in the last increment
  of I-4a** (§6), so the earlier increments can land and be verified with no
  Telegram input reaching an agent.

## 6. Implementation slices

Each increment runs its touched test files by path in an isolated state
directory and passes the pre-push hook. Fixtures use invented Telegram ids, chat
ids and names that match no real account. A case that guards the boundary is
shown failing on main before the change and passing after it.

### Slice I-4a (next): a linked member's request reaches the orchestrator and the member's desk, and is answered in the thread

I-4a is delivered as six increments, each its own pull request with its own
acceptance. They can be verified without Telegram input until I-4a-5, and
member intake stays off (`memberIntakeEnabled()` false) until I-4a-6 turns it on.

| Increment | Depends on | Lands alone | First available to a person |
|---|---|---|---|
| I-4a-1 Grants and link proof | none | Yes | Nothing visible |
| I-4a-2 Desk process boundary, pin and tool list | lane 1bc24aa3 merged (both change `spawnCommand.ts`) | Yes | Nothing visible |
| I-4a-3 Dispatch authority and withdrawal | I-4a-1 | Yes | Nothing visible |
| I-4a-4 Publication surface | I-4a-1, I-4a-2 | Yes | Nothing visible |
| I-4a-5 Intake, rows, legs | I-4a-1 to I-4a-4 | Yes, with intake off | Nothing visible (off) |
| I-4a-6 Enable and guide | I-4a-5 | Yes | The linked member's end-to-end flow |

**I-4a-1 Grants and link proof** (§3.2). Touched: `src/lib/team/store.ts`,
`src/lib/team/contract.ts` (`grant_epoch`, `grant_since_ms`, the trigger and the
backfill; a read of both for one member), `src/lib/team/telegramSignIn.ts`
(epoch on challenge start, refusal in the Start handler and in `confirmTelegram`,
consumption of open link challenges in `unlinkTelegram`), `src/lib/team/members.ts`
(the same consumption in revoke and restore), `src/lib/team/events.ts` (new
actions). Acceptance, each case run with a frozen clock and fixed ids:
1. A pre-unlink attempt (valid proof and code) is refused after unlink, after
   revoke-and-restore and after relink; a fresh challenge completes.
2. The trigger raises the epoch for the sign-in code, the unlink route, revoke,
   restore, another process and a raw edit, and no other write; the migration
   backfill raises nothing and runs on the oldest supported SQLite
   (`src/lib/state/minimumSqlite.test.ts`).
3. The boundary function: an old update in the same second as a relink is
   silence or `just_linked` and never admitted; the first update with
   `date = floor(grant_since)+2` is admitted; unlink and relink of the same
   account, and revoke and restore, each give a new epoch and refuse a row of
   the old one.
4. Two challenges started on one grant: the second is refused after the first
   completes.

**I-4a-2 Desk process boundary, pin and tool list** (§3.7). Touched:
`src/lib/accounts/migration/contracts.ts` (the profile field and the durable
access helpers), `src/lib/runtime/structuredSpawn.ts` (policy, environment
allowlist, filesystem profile), `src/lib/agent/spawnCommand.ts` and
`src/lib/agent/spawnIdentity.ts` (the in-process launcher accepts the class; a
body cannot; lineage inheritance and the pin), `src/lib/runtime/structuredRecovery.ts`,
`src/lib/runtime/startup.ts` (carriage across recovery), `src/lib/pipelines/engine.ts`
(pipeline records and stage launches carry the class), `src/lib/mcp/workspaceFence.ts`
and `src/lib/mcp/bindings.ts` (closed list, pin, seat-addressing refusal),
`src/lib/team/memberRevocation.ts` (confirm desk targets), account-migration
contracts. Acceptance:
1. **First gate.** With synthetic owner material at the real state paths, in the
   home's credential files and in the environment, a desk, a worker it starts and
   a pipeline stage it starts each fail to read any of it through a shell
   command, for every supported engine; an engine that reads any is refused at
   launch (typed refusal) and the result is recorded in the PR. Allowed work in P
   (reading and editing the checkout, running its tests, committing in the
   pipeline worktree) succeeds in the same run.
2. **Every launch path.** The same denial and success run for a direct desk
   launch, a worker launch, a pipeline stage, a recovery after a host restart,
   an account migration successor and a resume; the persisted profile shows the
   class on each, and a request body, a role preset, a retry or a resume that
   asks for `full`, another project or another cwd is refused.
3. **Pin.** Two projects in one workspace: from the desk and below, task
   updates, worker launches and pipeline actions naming the second project, or
   an id that resolves to it, or an omitted project defaulting to it, are refused
   before any change, and the same calls on P succeed.
4. **Closed list.** From the desk and below, installation-wide calls
   (`account_limits`, `deploy_exact_sha`, `relay_trusted_requesters`), seat
   addressing (`send_message`, `send_message_to_orchestrator`,
   `ask_orchestrator_in_parallel` at the seat), `telegram_bot_*`, a request for
   `telegram` by a worker, transcript and memory search and a read of a seat
   conversation's messages are refused; `send_message` to the desk's own
   worker succeeds; the same installation calls from the owner's seat succeed in
   the same run.
5. **Authority survives a later author.** An owner browser send to the desk
   while a member's turn runs changes none of the above.

**I-4a-3 Dispatch authority and withdrawal** (§3.8). Touched:
`src/lib/runtime/structuredDeliveryController.ts` (the `telegram-request-`
branch of `authorizeDispatch`), a new `src/lib/telegram/bot/requestAuthority.ts`
(the synchronous check and `withdrawRequestLeg`), `src/lib/orchestrator/seatChannel.ts`
(unchanged behaviour, a shared status classifier only), `src/lib/team/memberRevocation.ts`
(withdraw pending legs). Acceptance, with hand-written rows and operation ids:
1. A journaled send and a coalesced batch are paused after the first check;
   the member is revoked before native handover; the real process is restarted;
   the ended grant produces zero engine input and the receipt reads
   `authority withdrawn`; a valid member of the same batch is delivered.
2. A revocation committed in the gap between the last guard and the native
   write leaves the leg `delivered` with `after-grant-ended`; one committed
   before it refuses; an unreadable store defers.
3. A lost acknowledgment reconciles to `delivered`; a `delivering` operation
   stopped before native handover reconciles to `refused`; 20 unreconciled
   withdrawals then a fresh valid request: the fresh request is admitted once the
   unresolved rows are 24 hours old, and rows stay retained.
4. The author row is written for a delivered leg only.

**I-4a-4 Publication surface** (§3.9). Touched: `src/lib/mcp/bindings.ts` and
`src/lib/mcp/workspaceFence.ts` (`telegram_request_reply`), `src/lib/telegram/bot/service.ts`
and `src/app/api/telegram/bot/` (the bound send with
`allow_sending_without_reply: false`), `src/lib/telegram/bot/store.ts` (reply
count, drafts), `src/lib/telegram/bot/requestLines.ts` (rendered lines, en and
uk). Acceptance, with hand-written rows:
1. **Private fact.** Seed a private same-project fact in a seat conversation.
   The desk cannot read it (the closed list), a draft containing it is not
   posted, and a desk call of kind `answer` posts nothing; the fact is absent
   from the group, while the acknowledgment, the status line and a benign
   seat-approved draft post in the same run.
2. A draft changed after approval is refused (hash); the seat's own `text`
   posts.
3. Capability: two open rows on one desk each post to their own message; a handle
   of a different desk, of a closed or expired row, and a call from a worker
   below the desk are refused; a send aimed at another chat is impossible
   (no argument); a deleted target posts nothing (`reply_target_gone`); the
   sixth post is refused.
4. An ended grant, an unbound chat and an expired row refuse with their codes.

**I-4a-5 Intake, rows and legs, with intake off** (§3.3, §3.4, §3.6, §3.12,
§3.13, §3.3.1). Touched: `src/lib/telegram/bot/reportReplies.ts` (legacy path
kept; the drain resolves each leg's recipient), a new
`src/lib/telegram/bot/memberRequests.ts` (admission, chat map, request text,
legs, expiry), `src/lib/telegram/bot/store.ts` (`kind`, member, epoch,
`admittedAt`, legs, `withdrawing`, the stamp of legacy rows, the fixed-line
ledger with 24-hour pruning), `src/lib/telegram/bot/service.ts` (bot id and
username, fixed lines, the reaction, `plainMentionsDelivered`),
`src/lib/team/workspaceDefaults.ts` (extract `chatReservedAgainst`),
`src/lib/runtime/messageOrigin.ts` (the `member-request` agent role),
`src/lib/team/authorship.ts` (author claim for a derived client message id),
`src/lib/team/events.ts`. Acceptance:
1. **Destination predicate.** An owner-written cross-workspace destination and an
   unpostable destination bind nothing; the legacy owner reply path behaves as
   on main (a private report chat, a voice-only notice with its exact trailer).
2. **Reply provenance.** A conversation topic reassigned from A to B: a reply to
   a message recorded for A gets silence and never reaches B; an ordinary reply to a
   correctly bound message resolves to its project; a mention with two
   candidates answers `ambiguous`.
3. **Plain mentions.** Stored privacy flag on and off, administrator status on
   and off: a plain mention is admitted only when one is on; `/ask@bot` and a
   reply are admitted in all.
4. **Legs.** A member request writes one row with a desk leg and a handoff leg;
   the seat's feed receives exactly one handoff with the member header, origin
   role `member-request`, no author row and no operator origin; the desk's feed
   shows the member's message with an author row once the host admits it; none
   settles a report question. Two members get two desks. A project with no seat:
   the handoff ends `no_seat`, the desk proceeds.
5. **Legacy upgrade.** A store written by the current build holds a legacy
   owner row never sent and one in flight (recipient and operation id set);
   reopened by the new build, each is stamped once and delivered or settled
   once under its own recipient and frozen client message id; after unlink and
   relink of the same account the stamped waiting row is refused.
6. **Restart and rotation.** A seat rotation after admission delivers once to the
   successor; a redelivered batch after a simulated crash adds no row and no
   second delivery; the test reopens the real store in a new process.
7. **Admission lines.** Strangers, revoked members and unlinked owners get
   `not_member` once per 24 hours; a linked member without access, `no_access`;
   forwarded, anonymous, `via_bot`, edited and bot messages are never delivered;
   the first two answer their line; header injection arrives as one JSON string.
8. **Poll cost.** A batch with no addressed human message makes no read of the
   report log, project settings or workspace rows (counting ports).
9. With `memberIntakeEnabled()` false, none of the admission paths writes a row
   or sends a line.

**I-4a-6 Enable and guide.** Touched: the constant `memberIntakeEnabled`,
`docs/guide/telegram.md:44-46` (today it says only the owner's reply reaches the
orchestrator; the new text states the plain-mention configuration of §3.3.1),
`docs/design/telegram-bot-account.md` (one paragraph). Acceptance, end to end in
isolated state with a scratch bot transport: request, acknowledgment, desk work
on a task in P, handoff observed at the seat, a seat-approved answer in the
thread with a private fact absent, the member's follow-up reply, the second
answer; a revoked member (`grant_ended`), an unavailable desk (`pending` then
`expired` with its line), a deleted target, and the 21st waiting request
getting `queue_full`. A scratch bot in privacy mode, if a token is available,
is run for what it delivers; without one the PR says the observation is
missing. From this increment on a linked member's flow is available.

### Slice I-4d: "from Telegram" in the feed, and the link text says what it enables

Depends on I-4a-6. `MessageChannel` gains `telegram` (`src/lib/runtime/messageOrigin.ts:97-101`),
stamped by I-4a's desk delivery and drawn in the recipient's feed as "<member> ·
from Telegram". The bot's link confirmation and the Team page's Telegram row say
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
revoked. It is cut: the dispatch authority (§3.8) and the revocation worker
cover the desk and its legs, and the seat sees the handoff.

## 7. Validation against the requirement

| Requirement | Where it holds |
|---|---|
| Delegatus knows who wrote | `from.id` against the sign-in link in a live grant (§3.2.1, §3.3 step 4); the author row and header name the member (§3.6) |
| … and what they may do | The authority table (§3.5) and the never-list with its checks (§3.10) |
| Only team members who linked their Telegram (4.1) | §3.3 steps 4-5 |
| An outsider gets one reply asking them to get an invitation (4.1) | `not_member`, once per 24 hours (§3.12) |
| Mentioning the bot or replying to its message | §3.3 step 2; plain mentions under the configuration of §3.3.1, `/ask@bot` and replies in every configuration |
| The request reaches the project orchestrator, which can start work | The handoff leg (§3.6); I-4a-5 acceptance 4 and I-4a-6 |
| The member's work starts under the member's reach | The desk, its pin and its boundary (§3.7); I-4a-2 acceptance |
| The answer comes back in the same thread | §3.9; I-4a-4 and I-4a-6 acceptance |
| Who asked and from where, in Delegatus | Author row and header in I-4a; the "from Telegram" label in I-4d |
| Accepted requests can start agents; outsiders must not | §3.10, §4 A8, A14, A26, A27 |
| Connectors do not cross member boundaries (f128bd39) | The desk's explicit grant and process boundary for the work a member's request causes (§3.7, I-4a-2 acceptance 1, 2, 4); lane 1bc24aa3 for member launches elsewhere |

## 8. Deferred — not currently justified

- **The installation seat taking the member's turn under per-turn authority.**
  It needs authority per turn (a conversation's calls judged by who wrote its
  newest input) and a connector that authenticates a conversation (S3, S4). The
  desk gives members the entry without either; the seat's own decisions after a
  handoff stay its own.
- **Members through relay clones.** Needs a per-clone code link from a relay key
  to a member (`docs/design/relay-trusted-requesters.md` §5.2) and adds an
  enrolment per member per clone; installations without a paired relay service
  gain nothing from it.
- **Requests in a private chat with the bot.** The plan's picture is the project
  chat, and a private chat names no project. A member gets `private_chat`.
- **Photos, files and voice messages** (plan item I-5). A caption is passed on
  as text with a note.
- **Per-member and per-installation limits** (plan item I-4b). The 20-request
  queue bound, the five-post bound and the installation's worker cap hold until
  then.
- **Chat scoping of the seat's Telegram bot tools.** The operator decided on
  2026-11-11 that a seat keeps every chat; this design does not reopen it.
- **Replies to messages posted by a clone or another sending bot.** They never
  reach the receiver (§3.4); the per-chat bot choice covers it.
- **Accepting edits** as corrections to a waiting request.
- **A per-chat switch** for members' requests (D3).
- **A Delegatus-side control for the bot's privacy mode.** It is a Telegram
  setting; the guide names it (§3.3.1).
- **Slack or other messengers.** The identity column is Telegram's; a second
  messenger needs its own proof first.
- **A Telegram-side agent** that answers simple questions before the desk and
  the seat see them. A second agent would add a second authority to keep in step.
