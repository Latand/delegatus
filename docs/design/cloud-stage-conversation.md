# A cloud stage's conversation

A stage that runs in Claude Cloud or Codex Cloud has no transcript on this
machine. It is still one more conversation: it opens, looks and behaves like a
local agent wherever a local one appears, and the one visible difference is a
small label, «in the cloud», with the cloud glyph. Its steps are read from the
provider and kept on this machine for 30 days, so they open after a restart and
without a connection.

## Where it opens

The same ways in as a local stage, under the same controls and words: the
stage's node or chip on the card, the graph, the Stages window (the
conversation stands in the stage's pane), the agent window with its open-agents
list, earlier attempts, past attempts and the board timeline, and on the phone
the same conversation screen and the pipeline screen. The phone's pipeline
screen draws no header over the conversation in its pane, so the pane itself
wears the label there.

The phone's conversation header draws the glyph alone, on its second line beside
the state, the model and the stage, so it has a local agent's height and lines.
The words «in the cloud» stay as the glyph's accessible name and title.

No file stands behind `cloud:<pipeline>:<stage>:<attempt>`, so the phone never
puts it in the address or asks the file list for it. Its screen is an entry of
the phone's own history: over the Overview the lane names the project, so a
reload, Back and Forward find it again. The phone keeps the cloud conversations
opened in the tab (`openedCloud.ts`, at most 20), as the board keeps a local
agent's window: the switcher lists them and a swipe comes back to one.

## How it is one conversation

| Part | What it does |
| --- | --- |
| `cloudAttemptRef`, `attemptConversation` (`pipelineModel.ts`) | Which attempt is a cloud conversation, and what every way in opens: a transcript, or `cloud:<pipeline>:<stage>:<attempt>`. |
| `cloudConversationFiles` (`cloudConversation.ts`) | The attempt as the `FileEntry` the readers already take, built from the pipeline record. The scanner never sees it. |
| `KanbanReader`, `BranchPane`, the phone's bar | The same header with the same parts in the same order: role, state, age of the last step, engine, model, effort, account. A part with no value is absent. |
| `CloudFeed.tsx` | The feed inside the pane: the tail below, one line when reads are late, refused or silent or the steps are kept ones, and the on-screen rule. |
| `cloudReadStatus.ts` | The age of the last step and whether reads are late, from the feed to the headers and the open-agents list. In memory only. |

A conversation exists for an attempt that really ran in the cloud (a task id,
no move to this machine, no transcript here) and that has a session or a page
the engine accepts. With a page and no session it opens and says that the
session cannot be read, so the page stays reachable.

The header's facts come from the record. The state reads as a local agent's:
working while the provider may still add steps, stopped when the provider says
the turn failed, done otherwise. A stage that failed after its turn completed (a
moved head, a refused diff) reads done, as a local one does. A stage given up
with nothing saying how the turn ended (a time or observation limit, reads that
kept failing) reads «waiting», neither stopped nor done, because the task may
still run. The engine records its last observation of the turn for both
providers for this. The age is that of the newest step read, or the attempt's
end once it has ended; before either is known there is none, and the state word
stands alone. A recorded account is shown and cannot be switched.

The pane takes no composer, Stop host, rename, delete, link or handoff. Its
`…` menu, on the desktop and on the phone, holds the provider's own page.

## The parts that read

| Part | What it does |
| --- | --- |
| `CloudStageClient.readTranscript({ before, limit })` | One page, newest first, per call. Claude reads the session's events. Codex uses `thread/read`, `thread/turns/list` and `thread/items/list`, and never `thread/resume`, `turn/*` or `command/exec`; asked for more than 100 steps, it reads several item pages on one connection. |
| `CloudStageClient.signedIn` | Who the account is signed in as, from this machine only. |
| `src/lib/pipelines/cloudStructuredText.ts` | Finds the JSON inside a tool's output, so it can be redacted by its fields. |
| `src/lib/pipelines/cloudTranscript.ts` | Finds the attempt and the account that submitted it, answers from the kept steps or the provider, limits the reads, redacts every string and turns provider rows into the lines `feed/parse.ts` already reads. |
| `src/lib/pipelines/cloudTranscriptStore.ts` | The kept steps: one file per attempt, its merge rule, limits and retention. |
| `src/lib/pipelines/cloudSignIns.ts` | Whom each Codex sign-in file named when native auth last confirmed it. |
| `src/lib/pipelines/cloudTranscriptCollector.ts` | Reads a finished turn once, whether or not anybody had it open. |
| `GET /api/pipelines/[id]/transcript` | `stageId`, `attempt`, `limit` (1 to 100), `before`, `first=1` on opening. The member gate treats it as a raw transcript, like `/api/log`. |
| `src/hooks/useCloudTail.ts` | Rhythm, catch-up, back-off and scroll back, as a `LogTailState`. |
| `LogFeed`'s `tail`, `stale` and `notice` props | Draws supplied lines on the timeline every conversation is drawn on (no file tail, authorship lookup, runtime session, local file link or local picture) and the one line about them. |

