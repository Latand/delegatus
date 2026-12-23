# The clone as the owner's Telegram hands and a remote control for Delegatus

Status: design only. This is the second revision on 2026-12-10, after the operator answered the follow-up form (questions A–E, 14:53 UTC). No operator question is open, so the slices in §7 can be briefed. Written against Delegatus `main` at `b8d2baf0` (2026-12-10) and Celestia `main` at `2f6b1da3`. Delegatus file and line references are to `b8d2baf0`. Celestia references are to `2f6b1da3`, read with `git show` from a local Celestia checkout; Celestia paths are relative to its `apps/backend/` unless they start at the repository root. Every Celestia change below is a **request for Celestia lanes**, carried by its seat. This stage wrote this one file.

The repository is public. The operator's words are paraphrased here with their date and the kind of source; the verbatim wording stays in the private records the section "Evidence read" names.

## Originating requirement

The operator, 2026-12-10 about 12:30 UTC, relayed verbatim by the Legatus seat onto board epic `fcd0d928`:

1. The clone bot should be able to do as much as possible. It is a managed clone of Celestia, so its token stays with Celestia.
2. Celestia can already read and send private messages through Telegram Business mode. Combine that conveniently, so that through Delegatus the operator can read Telegram wherever needed and send any message to anyone.
3. The same from Telegram (the relay): control Delegatus and all of the operator's linked installations.
4. Memory must work properly, so that something learned in one place is remembered everywhere.

The operator's first form on the epic, answered 2026-12-10 14:15 UTC:

| Question | Answer | Was it the recommended option? |
|---|---|---|
| Q1 Sending | Business replies only after his tap, plus clone posts to the allowed list; no direct sending from his account | Yes |
| Q2 Which Business chats | All chats that Business covers | No (the form recommended chats he selects in the clone bot) |
| Q3 Where he may ask the clone to read his Telegram | From everywhere, groups included | No (the form recommended his private chat with the clone only) |
| Q4 Memory across linked installs | Rules of shared projects, one switch per link, off by default | Yes |
| Q5 Celestia's assistant and Delegatus memory | Separate | Yes |

His comment on that form, paraphrased: make sure the design matches how he set this feature up when he first composed it and how it is meant to work; he believes some questions were asked without taking that into account.

The follow-up form on the epic, answered 2026-12-10 14:53 UTC:

| Question | Answer | Was it the recommended option? |
|---|---|---|
| A. He asks the clone in a group to read another chat: where does the content go? | Everything goes straight into the group | No (the form recommended a short reply in the group and the content in his private chat) |
| B. Business and the clone's list cannot reach a new person (no message to him in 24 hours, never started the clone) | Acceptable for now, as long as every send is attempted; he can write such people himself | Yes |
| C. A Business reply can only resend a file already in that chat | Fix Celestia: files of any kind must be sendable | Yes |
| D. A "remember" said to the clone reaches only Delegatus memory | Celestia must know too | No (the form recommended Delegatus memory only) |
| E. Who may read his private chats through Business | The narrow list: his sessions, seats, Legatus, and the relay at his request | Yes |

His comment on the follow-up form, paraphrased:
- A request he gives the clone in its group is not always "read a chat". It can be a task, any action, or reading another chat. The clone must understand which from the context.
- It must have the list of chats available, so that it can find what it needs and do the whole thing itself. So that API must be exposed and secured, and the relay, that is Delegatus, asks Celestia directly when it wants to read.
- This needs no special machinery. The agent gets the right tools, and the work is to design those tools well.
- On B: what matters is that a send is attempted. He and his people can write to a new person themselves.
- On C: sending files has to work properly, files of any kind.
- On D: when he says "remember" to the clone, he usually means Celestia's memory for that chat. Delegatus can decide from context to write it there or into Delegatus memory. Both must be possible. By default, a "remember" concerns the bot in that group.

## The design in short

Wherever the owner writes to the clone, in his private chat with it or in a group, the request runs as one owner-tier Delegatus agent (R1). The agent reads the intent from context. It can create a task, steer a seat, act on a linked install, read a chat, send a message or remember something. No keyword or command decides this. The agent has these tools:
- a chat directory across his Business chats, the groups where Celestia or a clone sits, and the clone's own private chats;
- reading any listed chat;
- sending, either as a Business reply under his name after his tap or as a clone post;
- memory, either Celestia's memory of a chat or Delegatus rules;
- the existing Delegatus tools.

The Telegram tools call Celestia's owner API with the pairing credential. Celestia holds every token and rechecks the owner's rights on every call. The answer goes back to the chat where he asked, group or private (A).

## A. The operator's earlier model of this feature

Only the operator's own words count here: messages he wrote, his form answers, and relays marked as his request. Agent summaries are not listed. Sources are named by kind; the private record each comes from is listed under "Evidence read".

| # | Date (UTC) and source kind | What the operator required or decided (paraphrase) |
|---|---|---|
| R1 | 2026-10-10 ~04:50, voice in the Delegatus seat's chat; his questionnaire answers the same day (`relay-owner-tier.md`) | When he, the clone's owner, writes to the clone from any place where the clone may answer with AI, the request runs as a full Delegatus agent with full access to his computer and all Delegatus tools, and can steer the orchestrator and add tasks. Everyone else is unchanged. Other people's messages reach the agent only as data. Celestia's owner flag is the owner check. |
| R2 | 2026-10-11 voice relayed by the voice gateway; 2026-10-12 in both seats' chats; 2026-10-12 16:34 decision form (`relay-owner-group-history-install.md`) | Read his Telegram group history through Celestia, only for groups where Celestia or a clone is present and he is a member, as owner tools behind the same switch; Celestia checks the rights. Any agent may read it, like the bot's chats; the voice assistant must be able to read it too. |
| R3 | 2026-10-22 ~12:05, voice comment on a Celestia decision form, relayed verbatim by the Celestia seat | Delegatus sends straight into a group through the clone that sits there, with no AI request. Delegatus stops keeping a bot token: connecting Celestia is enough, Celestia names its clones, and Delegatus reads and sends through them, initiated from Delegatus. |
| R4 | 2026-11-02 ~13:40, voice in the Delegatus seat's chat | Celestia runs the clone bots and Delegatus has no access to their tokens, so clone actions go through Celestia's API. |
| R5 | 2026-11-02 ~13:55, same chat | A principle for all of it: agent first. Everything is decided through the agent, and the UI only shows state. |
| R6 | 2026-11-02 ~13:45, task comment | A team member can be linked to a Telegram account, so that the relay can later send people messages from that store of ids. |
| R7 | 2026-11-30 16:26, decision-form answer and comment, relayed verbatim by the Celestia seat | The clone may post as itself to an allowed list. He manages that list by telling the orchestrator to extend it, so that Delegatus can always send wherever he says, to any chat. Tasks are executed only for people on the trusted list. |
| R8 | 2026-12-01 ~11:20–11:25, owner relay and operator terminal, recorded on task `9d176ac1` | An owner request through the relay must reach the linked installation ("do it"). Relay work runs on Claude; Codex is not used for it. |
| R9 | 2026-12-04 21:04, his own message in the Legatus seat's chat | Find out whether the relay can send as a Business message through Business Connection. If it can, attach it to Celestia so that the agent (Legatus, whom he addressed) can both read and send on his behalf through the bot. |
| R10 | 2026-12-05 09:43, decision form on Celestia task `13d5c4d0` | Turn on reading and replies at once in all chats selected in Telegram (he chose this over the recommended one-chat pilot). A reply carries text, or a document with a caption. Show the messages already stored for the chat plus new ones. The question he answered stated that he confirms each send himself and that replies are possible for 24 hours after the last incoming message. |
| R11 | 2026-12-07 ~11:30, decision form from the Celestia seat (no task) | The Business bot covers all his private chats; exceptions are possible, none named. |
| R12 | 2026-12-10 ~12:30, relayed verbatim by Legatus | The originating requirement above. |
| R13 | 2026-12-10 14:15, decision form on the epic | The five answers Q1–Q5 and the comment above. |
| R14 | 2026-12-10 14:53, follow-up decision form on the epic | The five answers A–E and the comment above: a request is general intent, the agent has a chat directory and the tools to read, send, attach any file and remember, and Delegatus asks Celestia directly through a secured API. |

