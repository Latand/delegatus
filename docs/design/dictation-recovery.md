# Dictation recovery and diagnostics

To investigate a reported dictation interruption, read the last 100 records in
`$LLV_STATE_DIR/diagnostics/dictation.json` on the serving Viewer. An unfinished
record (`endedAt: null`) has no recorded completion. Capture or recovery may
still be running, or the browser may have stopped reporting. Match the
numeric start/stop times to the incident window, then inspect the token,
connection, drain and batch outcomes, audio sample counters, final segment and
commit counters, the normalized WebSocket close code/reason and
`retireReasons`, which names why each live connection was retired, in order
(up to 16). Read `retireReasons` first: a connection the client retires itself
closes with code 1005, so `closeCode` alone cannot tell a network drop from a
client decision. The reasons are `network-close`, `socket-error`,
`connect-deadline`, `send-failed`, `provider-error` (with the provider's numeric
code in `providerErrorCode`), `provider-finished`, `identity`, `frame-limit`,
`socket-full` and `stall`. Snapshots written before this field existed read as
`unknown`. The record contains no recording or recognized text. It cannot establish which words were
spoken or whether a recognition mistake was made.

The browser posts strict diagnostic checkpoints to
`POST /api/transcribe/diagnostics` at start, token resolution, connection,
segment commits and completion. The existing Viewer access/team perimeter and
same-origin write guard apply. Unknown fields and free-form close reasons are
rejected. Bodies are capped at 4 KiB. The asynchronous file writer retains 100
sessions and admits at most 32 pending writes. Per-session revisions prevent
late checkpoints from replacing a newer one, including after a Viewer restart.
The browser keeps up to eight undelivered snapshots under local storage key
`delegatus.dictation.diagnostics` and retries them at the next checkpoint.
An acknowledgement removes only the delivered revision.
A browser that cannot reach the Viewer leaves only its last delivered checkpoint
on the server. There is no diagnostics UI or command-line command.

Capture starts after microphone permission, while the temporary key and socket
are still pending. The PCM16 buffer is sized from the capture rate
(`src/lib/transcribe/dictationBuffer.ts`): 190 seconds, 3,040,000 samples or
6,080,000 bytes at 16 kHz. That covers 60 seconds of audio the provider has not
confirmed, the 90-second reconnect budget and the longest attempt that can
start inside it: 40 seconds for a live reconnect (10 s token, 10 s connect,
15 s quiet and the 5 s probe) or 30 seconds for a segment upload. The outage
clock starts when the failing attempt or stall began (the segment upload's
start, the connection's first unanswered send, or a never-opened attempt's
start). Every attempt therefore starts
inside the budget and fails within its own deadline, and the budget runs out
before the buffer fills. The 60 seconds of unconfirmed live audio is one
utterance waiting for its endpoint; it is assumed, not enforced. The
buffer holds only unconfirmed audio, so it is bounded whatever the recording's
length (up to the one-hour cap). Besides an endpoint, a Soniox frame confirms
silence: when no final word waits for its endpoint, the audio up to the frame's
`final_audio_proc_ms` (never past the start of a non-final word) is released.
A long pause therefore holds nothing. A full
buffer stops capture, uploads the retained audio and reports the stop through
the existing dictation error surface. It never evicts the oldest words silently.
Uploads are averaged down to 16 kHz, so the whole span stays under the route's
16 MB limit at any capture rate.

The token wait and the first socket connect each have a 10-second client
deadline. A token deadline switches to batch capture until Stop. A Soniox
connection that fails to open, closes, reports an error frame, ends its stream
early, breaks a timestamp-identity check or stalls is replaced. Soniox
documents no reply cadence and may stay quiet through a pause, so 15 seconds
without a frame after audio was sent only triggers a probe: the client sends
Soniox's documented `{"type":"finalize"}`, which is answered with final tokens
and a `<fin>` marker. The marker is a control token; it never enters the text
and never ends a segment. The probe answer also carries `final_audio_proc_ms`,
so each probe answer can release finalised silence. A stall is a
probe left unanswered for 5 seconds, or a send buffer that stays above 256 KiB
without taking a single chunk for 15 seconds. A
resent backlog that still drains on a slow uplink is kept. Replacement uses
backoff (1, 2, 4, then every 8 seconds) for up to 90 seconds. Each attempt
mints a fresh single-use token. Capture continues throughout. The mic chip
shows **Reconnecting…** and a polite status announces it. A new Soniox
connection starts at the last confirmed point (an endpoint or a finalised
pause) and receives every retained sample after it once, in order. Its timestamps count from that seam. Unconfirmed finals from
the old connection are dropped and recognized again from the resent audio, so
the draft has no gap or duplicate. The budget counts failing time since the
provider last confirmed audio: a frame from a new connection pauses the clock,
and confirmed audio starts a new budget. A failure that
repeats on every new connection therefore still runs out, and two outages
without a commit between them share one budget. Late frames and closes from a
replaced socket are ignored. Stop during reconnection recovers the retained
audio through one batch upload at once. When the budget is spent, the recording
stops. The retained audio goes through one batch upload, the recovered text
enters the draft and the status names the lost connection. When that upload
fails too, the status says the last words could not be recovered and claims no
recovered text. The record has outcome `reconnect-limit` after a recovered
stop and `incomplete` after a failed one, and counts `reconnects`. Snapshots written before that field existed read as zero.

