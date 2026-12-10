# Dictation recovery and diagnostics

To investigate a reported dictation interruption, read the last 100 records in
`$LLV_STATE_DIR/diagnostics/dictation.json` on the serving Viewer. An unfinished
record (`endedAt: null`) has no recorded completion. Capture or recovery may
still be running, or the browser may have stopped reporting. Match the
numeric start/stop times to the incident window, then inspect the token,
connection, drain and batch outcomes, audio sample counters, final segment and
commit counters, and the normalized WebSocket close code/reason. The record
contains no recording or recognized text. It cannot establish which words were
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
(`src/lib/transcribe/dictationBuffer.ts`): 180 seconds, 2,880,000 samples or
5,760,000 bytes at 16 kHz. That covers 60 seconds of audio the provider has not
confirmed, the 90-second reconnect budget and a 30-second last attempt. The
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
early, breaks a timestamp-identity check or stalls is replaced. A stall is a
socket with no frame for 15 seconds after audio was sent, or one whose send
buffer stays above 256 KiB without taking a single chunk for 15 seconds. A
resent backlog that still drains on a slow uplink is kept. Replacement uses
backoff (1, 2, 4, then every 8 seconds) for up to 90 seconds. Each attempt
mints a fresh single-use token. Capture continues throughout. The mic chip
shows **Reconnecting…** and a polite status announces it. A new connection
starts at the last confirmed point (an endpoint or a finalised pause) and receives every retained sample after
it once, in order. Its timestamps count from that seam. Unconfirmed finals from
the old connection are dropped and recognized again from the resent audio, so
the draft has no gap or duplicate. The budget counts failing time since the
provider last confirmed audio: a frame from a new connection pauses the clock,
and only a confirmed endpoint, segment or finalised pause starts a new budget. A failure that
repeats on every new connection therefore still runs out, and two outages
without a commit between them share one budget. Late frames and closes from a
replaced socket are ignored. Stop during reconnection recovers the retained
audio through one batch upload at once. When the budget is spent, the recording
stops. The retained audio goes through one batch upload, the recovered text
enters the draft and the status names the lost connection. When that upload
fails too, the status says the last words could not be recovered and claims no
recovered text. The record has outcome `reconnect-limit` after a recovered
stop and `incomplete` after a failed one, and counts `reconnects`. Snapshots written before that field existed read as zero.

Batch recordings (no live token, or an ElevenLabs token that arrived after
capture began) upload a segment whenever 60 seconds are retained. The
segment ends in the middle of the quietest 100 ms of its last ten seconds. The
transcribed segment enters the draft and its audio is released. A failed
segment upload is retried on the same 90-second budget, with a 30-second
deadline per attempt. Stop during a segment upload aborts it and uploads all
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

OpenAI shares the Soniox session (`src/lib/transcribe/dictationSession.ts`):
the same bounded buffer, seam, stall rule, reconnect budget and batch recovery
apply, and its connection receives the audio captured before it opened. The
protocol is in `src/lib/transcribe/openaiLive.ts`. The capture is resampled to
24 kHz PCM16 per connection, so a replacement socket starts its resampler at
the seam. Because `gpt-live-transcribe` has no server VAD, the client commits
a turn after 700 ms of quiet that follows speech, after ten seconds with no
speech, or after thirty seconds without a pause; a commit under 100 ms is never
sent. Each commit records the sample it covers. `input_audio_buffer.committed`
assigns item ids to commits in the order sent, and a turn is released only when
it and every earlier turn have their completed transcript: its words enter the
draft once and its audio leaves the buffer. A completed transcript that arrives
early waits for the turns before it. An `input_audio_buffer_commit_empty` error
confirms the oldest unassigned turn with no words. Any other error event, a
failed item or a frame over 1,048,576 code units replaces the connection.
Released item ids (the last 256) ignore repeated completions and late deltas.
The stall clock starts at a commit, because OpenAI answers commits rather than
appends; a silent recording still commits every ten seconds, so a socket that
stops answering is replaced 15 seconds after the next commit. Stop commits the last turn and waits for every
pending transcript under the eight-second drain deadline; a close during that
wait recovers the unreleased turns through one batch upload.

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
