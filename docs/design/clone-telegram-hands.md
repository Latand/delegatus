# The clone as the owner's Telegram hands and a remote control for Delegatus

Status: design only, for the operator's decision before any build. Written against Delegatus `main` at `b8d2baf0` (2026-12-10) and Celestia `main` at `2f6b1da3`. Delegatus file and line references are to `b8d2baf0`. Celestia references are to `2f6b1da3`, read with `git show` from a local Celestia checkout; Celestia paths are relative to its `apps/backend/`. Every Celestia change below is a **request for Celestia lanes**, carried by its seat. This stage wrote this one file.

## Originating requirement

The operator, 2026-12-10 about 12:30 UTC, relayed verbatim by the Legatus seat onto board epic `fcd0d928`. The words are private and are paraphrased here:

1. The clone bot should be able to do as much as possible. It is a managed clone of Celestia, so its token stays with Celestia.
2. Celestia can already read and send private messages through Telegram Business mode. Combine that conveniently, so that through Delegatus the operator can read Telegram wherever needed and send any message to anyone.
3. The same from Telegram (the relay): control Delegatus and all of the operator's linked installations.
4. Memory must work properly, so that something learned in one place is remembered everywhere.

Legatus scoped the stage as six topics: token and Business custody, tools, control from the relay, one memory, UI, and triage of the open relay tasks. The design goes to the operator before implementation.

## Operator questions (at most five)

Each question changes what gets built. Earlier answers are not asked again (see "Settled earlier").

**Q1. "Send to anyone": how far?** In Business mode Celestia can only reply in a private chat whose last inbound message is under 24 hours old (`application/usecase/business_mode/owner_relay.py:63`, `:98`). It cannot start a chat.
- (a) Business replies, each confirmed by the owner's tap in Telegram, plus the clone's posts as itself to the allowed-recipients list chosen on 30.11. No new trust tier.
- (b) As (a), plus a write tier on the personal-account connector that Delegatus already runs read-only (§2.2). Agents could then start chats as the owner, each send confirmed through a Delegatus form. Before it is enabled, the session must move out of the agents' OS user.
- (c) Only the MTProto write tier.

**Recommendation: (a) now. Consider (b) only if real cases show (a) is not enough.**

**Q2. Which Business chats may Delegatus read and answer?** Celestia has not built a chat-scope source. `UnavailableBusinessRelayScope` returns `None`, so every route answers 503 (`infrastructure/di/providers/business_owner_relay.py:15-27`), and activation waits for this answer. On 7.12 a read-only Celestia check confirmed that the Business connection is enabled with reply and read rights. It could not tell whether Telegram's recipient settings cover all chats or only selected ones.
- (a) The owner selects chats in the clone bot, inside Telegram's Business recipients. Each chat is opted in on its own and can be paused at any time.
- (b) Every chat that Telegram's Business settings cover.
- (c) A list kept in Delegatus.

**Recommendation: (a).**

**Q3. Reading Telegram from the relay chat itself.** Today an agent that is answering in Telegram may not read group history (`src/lib/externalRelay/routeGuard.ts:108-110`), because the answer can land in a group.
- (a) Allow reads only when the owner writes to the clone in their private chat. Groups stay refused.
- (b) Never. Read only from Delegatus.
- (c) Allow reads everywhere the owner writes, including groups.

**Recommendation: (a).**

**Q4. Memory across linked installs.**
- (a) For projects that two linked installs share, exchange the project's learned rules over the link, behind a per-link switch that is off by default. Machine rules stay on their machine.
- (b) No exchange. Each install remembers for itself, and the relay routes each request to the install that owns the project.
- (c) Exchange all rules, machine rules included.

**Recommendation: (a).**

**Q5. Should Delegatus memory reach Celestia's own assistant?**
- (a) No. Delegatus is the one store, and what Celestia knows arrives as read-only `short_term_memory`. Celestia's assistant, which answers other people, never sees Delegatus memory.
- (b) A new Celestia contract that writes facts the owner approves one at a time.
- (c) Two-way sync.

