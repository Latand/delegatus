# Telegram and the chat relay

Delegatus connects to Telegram in two ways, and can answer questions from a
relay service's chats. This page covers the bot, your own account, what happens
when Telegram is down, and the external relay.

Both Telegram connections live behind the **Telegram** line in the sidebar's
system block.

## The bot

Open **Settings** → **Telegram** from the sidebar's ⋯ menu: the bot token from
@BotFather goes in **Keys**, which the page's **Bot token** row opens, and the
same page chooses which chats agents may post to.
Agents post to those chats and read what the bot receives through the MCP
server.

- **People.** Agents may write to anyone who has opened the bot; you allow
  nothing first. To stop them, open that person's chat on the page and turn
  **Agents may post** off. An agent can also name a person by numeric Telegram
  id. If the person never opened the bot or blocked it, only they can fix it:
  they open the bot and press Start.
- **Groups and channels.** Agents post there only after you turn **Agents may
  post** on.

- **Photos.** One photo or an album of up to ten (JPEG or PNG, each up to
  10 MB), with a caption for each image.
- **Report files.** Up to 20 MB (Markdown, text, log, JSON, CSV, HTML, PDF,
  an image, Excel `.xlsx`, Word `.docx` or PowerPoint `.pptx`).
- **Where files come from.** Only from the **Document folders** set on that
  page, `handoff/` in your home by default. Delegatus blocks text and Office
  files when it detects a password or key. To send one, the operator, their
  own session or a project's current seat must quote the operator's explicit
  order in `operatorOrder`, leaving out the secret. The order can come directly
  or through the owner relay. Delivery is limited to the paired owner's private
  chat with the bot. Delegatus records the order and still checks the path,
  filename and caption. Each order applies to one send.

  Office files are decompressed in memory and every
  entry is scanned, including the text Office shows: runs joined across
  formatting and XML indentation, with paragraphs, cells and comments kept
  apart. Text Office does not show in the line (hidden text, either side of a
  tracked change, field codes, phonetic guides, unselected compatibility
  alternatives, text boxes) cannot split a shown token. Word imports through
  `altChunk` or `aFChunk` are refused because their imported format is outside
  the XML inspection. Word style-based hiding is checked conservatively, and
  XML parts with more than 30,000 displayed-text pieces are refused before
  alternative readings can monopolize the Viewer event loop.
  Excel number-format literals and formula string literals are scanned as text.
  Embedded Office files,
  such as a chart's workbook, are opened and scanned the same way, up to two
  levels deep. Inspection allows up to 4096 entries and 20 MB of expanded
  content across all levels. An Office file that cannot be fully inspected
  (encrypted, damaged, malformed XML, unsupported, carrying an archive
  comment, offering more than six compatibility namespaces in one part, or
  holding an embedded OLE object) is refused.
- **Reports.** The orchestrator can send its reports to one of these chats.
  When the installation's owner replies to a report there, the reply goes to
  that project's orchestrator.

![An orchestrator chat with a task's three-question decision form that shows "Sent to Telegram" and a link to send it to Telegram again](../media/readme/orchestrator.svg)

## Your own account

Enter your `api_id` and `api_hash` from
my.telegram.org, then scan a QR code with the Telegram app. Delegatus
registers a read-only Telegram MCP server, named `telegram`, for Claude
Code and Codex, so your agents can read your chats and cannot write to
them. The session stays on this machine. The same panel can have an agent
write a daily report on the chats you pick.

## When Telegram is down

Telegram never stops an agent from starting. If the connection is only down,
the start reconnects it, waiting at most twenty seconds. If Telegram was
never set up or you signed out, agents start without the Telegram tool and
nothing asks you. If Telegram needs you, the agent starts without the tool,
and the orchestrator's seat shows one line with what to do; the tool returns
on the next start after you reconnect.

## External relay

A relay service can send this install questions from its own chats. The
install asks the service for work, so nothing reaches it from outside.

### Pair

Open **Chat relay**, under **Settings** in the sidebar's ⋯ menu (the board's ⋯
menu on a phone), or the **Relay service** step of the setup guide, to pair the
two. **Connect Celestia** pairs with that service in one click. The card shows
each relay's state and, for each target, the engine, model and effort it
answers with.