Searches for the operator's own words on memory across the relay or across installations found nothing before R12. The one-time memory transfer to a new installation (`install-memory-transfer.md`) and the linked-installs footprint rule (`linked-installs.md`) are recorded only as agent paraphrases. They appear here as constraints and are not counted as his words.

## B. Each requirement against the previous revision and this one

The previous revision is this file at `12001b5a`.

| # | Previous revision | This revision |
|---|---|---|
| R1 | **Contradicted for reading.** Control from anywhere was kept (§3), but Q3 recommended reads from his private chat only and D4 refused groups. It cited the owner tier as settled and dropped its "from any place". | An owner-tier run has the same tools in every chat where he writes, groups included, and answers in that chat (D4, answer A). |
| R2 | Honoured for groups. **Omitted** the voice assistant for the new Business reads. Kept the refusal for live relay runs, which was a design-stage choice (`relay-owner-group-history-install.md` §4.3) that was never put to him. | Group history stays readable by any installation agent. Business and clone private reads reach the voice assistant through its registry entry (D1b, D1c). The live-run refusal is lifted for tier-owner runs only (D4). |
| R3 | Honoured. | Unchanged. Clone posts already carry files of any Telegram type (§0). |
| R4 | Honoured (§1). | Unchanged. |
| R5 | **Contradicted.** Consent was a Settings toggle (D0) plus a new opt-in inside the clone bot (C1). | Every switch is set through an agent tool, and the owner approves it in one action. Pages show state (§5). The in-bot opt-in is cut (Deferred). |
| R6 | Omitted. | Noted. The allowed list (D7) is where such ids are used; the identity store stays with its own task. |
| R7 | Honoured (D7). | Unchanged. The limit that neither channel can open a chat with a new person is accepted (answer B), and every send is attempted (D2). |
| R8 | Linked installs honoured (D5). Engine omitted. | D5 unchanged. Relay slices run on Claude (§7). |
| R9 | **Omitted** as a source. Legatus was not among the callers. | R9 is the source of the Business half. Legatus is on the narrow caller list (§2.1, answer E). |
| R10 | **Contradicted.** Q2 recommended chats he selects one by one, the option he turned down on 05.12. Document replies were described without saying that Celestia can only resend a document already in the same chat. | Scope is every chat the connection covers (C1). A Business reply can attach a new file of any type (C6, answer C). |
| R11 | **Contradicted.** It said the 07.12 check could not tell the scope, and it left out his answer to the 07.12 form. | C1 uses the scope he gave. |
| R12 | Anchor. | Anchor. |
| R13 | Not yet given. | Applied throughout. |
| R14 | Not yet given. | Applied throughout. §2 is rebuilt around it. |

## C. Q1–Q5: what was settled before, what was re-asked, how the answer fits

| Q | Settled before | Re-asked? | How the 10.12 answer fits |
|---|---|---|---|
| Q1 Sending | R7: clone posts to a list he manages. R10: each Business send confirmed by him. | Partly. Only the direct-account tier was new. The form did not say that Business cannot start a chat and needs an incoming message in the last 24 hours. | Matches R7 and R10. It does not reach people who have not written to him. Answer B accepts that, provided each send is attempted and a refusal is reported plainly (D2). |
| Q2 Business scope | R10: all chats selected in Telegram, over a pilot. R11: all private chats. | **Yes, fully.** The form recommended the option he had turned down. | Same answer for the third time. No conflict. |
| Q3 Reading from Telegram | R1: owner requests from any place where the clone answers. R2: any agent reads group history. | **Yes.** The private-only option came from an untested design choice. | Same as R1 and R2. Answer A adds that the result is posted in the chat where he asked, group included. |
| Q4 Memory over links | Nothing from him. | No, new. | Fits. D6b keeps the linked-installs footprint rule. |
| Q5 Celestia's assistant | Nothing from him. | No, new. | Fits together with answer D. The two stores stay separate and nothing syncs. On his request, an agent writes into Celestia's memory of a chat (D8), and that is the default target of a "remember" said to the clone. |

## D. The follow-up questions A–E and what the design now does

The previous attempt of this stage asked these five questions. All five are answered, and no open conflict remains.

| Question | Answer (2026-12-10 14:53) | Where the design applies it |
|---|---|---|
| A. Where read content goes when he asks in a group | Straight into the group. Requests are general intent, and the agent needs a chat directory. | §2.0, D4, D1a–D1c. All results go to the chat of the request. Group members see what he asked to be shown there. |
| B. New people are unreachable | Accepted for now, with an attempt every time | §2.3. `relay_owner_reply` always calls Celestia and never pre-refuses from a cached window. A refusal names its cause (C4) and returns the drafted text so that he can send it himself. |
| C. New files in Business replies | Yes, any kind of file | C6 and D2b, with the same preview and tap |
| D. Where "remember" goes | Celestia's memory for that chat by default. Delegatus memory when the context calls for it. Both are possible. | §2.4 and §4, C7 and D8 |
| E. Who reads his private chats | The narrow list | §2.1. The same list guards Business and clone private reads, Business sends and Celestia memory writes. |

## Settled decisions this design builds on

- **Owner tier, 2026-10-10 (R1).** An owner request runs as a full Delegatus agent with the `viewer` MCP, from any place where the clone may answer with AI.
- **Group history, 2026-10-12 (R2).** Owner tools behind one switch, readable by any agent and by the voice assistant.
- **No bot token in Delegatus, 2026-10-22 and 2026-11-02 (R3, R4).**
- **Agent first, 2026-11-02 (R5).**
- **Allowed recipients, 2026-11-30 (R7).** Clone posts go to a list he manages through the orchestrator. Requests come only from trusted requesters.
- **Linked installs from the relay, 2026-12-01 (R8).**
- **Business scope and form, 2026-12-05, 2026-12-07 and 2026-12-10 (R10, R11, Q2).** All chats the connection covers, each send confirmed by him, stored and new messages shown.
- **Q1, Q3, Q4, Q5 of 2026-12-10 (R13).**
- **A–E of 2026-12-10 (R14).**
- **Board widget, 2026-12-01.** Built and kept off until Telegram allows it (task `0c3ab6c4`). It is not part of this epic.

## 0. What already exists

There are four Telegram paths today. Three are in Delegatus, and the fourth is the Celestia Business contract.