## What is kept

Every page a window reads is kept, and a finished turn is collected once. Both
go through one queue per attempt, before the reply is sent and without a disk
sync; a write that fails is logged by its code and never fails the read.

**Where.** `state/cloud-conversations/<sha256>.v1.jsonl`, one append-only file
per attempt, the folder 0700 and the file 0600, never opened through a link. The
name is a digest of the pipeline, stage, attempt, task, thread and turn. Only
the Viewer that owns traffic writes.

| Line | What it holds |
| --- | --- |
| Head, the first | `{"v":1,"who"}`: a digest of the sign-in the steps were read under |
| Step | `{"p","step","edge","before"?}`: its position, the redacted step exactly as shown, what stands before it (`joined`, `unread`, `start`) and the provider's continuation there, sealed |
| Edge | `{"id","edge","before"?}`: what stands before a step already kept |
| Read | `{"at"}`: when the provider answered for the newest steps; with nothing new, at most once a minute |
| Collected | `{"at","polls","end","steps","cut"?,"from"?}`: the turn was read back to its start, or, when the walk was cut, to the step `from` |

**How pages join.** The last record of a step wins, and order is by position, so
a step stands once. A known step keeps its position and new ones go beside their
neighbours of the page; after a stretch nobody read, positions leave room for
it. `unread` marks every such place. An ended command is not replaced by its
running form. Lines are written so that any beginning of them is true: a stretch
is joined to what follows it only by its last line. A newest page asked for
before one that is kept is shown and not kept, and so is a page further back
whose end is not in the file.

**Opening** is answered from here at once, with the newest unbroken stretch, and
the provider is asked right after it. A finished Codex stage that is not
collected yet is the exception, below. The provider's answer joins the kept steps as it
joins those of an open window. Scrolling back is served from here until an
`unread` place; there the provider is asked, and the gap closes. If it does not
answer, the stretch beyond is shown with a marker between the two. When the
newest steps do not reach the kept ones, the window goes to the newest stretch,
whose way back leads through the gap into the kept steps, so one opening reaches
every step; a reader who has already scrolled back stays there and finds them at
the end. A kept position the provider answers and does not take (their lifetime
is not known) is walked around: from the newest step back, 500 steps a page and
at most 40 pages, until the place is found. An outage starts no such walk, and a
page that brings something new also brings a newer position. A page that
holds a command still shown as running is asked for again unless the turn was
collected.

**A finished Codex stage before it is collected.** Codex lists some steps only
when the turn ends, so steps kept side by side while it ran may lack others
between them. Until the ended turn is collected the provider is asked first, on
opening and on every page back, and the kept steps are shown when it does not
answer: after 3 seconds on opening, where the window goes on asking, and after 10
further back. A window that was open when the turn ended, or that opened on kept
steps, takes the last read as the whole list: a reader at the end gets the newest
100 steps anew, with the provider's own way back, and for one further back up to
five pages are read into the window's place, or the marker for newer steps
stands at its end. If the provider falls silent after that last read, or in the middle of it, a marker
stands below the kept steps, saying that some may be missing. It stays until
the provider's own page covers the place. Claude's events only ever
come at the end, so its kept steps need none of this.

**Collecting.** The pipeline controller starts it on its ordinary cycle, for an
attempt the engine is done with (its phase is `completed` or `failed`, or the
lane is closed), from a minute to seven days after that. It reads from the
newest step to the start, 500 steps at a time, at least five seconds apart, one
attempt at a time and only while no window reads. An end the record does not
know is collected as `open` and asked about again if it becomes known; a resumed
turn, whose `polls` went up, is collected again. A walk is at most 40 reads and
an attempt gets at most 60 in one process. A failure waits 1, 5, 15 and 60
minutes and then hourly, for a day; it is counted here only. The count, the wait
and «nothing left to do» belong to the attempt and start over only when its own
cloud record changes, not when another stage of the lane does. The attempt's
record is never written, and `engine.ts` knows nothing of it.

| | Extra provider requests per finished attempt |
| --- | --- |
| Claude | One per 500 events: 1,200 events are 3 |
| Codex | One connection per 500 steps and one item page per 100: 300 steps are 1 connection and 3 item pages |

A turn that was collected with its end known is never asked about again. A walk
that was cut vouches only for what it read again: Codex steps kept from before
`from` were kept while the turn ran, so they are treated as those of a turn that
is not collected, and no page runs over that place.