**Recommendation: (a).**

## Settled earlier (not re-asked)

- **Owner tier, 2026-10-10.** When the clone's owner writes, the request runs as a full Delegatus agent with the `viewer` MCP. Everyone else gets the restricted answer (`docs/design/relay-owner-tier.md`).
- **Clone posts, 2026-11-30.** The owner's form answer in task `04941d1a`: the clone posts as itself only to an allowed-recipients list that the owner manages by telling the orchestrator. Tasks are accepted only from trusted requesters.
- **Linked installs from the relay, 2026-12-01.** The owner clarified on task `9d176ac1` that an owner request through the relay must reach a linked install with the owner's authority. Main still refuses this (§3).
- **Board widget, 2026-12-01.** Build it and keep it off until Telegram allows it (task `0c3ab6c4`). It is not part of this epic.

## Was this solved before?

Searches on 2026-12-10: `search_memory` (Business, relay memory, send-on-behalf; project-scoped and unscoped) found nothing relevant. `search_transcripts` found the 7.12 Celestia check of the Business connection (rights granted, chat scope unknown) and the two decisions above. Related designs, all built: owner tier, owner group history (`relay-owner-group-history-install.md`, #4495 on the Celestia side), trusted requesters (`relay-trusted-requesters.md`), the bot account (`telegram-bot-account.md`), seat messages over links (`linked-seats-and-activity.md`) and one-time memory transfer (`install-memory-transfer.md`). No earlier design covers Business tools for agents, or memory across installs.

## 0. What already exists

There are four Telegram paths today. Three are in Delegatus, and the fourth is the Celestia Business contract.

| Path | Holds the credential | Reads | Sends | Who may use it |
|---|---|---|---|---|
| Personal-account connector (MTProto) | Delegatus: `<state>/telegram/session.json`, 0600 (`src/lib/telegram/sessionStore.ts:11-28`); a session exists on this install | Everything the owner's account sees: the audited read-only list, including `search_messages`, `search_global` and `get_history` (`src/lib/telegram/connector.ts:66-89`) | Nothing: the connector refuses any non-read-only surface (`connector.ts:20-40`) | Operator-root sessions: `telegram` is granted to that class by default (`src/lib/agent/mcpAllowlist.ts:43-48`). Owner relay runs get `viewer` only (`src/lib/externalRelay/ownerRun.ts:1860`). |
| Delegatus's own bot (Bot API) | Delegatus | Messages the bot received in allowlisted chats | `telegram_bot_send` into allowlisted chats, as the bot | Agents through the `viewer` MCP |
| Celestia clone through the pairing | Celestia holds the clone token; Delegatus holds the pairing credential (`src/lib/externalRelay/store.ts:80`) | Owner group history and media, behind the owner-tools switch (`ownerHistory.ts:183`, `switches.ts:5-16`); the switch is on in this install, set by hand, because no route or UI writes it | Clone posts as itself, only to the owner or listed recipients (`cloneSend.ts:13-24`) | `relay_owner_history` for agents not answering in Telegram (`src/lib/mcp/bindings.ts:6445-6461`) |
| Celestia Business (#4480; merged, not released, off) | Celestia; the connection belongs to the owner and is checked live | `GET …/owner/business/chats/{id}/messages` (≤50 per page), and `…/messages/{id}/document` (`api/controllers/relay_owner_business.py:39-40`, `:94-111`, `:137-141`) | `POST …/replies` sends a preview with a Confirm button to the owner's DM. Only the owner's tap with a matching digest sends, within 10 min. Celestia rechecks `can_reply` and the 24-hour window. A UUID plus digest makes it idempotent, and an unknown outcome blocks a resend (`owner_relay.py:61-63`, `:85-98`, `:674-717`, `:828-850`; controller `:208-237`) | Nobody yet |

## 1. Custody

- **The clone token stays in Celestia.** It is stored encrypted (`celestia_clones.encrypted_token`, `infrastructure/database/models/celestia_clones.py:36`) with an HMAC hash. No relay or API response returns it. Delegatus never asks for it, never stores it, and no slice below needs it. Celestia never accepts a forwarded credential.
- **The Business connection is between the owner's Telegram account and the serving Celestia bot.** Its rights live in Celestia and are rechecked live on every call (`getBusinessConnection`). The owner revokes it in Telegram's Business settings.
- **Pairing.** Delegatus keeps the pairing credential in `external-relay/` state (`store.ts:74-95`). Celestia keeps only its SHA-256 and can revoke it.
- **Business needs a separate opt-in per pairing (Celestia request C1).** The owner confirms it in the bot. Without it, every Business route refuses, whatever Delegatus sends.
- **Delegatus stores no message text from Business chats outside the agent transcripts that read it.** It does keep:
  - the existing owner-tools switch;
  - a bounded reply ledger: `external-relay/business-replies.json`, at most 500 rows or 30 days, each row holding `replyId`, relay, chat id, conversation, SHA-256 of the text, state and times;
  - documents an agent fetches on purpose, saved like owner media into the evidence directory with path, size and SHA-256.
- **The real boundary is the OS identity.** Both requester tiers already reach the whole machine in phase 1 (`relay-trusted-requesters.md` §4), and a full-access agent running as the operator's OS user can read the pairing credential and the connector session file. So the Delegatus caller checks below are workflow controls against such agents, and they promise no confidentiality. Business sends stay safe even so: a send happens only after the owner's tap in Telegram, which Celestia enforces.

## 2. Agent tools and their contracts

### 2.1 Read and search

**D1: Business reads go into the existing `relay_owner_history` tool.** Three actions are added. They share the tool's switch, caller guard, privacy text (`ownerHistory.ts:15`), deadline and page cursors, so no second tool repeats the same checks.
- `business_chats`: the selected chats with `canReply`, `lastInboundAt`, `windowEndsAt` and `paused` (Celestia request C2).
- `business_messages`: `chat`, `limit` ≤50, `before` or `since`, and `order` (since and order are request C3, mirroring #4495).
- `business_document`: `chat`, `messageId` and `directory`. It returns the path, MIME type, size and SHA-256 after verification, like `action media`.

The refusal reasons stay the same closed set (`ownerHistory.ts:16`), plus `business_not_enabled` when the descriptor lacks the feature (C1).

**Search.**
- Business and clone groups have no server-side search. An agent pages by date and filters, within the 31-day bound for groups.
- Full-text search across the owner's Telegram is the personal connector's `search_messages` and `search_global`, which already exist for operator-root sessions.
- No search API is requested from Celestia (Deferred).

**D4: reading from the relay chat (if Q3 = a).** An owner-tier run may use `relay_owner_history` (groups and Business) and the `telegram` connector only when both hold:
- the request's `owner_delivery.chat_id` equals the paired owner (`profile.ts:31-37`);
- the chat is private.

Group requests keep today's refusal (`routeGuard.ts:108-110`). Requester-tier runs and guest delivery never get these tools.

### 2.2 Send

There are three channels, and each says whose name the message goes out under.

1. **Business reply as the owner (D2, new tool `relay_owner_reply`).**
   - `propose {chat, text}`, or `{chat, caption, documentMessageId}`, returns `awaiting_owner` with `expiresAt` (10 min).
   - `status {replyId}` returns `awaiting_owner | sent {messageId} | declined | expired | refused {code} | unknown`.
   - `replyId` is a UUIDv5 of the calling conversation and its `clientRequestId`. A retry under the same key reaches Celestia's idempotent UUID-plus-digest record and never makes a second preview.
   - After `unknown`, only `status` is allowed. A new proposal of the same text to the same chat is refused until `status` settles.
   - Refusal codes: `window_closed`, `not_selected`, `paused`, `cannot_reply`, `daily_cap`, `switch_off`, `caller_refused`, `business_not_enabled`.
   - Callers: the operator's root conversations, the designated seat (the `relay_clones` admission, `routeGuard.ts:17-27`), and a live owner-tier run under D4's rule. Pipeline stages, workers, requester-tier runs and guests are refused.
2. **Clone post as itself**, to the owner or to listed recipients. This already exists (`cloneSend.ts`). The allowed-recipients list is task `04941d1a`, decided on 30.11, and is folded here as **D7** unchanged. A bot cannot open a chat with a user who never wrote to it, so this does not reach strangers either.
3. **"Send to anyone" as the owner.** This needs an MTProto user session. Delegatus already holds one, read-only. A write tier would add one send tool to that connector's audited set for operator-root sessions. Its risks:
   - The session file is readable by every full-access agent of the same OS user, so a confirmation in Delegatus cannot stop an injected agent from sending. This exposure already exists for anyone who reads the file today.
   - Telegram limits and can restrict user accounts that write to non-contacts.
   - Such messages are indistinguishable from the owner's own.
   - Consent would need a per-send Delegatus decision form bound to a digest, 10 minutes and single use, plus a daily cap of 20.
   - Revocation is logout, which deletes the session and unregisters the connector (`mcpAllowlist.ts:36-42`), or terminating the session in Telegram.
   - Precondition: the session moves under a separate OS user or service that agents cannot read.

   Q1 decides this channel. The recommendation is to defer it (see "Deferred").

### 2.3 Consent, confirmation, audit, caps, prompt injection

**Consent has four layers. Each can be revoked on its own and is rechecked on every call.**
- Telegram's Business connection and its recipients.
- The pairing's Business opt-in in the clone bot (C1).
- Delegatus's owner-tools switch (made visible by D0).
- The owner tier, granted as the paired-owner entry in Trusted requesters.

**Confirmation.**
- Every send under the owner's name is confirmed per send, by the owner, in Telegram. Celestia's preview shows the exact recipient and text, and only the owner's tap with a matching digest counts (`owner_relay.py:550-563`, `:716-717`).
- Text an agent drafts after reading other people's messages is untrusted. It is never sent by any path that lacks that tap.
- Clone posts as itself keep the 30.11 rule: the allowed list, no per-send tap.

**Audit.**
- Celestia's EventLogger records `proposed`, `confirmed`, `sent`, `failed`, `unknown`, `expired` and `revoked` (request C4). There is no EventLogger in `owner_relay.py` today. Celestia's log is the authoritative audit.
- Delegatus's ledger links every proposal to the conversation that made it.

**Caps.** Delegatus refuses before any call beyond 5 open proposals per pairing or 30 proposals per pairing per day. Celestia adds a per-chat daily cap on confirmed sends, default 20 (C4), on top of the existing 60-per-minute limit shared per pairing.

**Prompt injection.**
- Everything read through these tools is data. The privacy text and the owner prompt rule already say so (`ownerHistory.ts:15`, `ownerRun.ts:295`).
- No tool sends because of inbound content. The caps bound any flood of confirmations.
- Reads never reach a group destination (D4).
- Telegram content never goes into lessons, task text or reports (`OWNER_HISTORY_PRIVACY`).

## 3. Controlling Delegatus and linked installs from Telegram

**Commands.** There are no slash commands. The owner writes in plain language, and the owner-tier agent acts with the full `viewer` tool set. It can read and change the board, start pipelines, message seats with operator authority (`send_message_to_orchestrator`), and answer forms (`relay-owner-tier.md` §2.4). Defaulting to Legatus as the addressee is task `c5074728`, in flight.

**Identity and authority are checked in a chain that already exists:**
1. Celestia's `requester.is_owner` (owner id equality, `relay-owner-tier.md`).
2. The owner delivery must equal the paired owner (`profile.ts:31-37`).
3. The paired-owner entry must compute to tier `owner` (`profile.ts:48-76`, `relay-trusted-requesters.md` §4.1).
4. The target is enabled and the pairing is not paused.
5. These are rechecked at every boundary (`ownerAuthority.ts:297`), and the run is revoked on any change (`ownerRun.ts:1428`).

**Linked installs, D5 (decided 01.12).** Today `send_message_to_orchestrator` with `machine` admits only the project's designated seat (`bindings.ts:9227-9232`). A live owner-tier run must hand the request to its local seat first. D5 admits a live owner-tier run, tier `owner` only, at that check, for the target's project and its link:
- The seat message quotes the owner's request and is marked as an owner relay.
- The remote seat answers to this install's seat, which reports to the owner over the existing Telegram report path.
- Projects the link does not share stay refused (`project_not_linked`), and so do revoked or old peers.
- An install that is not linked cannot be reached. The answer tells the owner to link it.

**Refused from Telegram:**
- Every tool in this design, for requester-tier, guest and non-owner requests.
- Reads in group chats (Q3).
- Anything that today needs the owner signed in to the browser: approving trusted requesters or links, access keys.
- Business opt-in, which exists only in the clone bot.

## 4. One memory

**What exists.**
- Learned rules at role, project and machine scope, written by `leave_lesson` and recalled at start and through `search_memory`. `search_memory` also searches engine memories and global instructions.
- An owner relay run is an operator-origin root launch (`spawnCommand.ts:964-969`). So it qualifies as the operator's root conversation (`bindings.ts:1231-1236`, `operatorMemory.ts:24-26`). With the engines' memory off (`operatorMemory.ts:29`), it reads project and machine rules and may leave lessons at those levels. This is inferred from code, and D6a proves it with a test.
- Celestia's `short_term_memory`, up to 16,000 characters (`protocol.ts:209`), reaches relay agents as data only (`ownerRun.ts:312`, `prompt.ts:57-58`). Only Celestia writes it.
- Linked installs exchange no memory: link codes carry only `board:sync` (`src/lib/links/protocol.ts:60`), and memory transfer is a one-time import.

**Design.**
- When the owner says "remember" in Telegram, the owner-tier run calls `leave_lesson` at project or machine scope. Every later seat, role and root conversation of that project recalls it at start, and `search_memory` finds it on that install.
- With Q4 = a, **D6b** adds a link scope `memory:project`, granted per link and off by default:
  - For projects both installs share, each side pulls the other's active project-scope rules, rewrites and retirements by cursor, like board sync, within linked-installs' idle-cost budget.
  - Rules keep their origin install and id. A rewrite is a new version, and the newest version wins per id.
  - Machine and role rules bound to a machine never cross.
- With Q5 = a, nothing is written into Celestia.

**Privacy per audience:**

| Audience | Gets |
|---|---|
| Owner-tier run, operator roots, seats | Project and machine rules of the install, `search_memory` |
| Trusted requesters (tier `requester`) | Same machine reach in phase 1 (`relay-trusted-requesters.md` §4.1), so no confidentiality is promised. These tools refuse them. Isolation is task `0f9a5e10` (OS identity). |
| Everyone else in relay chats | Restricted answer: no MCP, no memory (`relay-owner-tier.md` §1) |
| Celestia's assistant answering others | Never Delegatus memory (Q5) |
| Another linked install | Only shared-project rules, only with the per-link grant (Q4) |

## 5. UI

The design reuses existing surfaces. It adds one row per pairing and adds no new page.
- **Confirming sends:** in Telegram, in the owner's private chat with the serving bot, through Celestia's existing preview and Confirm button. Delegatus shows no Confirm button, because only the owner's tap in Telegram counts.
- **Seeing sends:** the agent's own conversation shows each `relay_owner_reply` result. The pairing row in Settings, under External relay (`ExternalRelaySection.tsx`), gains:
  - D0: the existing «Owner tools» switch, made visible. Today it is file-only.
  - D3: a Business line showing the opt-in state read from Celestia, and sends today against the cap.
  - D3: the last 20 proposals, each with chat title, state and time, linking to its conversation.
- **Consents:**
  - Owner tier: the paired-owner entry in Trusted requesters (existing).
  - Personal connector: Settings, under Telegram (`TelegramConnect.tsx`, existing).
  - Business opt-in: the clone bot. Delegatus mirrors it read-only.
- **Audit:** the Celestia event log plus the proposals list. No audit page.
- **Linked installs:** `LinkedSettingsDialog.tsx` as is. With Q4 = a, each link row gets one «Share learned rules of shared projects» switch.
- **Rendered evidence:** one `describe` block in `kanbanBoard.browser.test.tsx`, beside the relay-card blocks at `:42201` and `:52945`. It covers 390 and 1440 px and one width between them, in en and uk, light and dark.

## 6. Triage of the open relay tasks on the Delegatus board

Read with `list_tasks` (project Delegatus, `openOnly`, query «Ретранслятор», then «клон», «Business», «relay»), 2026-12-10 12:35–12:45 UTC. Besides the epic there are 43 tasks. None is superseded: each asks for something this epic builds on or leaves alone.

| Task | Subject | Decision | Reason |
|---|---|---|---|
| `9d176ac1` | Links, service error, linked machine | **Fold part 3 into D5**; parts 1–2 stay in lane `abb3651b` | Part 3 is the 01.12 decision that D5 builds |
| `04941d1a` | Allowed-recipients list to Celestia | **Fold as D7**, contract unchanged | The clone-as-itself channel of §2.2 |
| `c5074728` | Owner request to Legatus | Keep (PR #4854 in flight) | §3 relies on it; no overlap |
| `9a199598` | Owner decision to the owning seat | Keep (in flight) | Routing of decisions; independent |
| `b2d1e88c` | Relay finds the target across linked installs | Keep (lane on another install) | Chooses the target; D5 is the transport |
| `1162e8e7` | Task from private messages | Keep (live acceptance) | Control already works this way |
| `0c7fb224` | Trusted requesters list to Celestia | Keep | Who may command; the tools here stay owner-only |
| `ce6dd4cd` | Trusted requester rights | Keep | Same; adds the "refused for requester tier" constraint |
| `0f9a5e10` | Isolated sandbox for relay | Keep | Where non-owner isolation belongs (OS identity) |
| `f5cb3f09` | Guest mode for other people | Keep | Guests never get these tools |
| `e97497a2` | Business auto-reply as owner request | Keep | Trigger semantics (`author.origin`), not reads or sends |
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
| `4803d2b9` | Opens chat documents | Keep | Relay documents; D1 documents reuse the owner-media path |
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

Risk scale: high means privacy or sending under the owner's name, medium means a new contract, low means local.

**Delegatus, no Celestia dependency, can start now**

- **D5 Owner relay over links** (high). Admit a live tier-`owner` run in `resolveRemoteSeatMachine` (`bindings.ts:9227-9232`) for its target's project. Acceptance:
  - a tier-`owner` run reaches the linked seat;
  - requester tier, guest, a stage or a worker each get `orchestrator_relay_refused`;
  - an unshared project gets `project_not_linked`;
  - one operation id per send, and recovery never sends twice;
  - the remote seat's reply reaches the local seat.
- **D6a Owner runs remember** (low). A test proves an owner relay run is an operator root: it receives project and machine rules and its `leave_lesson` at those levels is admitted. A requester-tier run is refused.
- **D0 Owner-tools switch visible** (low). Expose `relay:owner_tools:enabled` in the pairing row through an operator-only route. Acceptance: the toggle writes `switches.json`, the next `relay_owner_history` call obeys it, and rendered evidence exists per §5.

**Celestia, requests for Celestia lanes**

- **C0 Release #4480 and #4495** (medium). They are merged but not released. Acceptance: Celestia's release receipt names the serving SHA.
- **C1 Scope source and opt-in** (high). Replace `UnavailableBusinessRelayScope` with the Q2 source. Add the fence environment and the per-pairing Business opt-in confirmed by the owner in the bot. Advertise feature `relay_owner_business` only when on. Acceptance:
  - without opt-in every Business route refuses;
  - an unselected, paused, group or stale-scope chat is refused;
  - revoking in the bot refuses the very next call.
- **C2 `GET /owner/business/chats`** (medium). Lists selected private chats with `can_reply`, `last_inbound_at`, `window_ends_at` (last inbound plus 24 hours) and `paused`. Acceptance: only connection-owned chats are listed, bounded and paged.
- **C3 `since`/`order` on Business messages** (low), as in #4495. Acceptance: tail reads and forward reads agree on the same fixtures.
- **C4 Guardrails** (medium). A per-chat daily cap on confirmed sends, refused as `daily_cap`. EventLogger events for propose, confirm, send, fail, unknown, expire and revoke. Acceptance: one event per transition, and none carries message text.

**Delegatus after Celestia**

- **D1 Business reads** (high, after C1–C3), per §2.1. Acceptance:
  - each reason in the closed set maps one Celestia status;
  - a live owner relay conversation is refused unless D4 admits it;
  - the document lands with its SHA-256;
  - nothing of the content enters board, task or lesson text.
- **D2 `relay_owner_reply` and the ledger** (high, after C1 and C4), per §2.2. Acceptance:
  - the same key replays the same `replyId`;
  - `unknown` blocks a re-proposal;
  - caps refuse before any Celestia call;
  - refused callers make no call;
  - the ledger holds no text.
- **D3 Pairing row Business line and proposals list** (low, after D2). Acceptance: states and counts match the ledger, with rendered evidence per §5.
- **D4 Reads from the owner's private relay chat** (high, Q3 = a). Acceptance: a private owner request gets `relay_owner_history` and `telegram`; the same request in a group, a requester-tier request and a guest request do not.
- **D7 Allowed recipients** (task `04941d1a`, medium): its own acceptance, unchanged.
- **D6b Shared-project rules over links** (medium, Q4 = a). Acceptance:
  - with the grant off, nothing crosses;
  - with it on, a rule written on one install is recalled on the other at the next start;
  - machine rules never cross;
  - an idle link stays within the linked-installs budget.

## Validation against the requirement

| Operator ask | Covered by | Gap |
|---|---|---|
| Widest possible actions, token in Celestia | §1; every slice works without the token | None |
| Read Telegram where needed | Connector (exists), D1, D4 | Clone private chats need C5 (Deferred) |
| Send anything to anyone | D2 (Business, owner-confirmed), D7 (clone posts to the allowed list) | Starting new chats as the owner is Q1 (b) |
| Control Delegatus and linked installs from Telegram | Owner tier (exists), D5 | Installs that are not linked cannot be reached |
| Remember everywhere | D6a, D6b, Q5 | Celestia's assistant stays separate if Q5 = a |

## Deferred — not currently justified

- MTProto write tier (Q1 b or c) until the session sits outside the agents' OS identity and real cases need it.
- Server-side search over Business or group history.
- C5: reading the clone's own private chats.
- A Celestia memory-write contract (Q5 b or c).
- Slash commands.
- A separate audit page.
- Operator authority claimed by a remote pairing, beyond D5's seat message.
- Exchanging machine rules across installs.
- The Telegram board widget (own task).

## Evidence read

- Delegatus: `git log -1` gives `b8d2baf0` at 2026-12-10 10:15 UTC. Files were read with `sed` and `grep` at the cited lines.
- Celestia: `git show 2f6b1da3:<path>` for the provider, the controller, `owner_relay.py` and `celestia_clones.py`.
- Board: `get_task fcd0d928` and the `list_tasks` queries in §6, 12:35–12:45 UTC.
- Live state on this install, read-only at about 12:43 UTC: file names and times under `<state>/telegram/`, which show a connector session and an active supervisor (contents not read), and the booleans in `<state>/external-relay/switches.json`.