The two Soniox records that switched to batch on 2026-12-10, before this
change, have `closeReason: "error"`, `closeCode: 1005` and fewer sent than
captured samples. On that code `"error"` survives the close only when one of
the client's own failure paths ran first: an error frame, a timestamp-identity
or size check, a full send buffer, a failed send or a socket error event. 1005
is the code of the client's own `close()`. The client therefore gave up those
streams itself, and the network did not drop them. Those records cannot say
which path it was; `retireReasons` now does.

Batch recordings (no live token, or an ElevenLabs token that arrived
after capture began) upload a segment whenever 60 seconds are retained. The
segment ends in the middle of the quietest 100 ms of its last ten seconds. The
transcribed segment enters the draft and its audio is released. A failed
segment upload is retried on the same 90-second budget, with a 30-second
deadline per attempt. A route that never answers spends the budget from the
first upload's start and ends with the reconnect status, never the full-buffer
one. Stop during a segment upload aborts it and uploads all
retained audio once. A late segment answer is ignored. The final batch uses the
existing `/api/transcribe` route with a 120-second client deadline. A failed
final recovery preserves committed text, reports the missing tail and returns an
incomplete result that blocks one-tap voice send. An empty final transcript
after the provider confirmed earlier audio is a silent tail and completes
normally. A segment cut can fall inside a word when the last ten seconds of a
segment hold no pause.

When an ElevenLabs token arrives after PCM capture has begun, the session
keeps recording for batch, because that transport cannot replay the early PCM.
A handoff is admitted only before the first captured sample. After handoff,
ElevenLabs counts PCM samples as frames are captured and passed to its socket,
including queued frames flushed on open, and records connection time/outcome,
final events, draft commits and normalized closure.

OpenAI uses the same session (`src/lib/transcribe/dictationSession.ts`) and
shares the bounded buffer, send-buffer stall check, reconnect budget and batch
recovery. Its connection receives the audio captured before it opened. The
protocol is in `src/lib/transcribe/openaiLive.ts`. The capture is resampled to
24 kHz PCM16 per connection, so a replacement socket starts its resampler at
the seam. Because `gpt-live-transcribe` has no server VAD, the client commits
a turn after 700 ms of quiet that follows speech, after ten seconds with no
speech, or after thirty seconds without a pause. A turn is committable once
2,400 samples at 24 kHz (100 ms) have actually been transmitted since the last
commit, counted after resampling, because 100 ms of 16 kHz capture can resample
to 2,399. Each commit records the sample it covers. `input_audio_buffer.committed`
assigns item ids to commits in the order sent, and a turn is released only when
it and every earlier turn have their completed transcript: its words enter the
draft once and its audio leaves the buffer. A completed transcript that arrives
early waits for the turns before it. Releasing a turn removes only that item
from the overlay, so a later turn whose deltas arrived first keeps its words;
the overlay lists acknowledged items in commit order, then items not yet
acknowledged in arrival order. An `input_audio_buffer_commit_empty` error
confirms the oldest unassigned turn with no words only when that turn held no
speech. A refused turn with speech keeps its audio: the connection is replaced
and the audio resent from the seam, or recovered through batch after Stop. Any
other error event, a failed item or a frame over 1,048,576 code units replaces
the connection. Released item ids (the last 256) ignore repeated completions
and late deltas. OpenAI answers commits rather than appends, so its stall
clock runs from the oldest unreleased commit: deltas and later completions do
not reset it, because nothing behind that turn can be released. A socket that
leaves that turn untranscribed for 15 seconds is replaced, and the time since
that commit is charged to the reconnect budget, so a socket that keeps
withholding it ends in batch recovery instead of filling the buffer. A silent
recording still commits every ten seconds. Stop commits the last turn whatever
its length, padding a tail under 100 ms with silence to OpenAI's minimum, and
waits for every pending transcript under the eight-second drain deadline.
Whether that wait ends at the deadline with the socket still open or with a
close, the unreleased turns from the confirmed seam are recovered through one
batch upload with its own 20-second allowance; the recovered text is appended
once after the typed draft and the turns already released.

Soniox Stop sends end of input and keeps the socket callbacks alive for up to
eight seconds. Endpoint-final segments enter the draft once; `finished` also
flushes final tokens without an endpoint. Deadline expiry preserves committed
text, reports the missing tail and blocks voice send. Partial hypotheses are
never treated as a successful final tail. Recovery after a close during live
Stop shares that Stop's original deadline.

Final token identities use provider audio timestamp ranges; the last committed
segment boundary is a monotone watermark. Replaying those finals does not
insert another segment. Identical words at later timestamps remain intact.
Reconnects and recovery send PCM strictly after the last committed token end,
so previously committed speech is excluded. Missing, impossible or ambiguous
timestamps replace the connection before that segment is committed. Distinct
subwords sharing a range are recognized again from retained audio; their recognized words are never compared to decide uniqueness. The active token identity set is
bounded to 8,192 entries. The same limit applies to all pending final tokens,
including tokens without timestamps, and to the token array in one frame.
Retained final and partial text together is capped at 65,536 UTF-16 code units
(128 KiB); incoming frame strings are capped at 1,048,576 code units (2 MiB)
before JSON parsing. Exceeding a limit replaces the connection and resends the retained PCM.
A standalone endpoint after a committed segment has no identity distinguishing
it from a replay. If newer finals are pending, the connection is replaced
before text is committed or audio trimmed. The protocol contracts are the Soniox
[WebSocket API](https://docs.soniox.com/api-reference/stt/websocket-api),
[timestamps](https://docs.soniox.com/stt/concepts/timestamps) and
[endpoint detection](https://docs.soniox.com/stt/rt/endpoint-detection).

This change makes no performance claim. Browser main-thread stalls and the
voice-companion path remain separate work. No paid recognition is used by the
fake socket/token and batch route tests.