**Limits.** 32 MiB per attempt: a running stage lets its oldest steps go, down
to 80%, and a collected one keeps its newest (`cut`). 2 GiB in all, the oldest
files first. 30 days after the last write. 64 MiB in memory. The maintenance
pass (`worktreeSweep.worker.ts`) deletes, with the function that bounds the
event journals; the writer calls the same function when the total is passed, so
the bound holds with `LLV_TEMP_SWEEP` off.

**Damage.** A last line cut off while it was written is dropped before the next
write. Any other line that cannot be read discards that file, and its steps are
read again. Another format has another file name and is never opened, so an
earlier or later version ignores these files. When redaction changes materially,
raise the version. A file is read only when its attempt is opened or collected,
never by the board, a lane or the start.

**Who may see them.** The member gate first, then the project's own account
rule, which holds for a hidden or removed account too, then the sign-in as this machine knows it, with no provider request: the
same person sees them, and so does an installation where nobody is signed in to
the account, or where it was removed and its home is gone. Hiding the main
account leaves its home and its sign-in, so they are still checked there, as they
are at any home a removed account left behind. Somebody else, or a sign-in that names no user,
is refused as for a live read. While it cannot be told, they are not shown.
Claude's identity is read from its configuration file, Codex's from its native
sign-in, asked again only when its file changes. The last confirmed answer is
kept over a restart in `state/cloud-sign-ins.v1.json` (0600, the last 200
accounts): digests of the account's home and of the sign-in, with the file's
metadata. So an unchanged file shows the steps at once where native auth would
wait for the network to renew an expired token. A file that changed since is
asked about, and while native auth cannot answer the steps are not shown. Native
auth that names nobody counts as «nobody» only when it says that it needs an
OpenAI sign-in; under a model provider that needs none it cannot be told. An
account whose configuration keeps the sign-in outside the file is asked about
every time.

## Rules

- **A window reads only while the conversation is on screen and the page is
  visible.** A reader that is mounted and parked for another agent, covered by
  the agent window, inert, hidden or scrolled out reads nothing, and a read in
  flight is dropped. The one being brought into the window reads, as a local
  transcript does before it is drawn. Claude every 5 seconds, Codex every 15.
  A page opens with 100 steps and refreshes with 20 or 30. A Codex refresh
  reaches back, over at most five pages, to every command still shown as
  running, because Codex reports its end on the same item. One that lies
  further back is marked.
- **A history read is a read.** Hiding the page cancels it, a refusal is shown
  with the time it may be repeated, and a changed login ends the reading.
- **Steps go with the right to see them.** A changed login, an unproven
  submitter, or a reader without access empties the window, whichever read was
  refused, and drops the reads under way. The steps come back only with the next
  answer after the conversation was put away and opened again. A session that is
  gone and an outage take nothing away.
- **The last read follows the end.** The reply's `live` is judged from the
  attempt before the provider is asked, so a reply with `live: false` holds
  every step and is the last one asked for. It never shares a request that
  began while the stage was running. A collected turn is not asked for again.
- **A retry starts the reading again.** `retry-stage` resumes the same attempt,
  so the reader that is already open is the one that has to go on. While the
  record says the attempt runs, an earlier `live: false` does not end the
  reading.
- **A refusal lasts while the conversation stays open.** Put away and opened
  again (the window closed and reopened, another pane or agent and back), it
  asks once more. The line stays until the provider answers; an outage met then
  is read on like any other. A reader back at the end of a gone session, whose
  window had let the newest steps go, is given the kept ones by one more read.
- **Late steps are not shown as live.** While reads are late, once they are
  refused, or while kept steps that are not whole wait for the provider's first
  answer, the timeline draws no point at its end for what the agent does now,
  the header's and the list's dots stop pulsing, and a step that had not ended
  stands with a still dot and says that it was running. The line gives the time
  of the last read and of the next try. A window that let the newest steps go
  (below) is read the same way, whether the steps it holds are kept ones or not,
  and the headers keep the time of the newest step they were told of.
- **The live point names the attempt's account.** Opened, it says the account
  the record holds and that the agent is in the cloud; with none recorded it
  says neither.
- **One line, in the feed.** It says why there are no newer steps at the end of
  the feed, or why earlier ones did not come at its start, and the feed adds no
  sentence of its own. The time carries its date when it is not today's.

  | State | The line |
  | --- | --- |
  | Live | None |
  | Collected | Kept on this machine, and when it was read; without the earliest steps, if they passed the limit and are not here from before |
  | Kept, the provider asked for more than 1.5 seconds | From when they are, and that newer ones are asked for |
  | No answer, or a 429 | From when the steps are, and the next try |
  | The account is signed out or cannot be used | That, from when the steps are, and the next try; with nothing kept, to sign it in |
  | The session is gone (Claude answers 404 or 410 for an ended turn) | That, and from when the kept steps are, or that none were kept |
  | No proof of the submitter | That, and to open the cloud task from the menu |
  | A changed login | That |