### How a question is answered

- **Who answers.** New targets use Codex Cloud with GPT-6.1 Sol. Each question
  starts a fresh Cloud thread with the same composed input and structured reply
  as the local one-shot agent. Claude and local Codex remain selectable.
  A confirmed Cloud failure tries the local Codex path once.
  An unconfirmed disconnect retains the request across restarts and blocks
  another Cloud or local execution on redelivery.
- **What comes with a question.** Who asked it and their rights in the chat, a
  short memory of the chat and an index of the service's own tools. When one of
  those tools fits better, the agent hands the question back to the service.
- **Service tools.** When the service offers its tools with a question, the
  agent can read with them and, for a requester who is allowed to, perform one
  action at a time.
- **History.** Answers are kept for 30 days.
- **Polling.** The install picks up new service features every five minutes,
  whatever the owner tools switch says, and acknowledges a question as soon as
  it takes it.

### Owner tools

- **Full agent for the owner**, off by default on each target, runs the relay
  owner's requests with full access. With Codex Cloud and a repository
  environment configured for the target project, work runs there. Otherwise
  it uses an ordinary local agent in the verified project repository. An
  unavailable or deleted repository returns a configuration failure. These
  turns share one target time cap across tool rounds and local fallback,
  even after the service's request window closes.
  A late answer arrives as a new text message replying
  to your original message in the same topic. Files are omitted with a note.
  Delivery requires the service's owner delivery context and clone send route;
  an unavailable route keeps the answer saved for retry. Missing delivery
  context keeps it saved as pending. An interrupted owner turn is retried once
  after startup.
- When the service offers them, the card can create a new clone.
- With a paired Celestia clone, Delegatus sends to private chats
  through Relay v1. Celestia currently accepts direct sends to the pairing
  owner's private chat. If Relay returns `403 chat_not_allowed` for another
  private chat, Delegatus records the refusal on that destination and can use
  the connected receiving bot. An uncertain result keeps its original key.
- A published prototype review goes to the paired owner's private chat.
  Carousels can span several messages with up to ten frames each. Reply to any
  part to record the decision. The last part links to the full review.
- Reading the owner's group history through `relay_owner_history` stays behind
  the owner tools switch, off by default.
  With `action: "media"`, `chat`, `messageId` and your evidence `directory`,
  it also saves one message's media locally. This requires the paired service's
  `relay_owner_media` feature; larger files may need repeated calls while
  `in_progress`. The per-call limit is 2 GiB. History shows media metadata and
  `editedAt` when the service reports them; `editsReported: false` means edits
  could not be confirmed from that page.

### When the install is busy

When the target, the chat or the install is busy, a question waits instead of
failing: it is acknowledged, the service sees the `queued` step if it shows
steps, and it starts once room opens.

A question that waits is not lost. An answer that has already started keeps
running and may arrive late, and member quotas and accounts with no room answer
at once. The timings are in the protocol.

The protocol is in [docs/design/relay.md](../design/relay.md).

### Prototype reviews to the relay owner's Telegram

With a relay clone paired, a published review also goes to the owner's
Telegram as carousels, one per variant. A round over Telegram's limits goes
as a compact preview with a link to the full review. A failed or unconfirmed
post stays on the review with its reason and reaches the orchestrator on its
next wake. **Send to Telegram again**, in the review's actions, sends any
round again, older ones included.

Each question also appears as a native poll beneath the form. Options keep
their question number and letter (`1a`, `1b`), and ✅ marks the recommendation.
Questions that allow several choices use multiple-answer polls. A custom-answer
hint points to a text reply; full wording stays in the form when a poll is shortened.

The owner's text reply to the form or any of its polls records the decision:
`1b, 2a`, `1: b`, `рекомендовані`, or a comment. An ambiguous reply receives one
clarification request. Votes show participants' opinions. A board answer leaves
the polls in place. Poll failures are recorded on the round and reported to the
orchestrator; the form remains published.