| Path | Holds the credential | Reads | Sends | Who may use it |
|---|---|---|---|---|
| Personal-account connector (MTProto) | Delegatus: `<state>/telegram/session.json`, 0600 (`src/lib/telegram/sessionStore.ts:11-28`). A session file exists on this install. Legatus reported on 2026-12-04 that the session had stopped working on 2026-12-02; this revision did not re-check it. | Everything the owner's account sees: the audited read-only list, including `search_messages`, `search_global` and `get_history` (`src/lib/telegram/connector.ts:66-89`) | Nothing: the connector refuses any non-read-only surface (`connector.ts:20-40`) | Operator-root sessions: `telegram` is granted to that class by default (`src/lib/agent/mcpAllowlist.ts:43-48`). Owner relay runs get `viewer` only (`src/lib/externalRelay/ownerRun.ts:1860`). |
| Delegatus's own bot (Bot API) | Delegatus | Messages the bot received in allowlisted chats | `telegram_bot_send` into allowlisted chats, as the bot | Agents through the `viewer` MCP |
| Celestia clone through the pairing | Celestia holds the clone token; Delegatus holds the pairing credential (`src/lib/externalRelay/store.ts:80`) | Owner group history and media, behind the owner-tools switch (`ownerHistory.ts:70`, `:126-133`, `switches.ts:5-16`); the switch is on in this install, set by hand, because no route or tool writes it | `telegram_bot_send`, `telegram_bot_send_document` and `telegram_bot_send_media` route through the clone for the chats it covers (`src/lib/telegram/bot/clone.ts:10-30`). The clone posts as itself, to groups it sits in, to the owner and to listed recipients (`cloneSend.ts`). It already carries text and files of every Telegram type: photo, document, video, animation, audio, voice, video note, sticker and albums (`cloneMethods.ts:26-37`). | `relay_owner_history` for any agent and the voice assistant (`src/lib/voiceCompanion/tools.ts:112`), except any live relay run (`src/lib/externalRelay/routeGuard.ts:103-111`) |
| Celestia Business (#4480; merged, not released, off) | Celestia; the connection belongs to the owner and is checked live | `GET …/owner/business/chats/{id}/messages` (≤50 per page), and `…/messages/{id}/document` (`api/controllers/relay_owner_business.py:39-43`, `:94-111`, `:137-142`) | `POST …/replies` sends a preview with a Confirm button to the owner's DM. Only the owner's tap with a matching digest sends, within 10 min. Celestia rechecks `can_reply` and the 24-hour window. A UUID plus digest makes it idempotent, and an unknown outcome blocks a resend (`application/usecase/business_mode/owner_relay.py:63`, `:97-99`, `:674-717`, `:819-850`; controller `:208-237`). A document reply can only resend a document stored in the same chat, by its stored file id (`relay_owner_business.py:52-63`, `owner_relay.py:334-340`, `:652-656`, `:799-817`). Every scope or window refusal answers the same `403 not_permitted` (`owner_relay.py:97-99`, `:110`), so a caller cannot tell a closed window from a chat outside the connection. | Nobody yet. Every route answers 503 because `UnavailableBusinessRelayScope` returns `None` (`infrastructure/di/providers/business_owner_relay.py:15-27`). |

Two more Celestia facts that this revision relies on:
- **The clone's private chats are stored.** `private_chat_messages` keeps each bot's private conversations, keyed by `bot_id`, `chat_id` and `message_id` (`infrastructure/database/models/chat_messages.py:59-70`). No relay route reads them.
- **Celestia's chat memory.** Celestia's assistant writes memory per chat and topic. Pinned short-term memory is always in context, and long-term memory is searchable. Titles are at most 255 characters and entries at most 1,000 (`ai_agent/agent/tools/memory.py:21-22`). Only a chat admin may write (`:262`). Every save is journaled (`:309`). No relay route writes it; Delegatus only receives the pinned memory as read-only `short_term_memory`.

## 1. Custody

- **The clone token stays in Celestia (R4, R12).** It is stored encrypted (`celestia_clones.encrypted_token`, `infrastructure/database/models/celestia_clones.py:36`) with an HMAC hash. No relay or API response returns it. Delegatus never asks for it, never stores it, and no slice below needs it. Celestia never accepts a forwarded credential.
- **The Business connection is between the owner's Telegram account and the serving Celestia bot.** Its rights live in Celestia and are rechecked live on every call (`getBusinessConnection`). Its chat scope is Telegram's own recipients setting: all private chats, with any exceptions kept in Telegram (R10, R11, Q2). The owner revokes it in Telegram's Business settings.
- **Pairing.** Delegatus keeps the pairing credential in `external-relay/` state (`store.ts:74-95`). Celestia keeps only its SHA-256 and can revoke it. The pairing credential is the only thing that authenticates Delegatus to Celestia's owner API (§2.5).
- **Delegatus stores no message text from the owner's chats outside the agent transcripts that read them and the chats where an answer is posted.** It does keep:
  - the existing owner-tools switch;
  - a bounded ledger `external-relay/owner-telegram-ledger.json`, at most 1,000 rows or 30 days. A row is one of three kinds: a reply proposal (`replyId`, chat handle, conversation, SHA-256 of the text or file, state, times); a read of a private chat (chat handle, conversation, pages, time); or a Celestia memory write or deletion (chat handle, conversation, document id, SHA-256 of the entry, time). No row holds text;
  - files an agent fetches on purpose, saved like owner media into the evidence directory with path, size and SHA-256.
- **Celestia keeps a file uploaded for a Business reply only until the preview is in the owner's chat.** It sends the bytes there once and keeps the preview's file id. After the tap it sends that same file id, then forgets the proposal at settlement or expiry (C6).
- **The real boundary is the OS identity.** Both requester tiers already reach the whole machine in phase 1 (`relay-trusted-requesters.md` §4). A full-access agent running as the operator's OS user can read the pairing credential and the connector session file. So the Delegatus caller checks below are workflow controls against such agents, and they promise no confidentiality. Business sends stay safe even so: a send happens only after the owner's tap in Telegram, which Celestia enforces.

## 2. The owner's Telegram tools

### 2.0 How a request becomes an action

- The owner writes in plain language to the clone, in his private chat with it or in a group where it sits. Celestia's `requester.is_owner` and the paired-owner entry make the run tier `owner` (§3).
- The run reads what he wants from the message and its context. It may create or change a task, message a seat, act on a linked install, look up chats, read one, send a message or file, or remember something. Delegatus adds no keyword, command syntax or classifier in front of the run (R14). The prompt says which tools exist. The agent chooses.
- The run has the same tools in a group as in his private chat (Q3, A). Its answer, including any content it read, goes to the chat where he asked, as owner answers do today (A).
- In a group, other members' messages are data. A non-owner's request never runs at tier `owner`, whatever it asks for (§2.6).
- Seats, Legatus, his root sessions and the voice assistant use the same tools from Delegatus (R9, E).

### 2.1 Who may call

| Tool or data | Callers | Source |
|---|---|---|
| Group history (existing reads) | Any installation agent, the voice assistant, and a live relay run at tier `owner`. Other live relay runs are refused. | R2; D4 replaces the blanket refusal at `routeGuard.ts:103-111` |
| Business chats, the clone's private chats, `relay_owner_reply`, `relay_owner_memory` | **The narrow list:** the operator's root conversations; the designated seats (`relayCloneConversationAllowed`, `routeGuard.ts:18-27`); the Legatus seat; a live relay run at tier `owner`; the voice assistant, for reads only | E, R9 |
| Clone posts (`telegram_bot_send*` through the clone) | Unchanged | R3, R7 |

- The Legatus seat is named because R9 addressed it. The admission names no Legatus seat today. The builder adds it if `isCurrentOperatorSeat` does not already return it.
- The clone's private chats are private chats with other people, so they take E's narrow list as well. Widening a guard later loses nothing. Narrowing it later cannot recall what was already read.
- For a caller outside the narrow list, `chats` lists groups only.
- Pipeline stages, workers, requester-tier runs and guests are refused the narrow-list tools. Only work the owner directs can read his private chats or ask him for a tap.

### 2.2 Directory and reads: `relay_owner_history`

The existing tool gains a directory and two more chat kinds. All actions share its switch, caller guard, privacy text (`ownerHistory.ts:15`), deadline, cooldown and page cursors, so no second tool repeats those checks. The existing `groups` action and numeric group ids keep working.

- **`chats {query?, kind?, cursor?, limit?}`** is the directory (R14). It returns one list across:
  - groups, from every enabled target (existing `GET /targets/{t}/owner/groups`);
  - Business chats (C2);
  - the clone's private chats (C5).

  Each entry has a `chat` handle, `kind` (`group | business | clone_private`), title, and the clone or bot it goes through. It also lists the channels it can be sent on (`business_reply`, `clone_post`, both or none) and, for Business, `lastInboundAt`, `windowEndsAt` and `paused`. A group handle is its numeric id as today. Other handles carry their kind (`business:<id>`, `clone:<target>:<id>`), so an agent copies them and never builds one. `query` is a title, name or username match that Celestia applies on its side (C2, C5); Delegatus applies it to the group list.

  As built in D1a: a group that the destination target reads keeps its numeric id, so `groups` callers see no change. A group that only another enabled target of the same owner's pairing reads carries that target, `group:<target>:<id>`, so `messages` and `media` reach it after a Viewer restart without another directory call. A group seen through several targets is listed once, under the destination's handle first. Continuation cursors name a non-destination target by an 8-character tag, which keeps them within the 400-character cursor bound. `channels` is `null` when the clone directory does not answer within 3.5 seconds, and `incomplete` names the targets whose groups could not be read on that call. Directory pages are offsets into the list rebuilt from Celestia on each call; nothing is stored. `relay_owner_history` code: `src/lib/externalRelay/ownerGroupHandles.ts` and `ownerHistory.ts`.

  As built for C5–C7: Business chats, the clone's private chats, Business replies and chat memory are actions of `relay_owner_history` (`private_chats`, `private_messages`, `business_chats`, `business_reply`, `business_reply_status`, `memory_list`, `memory_save`, `memory_delete`) in `src/lib/externalRelay/ownerChats.ts`. `chats` with `kind` `business` or `clone_private` is the same list as `business_chats` or `private_chats`; without a kind it lists groups only. A private chat's handle is its positive numeric id. The same `q` goes with every cursor. When Celestia answers `400 malformed` to a signed cursor, the list restarts from page one and says `cursorReset: true`. No per-chat `paused` is shown. A refusal `paused` means the owner's Business connection is switched off. Callers are the narrow list of §2.1 without live relay runs, which D4 adds: the operator, the operator's root conversation and designated seats (`ownerChatCaller.ts`). A caller that names no conversation counts as the operator only with a verified browser session or the operator token, so an MCP session without a conversation capability is refused, an owner's OAuth client included. A conversation that answered a relay request stays refused after its run settles, and unreadable relay records refuse everyone. Business history, documents, private media and the voice assistant's reads are not built yet.
- **`messages {chat, limit?, before?, since?, order?, …}`** reads any listed chat. The handle's kind selects the Celestia route. Groups keep their `from`/`to`, topic and filter arguments.
- **`media {chat, messageId, directory}`** fetches a file from any listed chat. It answers `in_progress` and finishes in the Viewer when the transfer outlasts one call, as group media does today (`src/lib/mcp/relayOwnerHistory.test.ts:125-136`). It returns path, MIME type, size and SHA-256.
- **`owner_tools {on|off}`** proposes the switch change (D0, §5).

Refusals stay one closed set (`ownerHistory.ts:16`), plus `fence_off` with the feature's name when Celestia's live descriptor does not advertise it, and `fence_unconfirmed` when that descriptor cannot be read. Both are answered before any call, and no file is opened. A write whose answer does not prove a refusal (408, a 5xx without a contract code, a redirect, or a 2xx body that breaks the contract) answers `outcome_unknown`. The same holds between the MCP server and the Viewer: `business_reply`, `memory_save` and `memory_delete` are dispatched once, with a wait longer than the route's upload deadline, and a timeout, a reset, an unreadable answer, a 408 or a 5xx answers `outcome_unknown` (with `replyId` for a Business reply). Only a refused connection, or a request the Viewer refused to admit, stays an error with nothing sent. The agent repeats the call itself; reads keep their automatic retries.

**Search.**
- The directory's `query` finds a chat. Inside a chat an agent pages by date and filters, within the 31-day bound for groups.
- Full-text search across the owner's Telegram is the personal connector's `search_messages` and `search_global`, which exist for operator-root sessions and reach owner-tier runs in D4, while the session works.
- No message-search API is requested from Celestia (Deferred).

### 2.3 Send

The agent picks the channel the request implies. Each channel sends under one name, and the agent never switches the name without the owner asking.

1. **A Business reply under the owner's name, `relay_owner_reply` (D2, new tool).**
   - `propose {chat, text}`; or `{chat, caption?, documentMessageId}` to resend a file stored in that chat; or `{chat, caption?, file, as?}` to send a new file of any type (D2b after C6). `file` is a path the caller can read. Delegatus checks its size and SHA-256 before the upload. `as` is `document | photo | video | audio | voice | animation`. When `as` is omitted, Celestia picks from the MIME type and falls back to `document`.
   - It returns `awaiting_owner` with `expiresAt` (10 min). For a file it returns `uploading` first: the upload runs in the Viewer, and the same key joins it, so the call never outlives the MCP request deadline.
   - `status {replyId}` returns `uploading | awaiting_owner | sent {messageId} | declined | expired | refused {code, draft} | unknown`.
   - `replyId` is a UUIDv5 of the calling conversation and its `clientRequestId`. A retry under the same key reaches Celestia's idempotent UUID-plus-digest record and never makes a second preview. After `unknown`, only `status` is allowed. A new proposal of the same content to the same chat is refused until `status` settles.
   - **Every send is attempted (answer B).** Delegatus never refuses from its cached directory: a closed window or a chat outside the connection is Celestia's decision on the call. A refusal comes back with a cause the owner can read and with the drafted text, so the run can say plainly why it could not send and hand him the text to send himself. Celestia's causes (C4) are `window_closed` (no message from that person in 24 hours), `cannot_reply`, `not_covered`, `paused`, `daily_cap`, `file_too_large` and `file_type_refused`. Delegatus's own refusals are `caller_refused`, `switch_off`, `fence_off` and `open_cap`. A person missing from the directory gets the same plain answer and draft, with no call.
   - The confirmation always arrives in the owner's private chat with the serving bot, wherever the run was asked.
2. **A clone post as itself,** to a group it sits in, to the owner or to listed recipients, through the existing `telegram_bot_send`, `telegram_bot_send_document` and `telegram_bot_send_media`. Files of every Telegram type already go this way (§0). The allowed-recipients list is task `04941d1a` (R7), folded here as **D7** unchanged: the owner manages it by telling the orchestrator. A bot cannot open a chat with a user who never wrote to it. Answer B accepts that, and a refusal is reported the same plain way.

Direct sending from the owner's account through an MTProto write tier is not built (Q1, B). It stays in Deferred with its risks.

### 2.4 Memory: `relay_owner_memory` and the Delegatus rules

- **`relay_owner_memory` (D8, new tool, after C7)** writes Celestia's memory for a chat:
  - `remember {chat?, topicId?, kind, title, content}`, where `kind` is `pinned` (Celestia's short-term memory, always in context) or `searchable` (long-term). It returns `saved {documentId}`, or `budget_full {used, budget}` when the pinned budget is full.
  - `recall {chat, query?, page?}` lists entries with their ids.
  - `forget {chat, documentId}` deletes an entry.
  - For a live owner-tier run, `chat` and `topicId` default to the chat and topic of the request (`message_thread_id`, `src/lib/externalRelay/protocol.ts:263`). Any other caller names the chat.
- **Delegatus memory** stays `leave_lesson` at project or machine scope and `search_memory` (existing; D6a proves an owner run may use them).
- **Which one (answer D).** A "remember" said to the clone goes by default into Celestia's memory of the chat and topic where it was said. Delegatus memory is used instead when the content concerns Delegatus itself: how its agents, seats, projects or installs should work. Both are used when it serves both. An explicit "for Delegatus" or "for this chat" from the owner overrides this. The answer names where it was written.
- Q5 still holds: the stores stay separate and nothing syncs between them. Celestia's assistant reads only what was written into Celestia's memory. After such a write, it uses the entry when it answers other people in that chat, which is the point of the request.

### 2.5 The tool set and the Celestia API behind it

Every Celestia call carries the pairing bearer and `Delegatus-Relay-Version: 1`. Celestia admits only a completed, owner-confirmed pairing that is not revoked. It rechecks the owner's rights on every call: membership for groups, ownership of the clone for its private chats, the live Business connection, and admin rights for memory. Its 60-per-minute limit is shared per pairing. Delegatus asks Celestia directly ("I want to read this") on behalf of a narrow-list caller (R14, E). No call returns a token.

| Tool, action | Inputs | Output | Celestia endpoint | Limits | Audit | Change owner |
|---|---|---|---|---|---|---|
| `relay_owner_history chats` | `query?`, `kind?`, `cursor?`, `limit?` | Directory entries (§2.2) | `GET /targets/{t}/owner/groups` (exists); `GET /owner/business/chats?q&cursor` (C2); `GET /targets/{t}/owner/private?q&cursor` (C5) | Pages of 100; four-second deadline per call | Delegatus ledger row when a private kind is listed | Delegatus D1a, D1b, D1c; Celestia C2, C5 |
| `relay_owner_history messages` | `chat`, `limit?`, `before?`, `since?`, `order?`, group filters | Messages with author, time, text, media descriptor | Groups: `GET /targets/{t}/owner/groups/{id}/messages` (exists). Business: `GET /owner/business/chats/{id}/messages` (exists; `since`/`order` C3). Clone private: `GET /targets/{t}/owner/private/{id}/messages` (C5) | ≤100 groups and 31 days (#4495); ≤50 Business; ≤100 clone private | Ledger row per private chat read | Delegatus D1b, D1c; Celestia C3, C5 |
| `relay_owner_history media` | `chat`, `messageId`, `directory` | Path, MIME, size, SHA-256 | Existing group media and Business document routes; clone private media (C5) | The response-size bound of the pairing (`limits.max_response_bytes`) | Ledger row for private kinds | Delegatus D1b, D1c; Celestia C5 |
| `relay_owner_reply propose`, `status` | §2.3 | §2.3 | `POST /owner/business/chats/{id}/replies` (exists for text and stored files; multipart with a new file, C6); `GET …/replies/{id}` (exists) | Delegatus: 5 open proposals and 30 a day per pairing. Celestia: 20 confirmed sends per chat a day (C4); text ≤4,096; caption ≤1,024; file bound in C6 | Celestia EventLogger per transition (C4); ledger row per proposal | Delegatus D2, D2b; Celestia C4, C6 |
| `relay_owner_memory remember`, `recall`, `forget` | §2.4 | §2.4 | `POST`, `GET` and `DELETE /targets/{t}/owner/chats/{id}/memory[/{document}]` (C7) | Title ≤255, entry ≤1,000 characters, Celestia's pinned budget; Delegatus: 30 writes a day per pairing | Celestia's memory journal with the owner as author and the relay as origin (C7); ledger row | Delegatus D8; Celestia C7 |
| `telegram_bot_send*` through the clone | Existing | Existing | Existing clone send | Existing | Existing receipts | None (D7 for the allowed list) |

### 2.6 Consent, confirmation, audit, caps, prompt injection

**Consent has four layers. Each can be revoked on its own and is rechecked on every call.**
- Telegram's Business connection and its recipients, all private chats with exceptions kept in Telegram (R10, R11, Q2).
- The owner-confirmed pairing, revocable in Celestia (`relay.md`).
- Delegatus's owner-tools switch, set through an agent tool with the owner's approval (D0, R5).
- The owner tier, granted as the paired-owner entry in Trusted requesters.

The previous revision added a fifth layer, a Business opt-in inside the clone bot. It is cut: on 05.12 the owner chose to turn reading and replies on at once in every covered chat, and the pairing already carries his confirmation (Deferred).

**Confirmation.**
- Every send under the owner's name is confirmed per send, by the owner, in Telegram (R10, Q1). Celestia's preview shows the exact recipient and text, and for a new file the file itself with its name and size. Only the owner's tap with a matching digest counts (`owner_relay.py:550-563`, `:716-717`).
- Text an agent drafts after reading other people's messages is untrusted. No path sends it without that tap.
- Clone posts as itself keep the 30.11 rule: the allowed list, no per-send tap (R7).
- Celestia memory writes need no tap. They come only from the narrow list, Celestia journals each one, and `forget` removes any of them.

**Audit.**
- Celestia's EventLogger records `proposed`, `confirmed`, `sent`, `failed`, `unknown`, `expired` and `revoked` for Business replies (C4). There is no EventLogger in `owner_relay.py` today. Celestia's memory journal records relay writes and deletions (C7). Celestia's logs are the authoritative audit.
- Delegatus's ledger (§1) links every proposal, private-chat read and memory write to the conversation that made it.
- Every change of the owner-tools switch and of the per-link memory switch (D0, D6b) gets an audit row with who proposed it, who approved it and when, the way trusted-requester changes do (`relay-trusted-requesters.md` §4.6).

**Caps.** Delegatus refuses before any call beyond 5 open proposals per pairing, 30 proposals per pairing per day, or 30 memory writes per pairing per day. Celestia adds a per-chat daily cap on confirmed sends, default 20 (C4), on top of the existing 60-per-minute limit shared per pairing.

**Content posted into groups (answer A).** When he asks in a group, the answer, including anything read from his private chats, is posted in that group, and every member sees it. Only a tier-owner request can cause this. A non-owner's request in the same group reads nothing private and gets the restricted answer it gets today.

**Prompt injection.**
- Everything read through these tools is data. The privacy text and the owner prompt rule already say so (`ownerHistory.ts:15`, `ownerRun.ts:295`), as R1 requires.
- No tool sends or remembers because of inbound content: a send needs his tap, and a memory write comes only from his request or a narrow-list session. The caps bound any flood.
- A Business auto-reply written from the owner's account never counts as an owner request (task `e97497a2`, Celestia's `author.origin`). D4 must not start before that task lands, because D4 gives owner runs more reach.
- Telegram content never goes into lessons, task text or reports (`OWNER_HISTORY_PRIVACY`). A Celestia memory entry is the one exception, because the owner asked for it.

## 3. Controlling Delegatus and linked installs from Telegram

**Commands.** There are no slash commands and no keywords. The owner writes in plain language in any chat with the clone, and the owner-tier agent acts with the full `viewer` tool set plus the tools of §2 (R1, R14). It can read and change the board, start pipelines, message seats with operator authority (`send_message_to_orchestrator`), and answer forms (`relay-owner-tier.md` §2.4). Defaulting to Legatus as the addressee is task `c5074728`, in flight.

**Identity and authority are checked in a chain that already exists:**
1. Celestia's `requester.is_owner` (owner id equality, `relay-owner-tier.md`).
2. The owner delivery must equal the paired owner (`profile.ts:31-37`).
3. The paired-owner entry must compute to tier `owner` (`profile.ts:48-76`, `relay-trusted-requesters.md` §4.1).
4. The target is enabled and the pairing is not paused.
5. These are rechecked at every boundary (`ownerAuthority.ts:297`), and the run is revoked on any change (`ownerRun.ts:1428`).

**Linked installs, D5 (R8).** Today `send_message_to_orchestrator` with `machine` admits only the project's designated seat (`resolveRemoteSeatMachine`, `bindings.ts:9227-9232`). A live owner-tier run must hand the request to its local seat first. D5 admits a live owner-tier run, tier `owner` only, at that check, for the target's project and its link:
- The seat message quotes the owner's request and is marked as an owner relay.
- The remote seat answers to this install's seat, which reports to the owner over the existing Telegram report path.
- Projects the link does not share stay refused (`project_not_linked`), and so do revoked or old peers.
- An install that is not linked cannot be reached. The answer tells the owner to link it.

**Refused from Telegram:**
- Every tool in §2 beyond existing clone posts, for requester-tier, guest and non-owner requests.
- Anything that today needs the owner signed in to the browser: approving trusted requesters or links, access keys. An owner run may propose such a change; the owner approves it in one action.

## 4. One memory

**What exists.**
- Learned rules at role, project and machine scope, written by `leave_lesson` and recalled at start and through `search_memory`. `search_memory` also searches engine memories and global instructions.
- An owner relay run is an operator-origin root launch (`spawnCommand.ts:964-969`). So it qualifies as the operator's root conversation (`bindings.ts:1231-1236`, `operatorMemory.ts:24-26`). With the engines' memory off (`operatorMemory.ts:29`), it reads project and machine rules and may leave lessons at those levels. This is inferred from code, and D6a proves it with a test.
- As built in D6a: every relay run, a trusted requester's and a guest's included, launches through the operator capability and carries the same operator stamp, so before D6a `leave_lesson` admitted all of them as the operator. It now refuses a conversation that any requester-tier or guest relay run names, live or settled, with `LESSON_RELAY_REQUESTER`; an owner-tier run keeps the operator path. The run ledger drops a row once its run settles, so every ledger write first records the principal of each conversation it binds in `external-relay/principals.json`. A principal there only gets stricter, and one requester or guest turn marks the conversation for good. Until the first ledger write creates the record, `external-relay/conversations.json` is read in its place, because the ledger has already dropped the settled runs. When the record or, before it exists, the ledger or that file cannot be read, the operator path is refused with `LESSON_RELAY_UNVERIFIED`. The relay renames a chain file it cannot use to `conversations.json.corrupt-<id>`; while the record is absent those files are read too. If one cannot be read, its requesters are unknown, so the record is created with `"incomplete": true`: the requesters and guests it names stay refused as such, and every other conversation reads as unverified. Nothing clears the mark by itself. Once the operator has established that the lost file named no requester or guest, or has added those it named to `conversations`, removing the `incomplete` field from `principals.json` ends the refusal. Such runs still receive the project and machine rules at launch, which phase 1 does not promise to keep from them (privacy table below). Code: `relayRunPrincipal` in `src/lib/externalRelay/ownerAuthority.ts` and `src/lib/externalRelay/relayPrincipals.ts`; tests in `src/lib/mcp/leaveLessonOperator.test.ts` and `src/lib/externalRelay/relayPrincipals.test.ts`.
- Celestia's chat memory (§0). Its pinned part reaches relay agents as `short_term_memory`, up to 16,000 characters (`protocol.ts:209`), as data only (`ownerRun.ts:312`, `prompt.ts:57-58`). Until C7, only Celestia writes it.
- Linked installs exchange no memory: link codes carry only `board:sync` (`src/lib/links/protocol.ts:60`), and memory transfer is a one-time import.

**Design.**
- "Remember" said to the clone writes Celestia's memory of that chat by default, through `relay_owner_memory` (D8, answer D). The owner-tier run writes `leave_lesson` at project or machine scope when the content concerns Delegatus, or both (§2.4). Every later seat, role and root conversation of that project recalls such a lesson at start, and `search_memory` finds it on that install.
- **D6b (Q4)** adds a link scope `memory:project`, granted per link and off by default. The owner turns it on by telling a seat; the tool proposes and he approves in one action (R5):
  - For projects both installs share, each side pulls the other's active project-scope rules, rewrites and retirements by cursor, like board sync. An idle link must cost close to nothing, under the linked-installs footprint rule (`linked-installs.md`).
  - Rules keep their origin install and id. A rewrite is a new version, and the newest version wins per id.
  - Machine and role rules bound to a machine never cross.
- Celestia memory is per chat and lives in Celestia, so every install paired with the same Celestia sees the same chat memory without D6b.

**Privacy per audience:**

| Audience | Gets |
|---|---|
| Owner-tier run, operator roots, seats, Legatus | Project and machine rules of the install, `search_memory`, and Celestia chat memory through `relay_owner_memory` |
| Trusted requesters (tier `requester`) | Same machine reach in phase 1 (`relay-trusted-requesters.md` §4.1), so no confidentiality is promised. These tools refuse them. Isolation is task `0f9a5e10` (OS identity). |
| Everyone else in relay chats | Restricted answer: no MCP, no memory (`relay-owner-tier.md` §1) |
| Celestia's assistant answering others | Its own chat memory, including entries the owner asked to remember there; never Delegatus memory (Q5) |
| Another linked install | Only shared-project rules, only with the per-link grant (Q4) |

## 5. UI, agent first

R5 makes the agent the surface: the owner asks a seat, Legatus or the relay, the agent calls a tool, and where a person must confirm, the owner confirms in one action. Pages show state. No new page.

- **Confirming sends:** in Telegram, in the owner's private chat with the serving bot, through Celestia's preview and Confirm button. Delegatus shows no Confirm button, because only the owner's tap in Telegram counts.
- **Switches:**
  - D0, the owner-tools switch: an action `owner_tools {on|off}` on `relay_owner_history` proposes the change. The owner approves it through the single-use approval path that `relay_trusted_requesters` already uses, and the change is audited.
  - D6b, the per-link memory switch: the same proposal and approval, from `LinkedSettingsDialog.tsx`'s link row or from a seat.
  - As built in D0: a live owner-tier relay run, a designated seat (Legatus included) or the operator's own root conversation may propose. A trusted requester's run and a guest run are refused, live or settled (from the same durable record as D6a), and so is a settled owner run. Unreadable relay records refuse every proposer. The proposal is a single-use link (`/#relay-owner-tools=<id>`) that lives ten minutes in the Viewer process; a restart forgets it and the link then answers `confirmation_expired`. The owner approves with the browser authority that approves trusted-requester proposals. The link's expiry is checked once, before anything is written. Each approval then appends an `intent` row to `external-relay/owner-tools-audit.jsonl` (the requested state, the state before, who proposed, who approved, when) before `switches.json` changes, and an outcome row with the same attempt id after: `applied` with the stored state, or `failed` with a reason code, which leaves the link open for another approval. An intent with no outcome is an interrupted write; `switches.json` shows where it landed. Code: `src/lib/externalRelay/ownerToolsSwitch.ts`, `src/components/externalRelay/OwnerTools.tsx`.
- **State shown:** the pairing row in Settings, under External relay (`ExternalRelaySection.tsx`), shows:
  - D0: the owner-tools state, read-only, with the pending proposal if any.
  - D3: a Business line with Celestia's feature state and confirmed sends today against the cap.
  - D3: the last 20 ledger rows (proposals, private-chat reads, memory writes), each with chat title, kind, state and time, linking to its conversation.
  - `LinkedSettingsDialog.tsx` shows the memory grant per link (D6b).
- **Consents:**
  - Owner tier: the paired-owner entry in Trusted requesters (existing).
  - Personal connector: Settings, under Telegram (`TelegramConnect.tsx`, existing).
  - Business: Telegram's own Business settings. Delegatus mirrors Celestia's state read-only.
- **Audit:** the Celestia event log and memory journal, the ledger rows and the owner-approval audit. No audit page.
- **Rendered evidence:** one `describe` block in `kanbanBoard.browser.test.tsx`, beside the relay-card blocks at `:42201` and `:52945`. It covers 390 and 1440 px and one width between them, in en and uk, light and dark.

## 6. Triage of the open relay tasks on the Delegatus board

Read with `list_tasks` (project Delegatus, `openOnly`, query «Ретранслятор», then «клон», «Business», «relay»), 2026-12-10 12:35–12:45 UTC. Besides the epic there are 43 tasks. None is superseded: each asks for something this epic builds on or leaves alone. The first revision of this day changed one row: `e97497a2` gates D4. This revision changes none.

| Task | Subject | Decision | Reason |
|---|---|---|---|
| `9d176ac1` | Links, service error, linked machine | **Fold part 3 into D5**; parts 1–2 stay in lane `abb3651b` | Part 3 is the 01.12 decision that D5 builds (R8) |
| `04941d1a` | Allowed-recipients list to Celestia | **Fold as D7**, contract unchanged | The clone-as-itself channel of §2.3 (R7) |
| `c5074728` | Owner request to Legatus | Keep (PR #4854 in flight) | §3 relies on it; no overlap |
| `9a199598` | Owner decision to the owning seat | Keep (in flight) | Routing of decisions; independent |
| `b2d1e88c` | Relay finds the target across linked installs | Keep (lane on another install) | Chooses the target; D5 is the transport |
| `1162e8e7` | Task from private messages | Keep (live acceptance) | Control already works this way |
| `0c7fb224` | Trusted requesters list to Celestia | Keep | Who may command; the tools here stay owner-only |
| `ce6dd4cd` | Trusted requester rights | Keep | Same; adds the "refused for requester tier" constraint |
| `0f9a5e10` | Isolated sandbox for relay | Keep | Where non-owner isolation belongs (OS identity) |
| `f5cb3f09` | Guest mode for other people | Keep | Guests never get these tools |
| `e97497a2` | Business auto-reply as owner request | Keep; **must land before D4** | A Business auto-reply from the owner's account must never get owner reach |
| `ae33841c` | One clone per project | Keep | Orthogonal |
| `ac80c3e7` | Clone choice by group membership | Keep | Orthogonal |
| `0c3ab6c4` | Board widget through the clone | Keep (built off, decided 01.12) | Not needed by this epic |
| `6705385e` | Clone status says replies won't arrive | Keep | Status bug |
| `ded8f87e` | More detailed statuses in chat | Keep | Chat UX |
| `fd6a16d4` | Form reply says "could not verify" | Keep | Form delivery bug |
| `b50876be` | Forms and reports carry exact links | Keep | Form content |
| `ddbe8d7e` | Relay forwards and shows clarification | Keep (live check) | Delivered; acceptance open |
| `2a825933` | Project-choice answer recognized | Keep | Routing bug |
| `c2609e70` | Owner time zone | Keep (live check) | Deployed |
| `dab5a22c` | Invented diagnosis from a screenshot | Keep | Answer quality |
| `67feb714` | Two remarks on relay answers | Keep | Answer quality |
| `6688ef43` | Quoted part of a reply | Keep (live check) | Deployed |
| `007b28dc` | Replied-to message lost | Keep | Context bug |
| `4803d2b9` | Opens chat documents | Keep | Relay documents; `media` for the new kinds reuses the owner-media path |
| `1a518947` | Truncated JSON secret | Keep | Secret guard |
| `6bd944f8` | Recovery after a format error | Keep | Delivery |
| `44df0fa0` | Long names under the arrow | Keep | P3 UI. Fix it in the same pass if D3 touches those lists first |
| `18b96484` | Shows who wrote the request | Keep | Chat UX |
| `a8bcee16` | Group image failure | Keep | Delivery |
| `d28eff38` | Rare generic error | Keep | Reliability |
| `46fd654b` | Images into tools | Keep (live check) | Media |
| `4dda598d` | Photo from a member | Keep | Media |
| `3946c0d8` | Avatar as a generation seed | Keep | Media |
| `60d2db0f` | Context file read partly | Keep | Prompt |
| `228607f5` | Stickers | Keep (live check) | Media |
| `a4b42d9d` | Large requests and history budget | Keep (live check) | Prompt budget |
| `ca46e888` | Large videos, three defects | Keep | Media |
| `95a16c8e` | Video not received | Keep | Media |
| `4508d809` | Owner-guest flag test red | Keep | Test hygiene |
| `0e1d0e57` | Lifecycle tests red | Keep | Test hygiene |
| `ede953dc` | Two more test files red | Keep | Test hygiene; matched the query only |

## 7. Slices in delivery order

Risk scale: high means privacy or sending under the owner's name, medium means a new contract, low means local. Delegatus relay slices run on Claude (R8). No slice waits for an operator answer.

**Delegatus, no Celestia dependency, can start now**

- **D5 Owner relay over links** (high, R8). Admit a live tier-`owner` run in `resolveRemoteSeatMachine` (`bindings.ts:9227-9232`) for its target's project. Acceptance:
  - a tier-`owner` run reaches the linked seat;
  - requester tier, guest, a stage or a worker each get `orchestrator_relay_refused`;
  - an unshared project gets `project_not_linked`;
  - one operation id per send, and recovery never sends twice;
  - the remote seat's reply reaches the local seat.
- **D6a Owner runs remember in Delegatus** (low). A test proves an owner relay run is an operator root: it receives project and machine rules and its `leave_lesson` at those levels is admitted. A requester-tier run is refused.
- **D0 Owner-tools switch through the agent** (low, R5). Add `owner_tools {on|off}` to `relay_owner_history`, using the owner-approval path of `relay_trusted_requesters`; show the state in the pairing row. Acceptance:
  - a proposal from an agent changes nothing until the owner approves;
  - after approval `switches.json` holds the value and the next `relay_owner_history` call obeys it;
  - a requester-tier run and a guest cannot propose;
  - each change has an audit row;
  - rendered evidence per §5.
- **D4 The owner's tools in every chat** (high; R1, Q3, A, R14; after `e97497a2`). A live tier-`owner` run gets `relay_owner_history` and the `telegram` connector, whether the request came from his private chat or a group. `relay_owner_reply` and `relay_owner_memory` join as D2 and D8 land. The check at `routeGuard.ts:103-111` admits tier `owner` and keeps refusing every other live relay run. The run's prompt lists the tools, with no command syntax. Acceptance:
  - an owner request in a group that asks about another group reads that group's history, and the answer is posted in the group where he asked;
  - one owner request that asks for a task and a read does both in the same run;
  - his private chat behaves the same;
  - a requester-tier request, a guest request, a non-owner member of the group and a Business auto-reply from the owner's account get none of these tools.
- **D1a The chat directory** (medium, R14). Add `chats` to `relay_owner_history` over the sources that exist now: the groups of every enabled target, with each group's post channel from the clone directory (`cloneDirectory().discoverChats()`, `src/lib/telegram/bot/clone.ts:23`). `messages` and `media` accept the handles, and `groups` stays. Acceptance:
  - every group that `groups` lists appears once, with its title and channels;
  - a disabled target or a paused pairing contributes nothing;
  - a handle from `chats` reads through `messages` unchanged;
  - nothing of the content enters board, task or lesson text.

**Celestia, requests for Celestia lanes**

- **C0 Release #4480 and #4495** (medium). They are merged but not released. Acceptance: Celestia's release receipt names the serving SHA.
- **C1 Scope source** (high, R10, R11, Q2). Replace `UnavailableBusinessRelayScope` with "every private chat the owner's connection covers", which is the chats whose Business updates arrive through that connection. There is no selection list on Celestia's side. Keep #4480's per-chat pause as built. Add the fence environment and advertise feature `relay_owner_business` only when on. Acceptance:
  - a covered private chat is served with no extra step;
  - a group, a chat outside the connection, a paused chat or a revoked connection is refused;
  - revoking the connection or the pairing refuses the very next call.
- **C2 `GET /owner/business/chats`** (medium). Lists covered private chats with `can_reply`, `last_inbound_at`, `window_ends_at` (last inbound plus 24 hours) and `paused`, filtered by `q` (title, name or username). Acceptance: only connection-owned chats are listed, bounded and paged, and `q` narrows the same pages.
- **C3 `since`/`order` on Business messages** (low), as in #4495. Acceptance: tail reads and forward reads agree on the same fixtures.
- **C4 Guardrails and plain refusals** (medium; answer B). A per-chat daily cap on confirmed sends, refused as `daily_cap`. Business refusals name their cause in place of the single `not_permitted` (`window_closed`, `cannot_reply`, `not_covered`, `paused`), without saying anything about chats outside the connection beyond `not_covered`. EventLogger events for propose, confirm, send, fail, unknown, expire and revoke. Acceptance:
  - each cause has one fixture;
  - one event per transition, and none carries message text.
- **C5 The clone's private chats** (medium; R14). Read-only routes over `private_chat_messages` for the clones the pairing's owner owns: `GET /targets/{t}/owner/private?q&cursor` lists them, and `…/private/{chat_id}/messages` and `…/messages/{id}/media` read them, with the same bounds, cursors and media verification as #4495. Advertise feature `relay_owner_clone_private`. Acceptance:
  - another owner's clone, or a clone of a revoked pairing, is refused;
  - pages and cursors match #4495's fixtures;
  - no route returns a token or a file URL with one.
- **C6 A new file in a Business reply** (medium; answer C). `POST …/replies` also accepts `multipart/form-data`: the JSON proposal plus one file of any type. Celestia sends that file into the owner's private chat as the preview (protected content), keeps the preview's file id and drops the uploaded bytes. After the tap it sends that file id with `business_connection_id` by the method that matches `as` or the MIME type. Today the preview and delivery already send a stored document by file id (`owner_relay.py:652-656`, `:799-817`). The digest covers the file's SHA-256, the caption, the method and the chat. The upload bound is the serving Bot API's limit. Celestia's bots call a configurable Bot API server (`infrastructure/tgbot/api_server.py:4-15`), and its compose files mount a `telegram-bot-api` data directory (`docker-compose.yml:336`, repository root), which points to a self-hosted server with a 2,000 MB upload ceiling. The Celestia lane confirms the serving limit. Larger files are refused as `file_too_large`. Acceptance:
  - the preview shows the file, its name and size;
  - a changed file needs a new tap;
  - a photo, a video, a voice note and a PDF each arrive as their kind;
  - an upload interrupted midway leaves no proposal.
- **C7 Chat memory over the relay** (medium; answer D). `POST`, `GET` and `DELETE /targets/{t}/owner/chats/{chat_id}/memory[/{document_id}]` over the same save, find and delete that Celestia's assistant uses (`ai_agent/agent/tools/memory.py:76`, `:143`, `:201-262`). The admin check (`:262`) applies to the paired owner, and the topic is optional. A write key makes `POST` idempotent. The journal (`:309`) records the owner as author and the relay as origin. Feature `relay_owner_memory`. Acceptance:
  - a chat where the owner is not an admin, or where the serving bot or clone is absent, is refused;
  - a full pinned budget answers `budget_full` with the numbers;
  - the same write key saves once;
  - each write and deletion has one journal row.

**Delegatus after Celestia**

- **D1b Business chats in the directory and reads** (high, after C1–C3), per §2.2, including the voice registry entry. Acceptance:
  - each reason in the closed set maps one Celestia status;
  - callers outside the narrow list of §2.1 are refused, and their `chats` shows groups only;
  - the voice assistant reads through the same handler;
  - a document lands with its SHA-256;
  - each read leaves one ledger row and no text.
- **D1c The clone's private chats** (medium, after C5), the same as D1b for kind `clone_private`.
- **D2 `relay_owner_reply` and the ledger** (high, after C1 and C4), per §2.3. Acceptance:
  - the same key replays the same `replyId`;
  - `unknown` blocks a re-proposal;
  - a closed window reaches Celestia and comes back as `window_closed` with the draft;
  - caps refuse before any Celestia call;
  - refused callers make no call;
  - Legatus and a live owner-tier run in any chat are admitted;
  - the ledger holds no text.
- **D2b New files** (high, after C6). `propose {file, as?}` uploads in the Viewer under the request's key and answers `uploading` at once. Acceptance:
  - a retry joins the running upload;
  - the SHA-256 sent equals the SHA-256 Celestia reports;
  - a file Celestia refuses comes back as `file_too_large` or `file_type_refused`, with the draft caption.
- **D8 `relay_owner_memory`** (medium, after C7), per §2.4. Acceptance:
  - an owner request in a group with no target named writes into that group and topic;
  - a narrow-list session must name the chat;
  - other callers are refused before any call;
  - the cap holds;
  - each write and deletion leaves one ledger row.
- **D3 Pairing row Business line and ledger list** (low, after D2). Acceptance: states and counts match the ledger, with rendered evidence per §5.
- **D7 Allowed recipients** (task `04941d1a`, medium): its own acceptance, unchanged.
- **D6b Shared-project rules over links** (medium, Q4). Acceptance:
  - with the grant off, nothing crosses;
  - granting needs the owner's approval, whoever proposed it;
  - with it on, a rule written on one install is recalled on the other at the next start;
  - machine rules never cross;
  - an idle link stays within the linked-installs budget.

## Validation against the requirement

| Operator ask (R12, R14) | Covered by | Gap |
|---|---|---|
| Widest possible actions, token in Celestia | §1; every slice works without the token; §2.0 gives an owner run every tool in every chat | None |
| Read Telegram where needed, and find chats itself | D1a–D1c (directory and reads: groups, all Business chats, the clone's private chats), connector (exists), D4 (from any chat) | Message search inside Celestia's history is paging only (Deferred) |
| Send anything to anyone | D2 and D2b (Business under his name after his tap, any file), clone posts (any file, exist), D7 (allowed list) | A person who has not written to him in 24 hours and never started the clone cannot be reached. Answer B accepts this: the send is attempted and he gets the reason and the text. |
| Control Delegatus and linked installs from Telegram | Owner tier (exists, R1), D4, D5 (R8) | Installs that are not linked cannot be reached |
| Remember everywhere | D8 and C7 (Celestia chat memory, the default), D6a (Delegatus rules), D6b (across links) | None |

## Changes from the previous revision

First revision of 2026-12-10, after Q1–Q5:
- Added sections A–D: the operator's earlier model with dates and source kinds, the check of each requirement against both revisions, the audit of Q1–Q5, and the open conflicts as questions.
- Q2 applied: scope is every chat the Business connection covers (C1). The in-bot Business opt-in is cut.
- Q3 applied: owner-tier runs read from everywhere.
- Q1 applied: no MTProto write tier.
- Agent-first (R5): D0 and D6b switches are proposed by an agent and approved by the owner in one action. Pages show state only.
- Legatus admitted (R9). The voice assistant gets the new reads (R2).
- `e97497a2` gates D4. Relay slices run on Claude (R8).

Second revision of 2026-12-10, after A–E:
- §2 rebuilt around R14. A request is general intent with no keyword routing (§2.0). The tools are a chat directory and reads, a Business reply under his name, clone posts, and Celestia memory, each over a named Celestia endpoint (§2.5).
- A: results go to the chat of the request, group included. D4a and D4b merged into D4.
- B: every send is attempted. Celestia names refusal causes (C4), and the draft comes back to him.
- C: new files of any type in Business replies (C6, D2b).
- D: Celestia chat memory is the default target of "remember" (C7, D8). The Celestia memory-write contract moved out of Deferred.
- E: the narrow caller list for Business and clone private reads, sends and memory.
- The clone's private chats join the directory (C5, D1c) and left Deferred.
- The ledger now also records private-chat reads and memory writes.
- Section D now records the answers. No question is open.

## Deferred — not currently justified

- MTProto write tier: direct sending from the owner's account. The operator declined it on 2026-12-10 (Q1) and accepted the limit for new people (B). If it comes back, its preconditions stand: the session moves out of the agents' OS user, each send needs a decision bound to a digest, 10 minutes and single use, with a daily cap of 20; revocation is logout (`mcpAllowlist.ts:36-42`) or ending the session in Telegram; Telegram may restrict accounts that write to non-contacts; such messages cannot be told apart from the owner's own.
- A Business opt-in inside the clone bot, per pairing. The 05.12 choice turned on every covered chat at once, and the pairing already carries the owner's confirmation.
- Server-side message search over Business, group or clone private history.
- Automatic fallback from a refused Business reply to a clone post. It would change the sender's name without his asking (§2.3).
- Files above the serving Bot API's upload limit.
- Syncing Delegatus memory into Celestia or back (Q5). Writes are explicit and per request (D8).
- Sending, memory writes or Business document uploads from the voice assistant; it gets the reads (R2).
- The team-member identity store of R6 (its own task under `per-project-relay-clone.md`).
- Slash commands and keyword routing.
- A separate audit page.
- Operator authority claimed by a remote pairing, beyond D5's seat message.
- Exchanging machine rules across installs.
- The Telegram board widget (own task).

## Evidence read

- Delegatus: `git log -1` gives `b8d2baf0` at 2026-12-10 10:15 UTC; the worktree base `12001b5a` adds only this file. Files were read with `sed` and `grep` at the cited lines, again at about 15:00 UTC for `bindings.ts:9227-9232`, `routeGuard.ts:1-40` and `:103-111`, `ownerRun.ts:1852-1866`, `voiceCompanion/tools.ts:112` and `managerAuthoritySources.ts:1-36`, and at about 15:20 UTC for `ownerHistory.ts:1-140`, `switches.ts`, `cloneSend.ts:1-60`, `cloneMethods.ts:26-44`, `telegram/bot/clone.ts:1-60`, the `relay_owner_history` and `relay_clones` schemas in `src/lib/mcp/server.ts:5672-5673` and `:5694-5699`, `relayOwnerHistory.test.ts:125-136` and `protocol.ts:263`.
- Celestia: `git show 2f6b1da3:<path>` for the Business provider and controller (`relay_owner_business.py:36-93`), `owner_relay.py` (`:63`, `:97-110`, `:334-340`, `:603-672`, `:795-820`), the owner group history controller (`relay_owner_history.py:90-135`), `celestia_clones.py`, `chat_messages.py:59-70`, `ai_agent/agent/tools/memory.py` (`:21-22`, `:76-345`), `infrastructure/tgbot/api_server.py` and the compose files.
- Committed designs for R1, R2 and the constraints: `relay-owner-tier.md`, `relay-owner-group-history-install.md`, `relay-trusted-requesters.md`, `linked-installs.md`, `linked-seats-and-activity.md`, `install-memory-transfer.md`, `per-project-relay-clone.md`, `relay-send-as-clone.md`, `telegram-bot-account.md`.
- Board, 2026-12-10 about 14:40–15:00 UTC: `get_task` for `fcd0d928`, `13d5c4d0` (Celestia), `9d176ac1` and `e97497a2`; `read_prototype_review` on `fcd0d928` for the 14:15 answers and comment, and again at about 15:15 UTC for the 14:53 answers A–E and comment. The 05.12 and 07.12 Celestia forms could not be read with `read_prototype_review` (refused outside the project and outside the Legatus seat). Their questions and chosen options were read from the Celestia seat's transcript (the form's publication call and the delivered decision) and from board maintenance's note on `13d5c4d0`.
- Transcripts, 2026-12-10 about 14:20–14:50 UTC: `search_transcripts` in Ukrainian, Russian and English, scoped to Delegatus and Celestia and unscoped (Business mode, reading and sending on the owner's behalf, the relay and the clone, control from Telegram, memory), then the hits opened in the Legatus seat's chat (04.12 21:04), the Celestia seat's transcripts (04.12 form, 07.12 decision), the Delegatus seat's chat (30.11 relay of the allowed-recipients answer) and the lane briefs carrying the 22.10 and 02.11 words. The operator's own messages were told apart from agent relays by their author field and wording.
- `search_memory` (Business, relay memory, sending on the owner's behalf; scoped and unscoped) found nothing relevant, as in the previous revision.
- Live state on this install was not read again. The previous revision read, read-only at about 12:43 UTC, the file names and times under `<state>/telegram/` and the booleans in `<state>/external-relay/switches.json`.