- **One name per provider.** The line uses the name on the stage's card
  (`kanban.identity.claudeCloud`, `kanban.identity.codexCloud`).
- **A gap is marked.** When the newest page does not meet the known steps, up to
  five pages are read. If they still do not meet, a marker in plain words says so.
  A page of kept steps among those five closes nothing by itself: a stretch it
  names as unread is marked there. Once the session is gone, a marker says what is
  missing without advising to open the agent again. Pages
  that overlap keep each step once, in its newest form.
- **A conversation holds at most 1,000 steps and 8 million characters.** At the
  end of the feed the oldest steps go, back to a point the provider can continue
  from, and load again on the way back. Further back the newest go, a marker
  says so, refreshes stop, and the end is read afresh when the reader returns to
  it. The parsed feed goes with the reader; it takes no place in the local pool.
- **A page weighs at most half of what a conversation holds.** A heavier one is
  asked for again with fewer steps, because the provider continues only from
  where a page ends, and the size that fitted is used for the next one. A single
  step heavier than a page is named in its place and not drawn.
- **A history read belongs to the edge it was asked from.** If the reader let
  its oldest steps go meanwhile, the answer is dropped, and the next scroll back
  asks from the edge there is now.
- **A page can hold nothing to draw** (a run of subagent events, an empty last
  turn). "Show earlier" stays on screen then.
- **A continuation leaves sealed.** It is the provider's own text and comes back
  in an address, so it is encrypted, with the step it continues from, for its
  task. The key is derived from the installation's private
  `operator-session-key`, so a position outlives a restart and an update. A
  window left open across the update that brought this holds positions of the
  process before it, and says once that earlier steps need it to be opened again.
- **Two reads at once per process**, identical ones shared. A reply is at most
  16 MB; a larger page is asked for again with a quarter of the steps.
- **A 429 rests the whole account** for its `Retry-After`, however long, or 60
  seconds; of two at once the later deadline holds. A Codex RPC refused with
  429 or `rateLimitExceeded` counts as one. Other
  failures double the reader's wait up to 60 seconds, also for a reader who has
  just come back to the end: only the ordinary rhythm is skipped on a return. Neither touches the
  attempt's record, so the engine's own failure count is unaffected. The rest is
  kept in memory, one for windows and the collector: after a restart one request
  finds out again.
- **A changed login is refused.** The principal recorded at submission is
  compared before the session is read. For Claude it names the organization, so
  the submission journal also keeps a digest of the user (`login`). It is saved
  before the run is requested, and the run is sent on that same login, so a stop
  or a switch between the two cannot name another user. Recovery keeps it, and
  asks nothing under anybody else. To read, the login is looked up once: the one
  that was checked is the one that asks and the one removed from the answer.
- **An unproven submitter is refused too.** A Claude attempt recorded before
  `login` existed, or submitted by a login that names no user, is read when the
  present sign-in names a user and one of these holds, in this order: the kept
  file was read under it; the organization is the recorded one and the sign-in's
  credential names a plan of one person (`pro`, `max`, `ultra`); or the provider
  names it as the sender (`sent_by_account_id`) of the last input part and of
  every other part with the attempt's nonce, which costs one read of the
  session's first events. If the provider names another user for one of those
  parts, the attempt is refused whatever else speaks for the sign-in, and what
  was kept under it is deleted. A Codex attempt without `environmentPrincipal`
  is refused. The feed says what to do, and the provider's page stays in the menu.
- **Redaction precedes the line.** The transport removes its own token,
  organization and account ids, then the shared redactors run over each string.
  A field named like a secret, or like an account or organization id, loses its
  whole value whatever its shape. That holds for JSON inside other output too:
  after a diagnostic, several values in a row, cut off, or written inside a
  string. Arguments are cleaned while they are still a list, because a value of
  several words has no end once they are joined. Time fields must
  parse as a time. Claude's part, receipt and export tokens are removed from the
  text; the engine matches them on the events themselves.
  Runs of 300 or more encoded characters are replaced by their length: nobody
  reads them, and the credential patterns are quadratic in them.
- **Stage input is a system line.** What a provider row claims about its author is
  dropped in conversion.

## Not shown

Pictures, the steps of subagents, and text while it is being written. The
conversation is not searched and sends nothing to the agent. Kept steps never
enter the pipeline record, search, Activity, backups or a linked installation. A cloud agent has
no tile on a card outside its stage.
