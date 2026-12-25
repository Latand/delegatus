# A cloud stage's conversation

A stage that runs in Claude Cloud or Codex Cloud has no transcript on this
machine. It is still one more conversation: it opens, looks and behaves like a
local agent wherever a local one appears, and the one visible difference is a
small label, «in the cloud», with the cloud glyph. Its steps are read from the
provider while it is on screen. It takes nothing from here, and nothing it
reads is stored.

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
| `CloudFeed.tsx` | The feed inside the pane: the tail below, one line when reads are late, refused or silent, and the on-screen rule. |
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
| `CloudStageClient.readTranscript({ before, limit })` | One page, newest first, per call. Claude reads the session's events. Codex uses `thread/read`, `thread/turns/list` and `thread/items/list`, and never `thread/resume`, `turn/*` or `command/exec`. |
| `src/lib/pipelines/cloudStructuredText.ts` | Finds the JSON inside a tool's output, so it can be redacted by its fields. |
| `src/lib/pipelines/cloudTranscript.ts` | Finds the attempt and the account that submitted it, limits the reads, redacts every string and turns provider rows into the lines `feed/parse.ts` already reads. |
| `GET /api/pipelines/[id]/transcript` | `stageId`, `attempt`, `limit` (1 to 100), `before`. The member gate treats it as a raw transcript, like `/api/log`. |
| `src/hooks/useCloudTail.ts` | Rhythm, catch-up, back-off and scroll back, as a `LogTailState`. |
| `LogFeed`'s `tail`, `stale` and `notice` props | Draws supplied lines on the timeline every conversation is drawn on (no file tail, authorship lookup, runtime session, local file link or local picture) and the one line about them. |

## Rules

- **Reads happen only while the conversation is on screen and the page is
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
- **The last read follows the end.** The reply's `live` is judged from the
  attempt before the provider is asked, so a reply with `live: false` holds
  every step and is the last one asked for. It never shares a request that
  began while the stage was running.
- **A retry starts the reading again.** `retry-stage` resumes the same attempt,
  so the reader that is already open is the one that has to go on. While the
  record says the attempt runs, an earlier `live: false` does not end the
  reading.
- **A refusal lasts while the conversation stays open.** Put away and opened
  again (the window closed and reopened, another pane or agent and back), it
  asks once more. The line stays until the provider answers; an outage met then
  is read on like any other.
- **Late steps are not shown as live.** While reads are late, or once they are
  refused, the timeline draws no point at its end for what the agent does now,
  the header's and the list's dots stop pulsing, and a step that had not ended
  stands with a still dot and says that it was running. The line gives the time
  of the last read and of the next try. A window that let the newest steps go
  (below) is read the same way, and the headers keep the time of the newest step
  they were told of.
- **The live point names the attempt's account.** Opened, it says the account
  the record holds and that the agent is in the cloud; with none recorded it
  says neither.
- **One line, in the feed.** It says why there are no newer steps at the end of
  the feed, or why earlier ones did not come at its start, and the feed adds no
  sentence of its own.
- **One name per provider.** The line uses the name on the stage's card
  (`kanban.identity.claudeCloud`, `kanban.identity.codexCloud`).
- **A gap is marked.** When the newest page does not meet the known steps, up to
  five pages are read. If they still do not meet, a system line says so. Pages
  that overlap keep each step once, in its newest form.
- **A conversation holds at most 1,000 steps and 8 million characters.** At the
  end of the feed the oldest steps go, back to a point the provider can continue
  from, and load again on the way back. Further back the newest go, a system line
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
  in an address, so it is encrypted for its task with a key that lives as long
  as the process. After a restart an open conversation says that earlier steps
  need it to be opened again.
- **Two reads at once per process**, identical ones shared. A reply is at most
  16 MB; a larger page is asked for again with a quarter of the steps.
- **A 429 rests the whole account** for its `Retry-After`, however long, or 60
  seconds; of two at once the later deadline holds. A Codex RPC refused with
  429 or `rateLimitExceeded` counts as one. Other
  failures double the reader's wait up to 60 seconds, also for a reader who has
  just come back to the end: only the ordinary rhythm is skipped on a return. Neither touches the
  attempt's record, so the engine's own failure count is unaffected. The rest is
  kept in memory: after a restart one request finds out again.
- **A changed login is refused.** The principal recorded at submission is
  compared before the session is read. For Claude it names the organization, so
  the submission journal also keeps a digest of the user (`login`). It is saved
  before the run is requested, and the run is sent on that same login, so a stop
  or a switch between the two cannot name another user. Recovery keeps it, and
  asks nothing under anybody else. To read, the login is looked up once: the one
  that was checked is the one that asks and the one removed from the answer.
- **An unproven submitter is refused too.** A Claude attempt recorded before
  `login` existed, or submitted by a login that names no user, cannot show whose
  session it is. The feed says that there is no record of the sign-in, and the
  provider's page stays in the menu.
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
conversation is not searched and sends nothing to the agent. A cloud agent has
no tile on a card outside its stage.
