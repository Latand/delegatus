# Dictation / voice input

Delegatus can turn speech into text in any composer, so you can dictate a
message to an agent instead of typing it. Transcription runs through a pluggable
backend: the default keeps everything on your machine, and three cloud providers
are available as an explicit per-machine opt-in.

Recognition uses Ukrainian, Russian and English. Soniox uses strict language
hints for that set; ElevenLabs live supplies the UI language and the other two
allowed languages. Single-language providers use the UI locale (Ukrainian or
English), with Russian accepted when explicitly requested. Unexpected returned
language codes receive an allowed tag while their text is retained. See the
[language policy and provider limits](design/dictation-languages.md).

## What it does in the UI

A microphone button sits next to the send button in the composers that talk to
agents — the conversation composer (`ConversationComposer`) and the draft-agent pane
(`DraftAgentPane`). The control has three states:

- **idle** — a mic icon. Click it to start recording (the browser asks for
  microphone permission the first time).
- **rec** — a live input-level meter and an elapsed timer, plus an `X` to
  cancel. Recording has a one-hour ceiling (3,600 seconds, matching
  `CAP_SECONDS` in `src/lib/dictationTimer.ts`); the last minute counts down
  and the chip then says where it stopped. Nothing else ends a recording on
  time. Only a connection that stays lost past the retry budget, or a full
  recovery buffer, can stop it earlier, with an explanation in the existing
  status surface.
- **busy** — a spinner while batch transcription runs, or while Soniox or
  OpenAI drains the last words after Stop.

How the recognised text reaches the draft depends on the active backend:

- **Batch path** (local and ChatGPT backends): you record, then click the mic
  again (or press Enter) to stop. The audio is uploaded, transcribed, and the
  resulting text is inserted into the draft. The button shows the "busy"
  spinner while the server works.
- **Live path** (ElevenLabs, Soniox and OpenAI): the transcript streams in
  while you speak. Each phrase the provider finalises — an ElevenLabs
  voice-activity commit, a Soniox endpoint, an OpenAI turn that ends at a
  pause — is appended to the draft right away, and the not-yet-final tail is
  overlaid on the input so you see words appear as you say them. The draft
  already typed stays in front of the new words, and you can edit it while the
  unfinished words are shown; an edit inside those words is undone, because the
  provider still owns them. Nothing is sent until you send it. ElevenLabs Stop
  returns its current tail immediately. Soniox and OpenAI Stop wait up to eight
  seconds for the last words. When OpenAI has not finished by then, the audio of
  its unfinished turns is transcribed through one batch upload (up to 20 more
  seconds) and appended once. An incomplete result preserves confirmed draft
  text and reports missing words.

While recording, pressing **Enter** (or clicking send) does "stop and send":
it stops the recording, waits for the final transcript, and sends the message
in one step. An incomplete Soniox or OpenAI drain, or a failed batch recovery, aborts that send and
leaves the confirmed text in the draft. The `X` button discards the recording.

Capture begins when microphone permission is granted, while the token and
connection are pending. Soniox and OpenAI receive that early audio once their
connection opens, followed by the live audio, so the first words are not lost
while the token arrives. Empty captures are dropped without uploading audio.
A dropped, failed or silent Soniox or OpenAI connection does not stop the recording. The
mic chip turns neutral and says **Reconnecting…** while new connections are
tried with backoff for up to 90 seconds. Each new connection receives the
audio the provider had not confirmed yet, once and in order. A batch recording
longer than a minute is transcribed in segments that end in a pause. A failed
segment upload is retried on the same budget. Only when the budget is spent does
dictation stop. The recovered text goes to the draft and the status says the
connection did not come back, or that the last words could not be recovered
when that final upload fails too.

Batch uploads use PCM16 WAV at no more than 16 kHz. The buffer holds only audio
the provider has not confirmed yet, never the whole recording: a Soniox
endpoint, an OpenAI turn's final transcript, a transcribed batch segment or a
pause Soniox has finalised with no word pending releases the preceding audio.
The buffer holds up to 190 seconds at the capture rate (3,040,000 samples,
6,080,000 bytes at 16 kHz). That covers one minute of unconfirmed audio, the
90-second retry budget and the longest attempt that can start inside it (40
seconds for a Soniox reconnect, including its stall wait and probe). The retry
budget counts from when the failing attempt began. A full buffer stops capture,
uploads the retained audio and shows a status message.

A recording can run for the whole hour on the Soniox, OpenAI and batch paths:

- **Soniox** documents 300 minutes per real-time stream (an older reference
  page says 65). The temporary key asks for the recording cap plus a minute for
  the drain after Stop, and its timer starts when the stream opens, after the
  recording began. If a stream ends anyway, the recording continues on a new
  connection from the last confirmed point, as after any drop.
- **OpenAI** documents 60 minutes per Realtime session. The client secret's
  120-second expiry only limits creating the session; a started session
  continues. The session opens after the recording began, so the recording cap
  comes first. Turns are committed at every pause, after ten seconds of
  silence and at the latest after thirty seconds of speech. OpenAI releases
  confirmed turns from the buffer in order. A reconnect mints a new secret.
- **Batch** segments are separate uploads with no session to expire.

ElevenLabs live dictation stops if its connection drops. Its session limit
under the one-hour cap is unverified.

The HTTP upload limit remains 16 MB. See [dictation recovery and server
diagnostics](design/dictation-recovery.md) for deadlines and investigation steps.

## Choosing a backend

The backend is resolved on the server for every transcription request, in this
order:

1. **Environment variable `LLV_TRANSCRIBE_BACKEND`** — accepts `local`,
   `chatgpt`, `elevenlabs`, or `soniox` (case-insensitive). If set to a valid
   value, it wins.
2. **Override file `~/.config/delegatus/transcribe-backend`** — accepts
   `chatgpt`, `elevenlabs`, or `soniox` (case-insensitive). Use this to switch
   to a cloud backend without setting an env var. A value of `local` in this file is not
   needed — local is already the default. Create the file with just the backend
   name as its contents, e.g. `echo elevenlabs > ~/.config/delegatus/transcribe-backend`.
3. **Default: `local`.**

> **Legacy paths:** the config and cache directories are named `delegatus`. An
> install from before the rename keeps its `agent-log-viewer` directories:
> `~/.config/delegatus` is a link to `~/.config/agent-log-viewer`, and the cache
> stays at `~/.cache/agent-log-viewer/…`. Files still under the older
> `~/.config/live-log-viewer/…` and `~/.cache/live-log-viewer/…` locations remain
> valid fallbacks when no newer copy exists. Updates keep using a resolved
> legacy config or cache file, so existing setups continue unchanged.

The default stays local, and any audio leaving the machine is a deliberate,
per-machine choice. There are two places to make it in Delegatus: the setup
guide's **Voice** step (reachable again from the **Dictation** menu row) and
the microphone button's right-click menu. Both write the override file above
(mode 600).

The Voice step says whether the ElevenLabs or Soniox key is set and opens
**Settings → Keys** on it, the one place keys are entered: it writes
`elevenlabs-api-key` or `soniox-api-key` in the same directory, mode 600. A key
set in `ELEVENLABS_API_KEY` or `SONIOX_API_KEY` wins over the file; «Keys»
labels it as set by its variable and does not replace it. **Check dictation** asks the real path: for a live
backend it requests a token from `POST /api/transcribe/token` (and discards
it), and for local or ChatGPT it reads the backend's availability, then says
in one sentence whether dictation works.

Backend selection is read at request time, so switching the override file takes
effect on the next dictation without restarting the server.

## Providers

### Local (default) — faster-whisper

Everything runs on your machine and no audio leaves it.

**Requirements:** Python 3.11 or newer and a one-time setup that creates a virtualenv with
[`faster-whisper`](https://github.com/SYSTRAN/faster-whisper) and pre-downloads
the model.

**Setup:**

```bash
scripts/setup-whisper.sh
```

This creates the venv at `~/.cache/delegatus/whisper-venv`, installs
the pinned runtime set from `scripts/whisper-requirements.txt`, and downloads
the model so the first dictation is not the slow one. Setup then generates a
one-second WAV in a temporary directory and transcribes it, consuming the
segment iterator before reporting success. A failed smoke step exits non-zero
and preserves the underlying Python error. The temporary audio is removed on
success and failure. The model is fetched on first load if you skip this step,
but the first recording then blocks while the download runs.

The pins were checked against PyPI on 2026-10-09:
[`faster-whisper` 1.2.1](https://pypi.org/project/faster-whisper/1.2.1/) was
current, and [`av` 19.0.1](https://pypi.org/project/av/19.0.1/) was current.
Setup pins [`av` 18.1.0](https://pypi.org/project/av/18.1.0/) because it accepts
the `metadata_errors` argument faster-whisper 1.2.1 passes to `av.open`.

**Defaults and overrides** (all optional environment variables):

| Variable            | Default                                    | Meaning                                        |
| ------------------- | ------------------------------------------ | ---------------------------------------------- |
| `LLV_WHISPER_VENV`  | `~/.cache/delegatus/whisper-venv`          | Virtualenv the transcription runs from.        |
| `LLV_WHISPER_MODEL` | `small`                                    | Whisper model size (e.g. `tiny`, `base`, `small`, `medium`, `large-v3`). |
| `LLV_WHISPER_DEVICE`| `cpu`                                      | `cpu` (int8) or `cuda` (int8_float16) if you have a working CUDA setup. |

The route shells out to `scripts/whisper_transcribe.py` inside that venv; the
language is explicitly selected from the UI locale, with multilingual detection
disabled. A per-request timeout of 120 seconds applies.

**Privacy:** audio and transcripts never leave the machine.

### ChatGPT — Codex account transcription

Reuses the ChatGPT credentials of the locally logged-in Codex CLI/Desktop to
call the same transcription endpoint the Codex Desktop composer uses. This is
a record-then-transcribe (batch) path; it has no live-streaming mode.

**Requirements:** a logged-in Codex CLI or Codex Desktop on the same machine.
The credentials are read from `~/.codex/auth.json` (`tokens.access_token` and
`tokens.account_id`). The token stays on the server and is never sent to the
browser.

**Setup:**

1. Log in with Codex so `~/.codex/auth.json` exists.
2. Enable the backend:

   ```bash
   echo chatgpt > ~/.config/delegatus/transcribe-backend
   # or: LLV_TRANSCRIBE_BACKEND=chatgpt
   ```

The upstream request goes to `https://chatgpt.com/backend-api/transcribe`. It is
sent via `curl` (Cloudflare fingerprints the TLS client and rejects Node's fetch
with a 403, while curl passes); the token is passed through a stdin config file
and never appears on the command line.

**Privacy:** audio is uploaded to ChatGPT's backend under your ChatGPT account.

### ElevenLabs — Scribe

One of the two backends with live, streaming transcription. Recording a long
draft shows words appearing as you speak; short drafts still work as one-shot
batch.

**Requirements:** an ElevenLabs API key.

**Key location** (read at request time, env first):

1. Environment variable `ELEVENLABS_API_KEY`, or
2. File `~/.config/delegatus/elevenlabs-api-key` (the key as the file's
   only contents), which **Settings → Keys** writes.

**Setup:**

```bash
echo 'YOUR_ELEVENLABS_KEY' > ~/.config/delegatus/elevenlabs-api-key
echo elevenlabs > ~/.config/delegatus/transcribe-backend
```

How it works:

- **Live streaming:** on each dictation start the client asks the server for a
  single-use token (`https://api.elevenlabs.io/v1/single-use-token/realtime_scribe`).
  With a token, the browser opens a WebSocket to
  `wss://api.elevenlabs.io/v1/speech-to-text/realtime` (model `scribe_v2_realtime`),
  streams 16 kHz PCM, and receives transcripts segment-by-segment as the
  voice-activity detector commits them.
- **Batch fallback:** if no token is available, the recording is posted to
  `https://api.elevenlabs.io/v1/speech-to-text` (model `scribe_v1`, overridable
  with `LLV_ELEVENLABS_STT_MODEL`).

Your API key stays on the server for batch requests; for live mode the server
mints a short-lived single-use token and only that token reaches the browser.

**Privacy:** audio is streamed/uploaded to ElevenLabs.

### Soniox

The other live, streaming backend. Soniox streams sub-word tokens as you speak,
so the tail of a sentence keeps rewriting itself in the input until the provider
marks the utterance finished.

**Requirements:** a Soniox API key.

**Key location** (read at request time, env first):

1. Environment variable `SONIOX_API_KEY`, or
2. File `~/.config/delegatus/soniox-api-key` (the key as the file's only
   contents), which **Settings → Keys** writes.

**Setup:**

```bash
echo 'YOUR_SONIOX_KEY' > ~/.config/delegatus/soniox-api-key
echo soniox > ~/.config/delegatus/transcribe-backend
```

How it works:

- **Live streaming:** on each dictation start the client asks the server for a
  credential, and the server mints a *temporary API key*
  (`https://api.soniox.com/v1/auth/temporary-api-key`, `usage_type:
  transcribe_websocket`, single-use, minutes-long expiry). The browser opens a
  WebSocket to `wss://stt-rt.soniox.com/transcribe-websocket`, sends one JSON
  start request (model `stt-rt-v5`, `audio_format: pcm_s16le`, the context's
  sample rate, endpoint detection on) carrying that temporary key, then streams
  raw PCM as binary frames. Answers arrive as `tokens[]` with `is_final`; the
  final tokens of an utterance are followed by an `<end>` token, which is where
  a segment is committed to the draft. Timed final identities suppress replayed
  segments while preserving intentional repeated speech. An empty text frame
  ends input; the client keeps listening through `finished` under one deadline.
- **Batch fallback:** a token or connection deadline, or a dropped live socket,
  keeps capturing into the bounded buffer until Stop. Audio after the last
  committed segment is uploaded once. The recording goes
  through the async REST API — upload to `https://api.soniox.com/v1/files`,
  create a transcription (model `stt-async-v5`, overridable with
  `LLV_SONIOX_STT_MODEL`), poll until it completes, read the transcript. Both
  the uploaded file and the transcription are deleted afterwards.

Your API key stays on the server: batch requests are made server-side, and live
mode hands the browser only the temporary key, never the account key.

**Privacy:** audio is streamed/uploaded to Soniox.

### OpenAI

Live, streaming transcription with `gpt-live-transcribe`, chosen for dictation
on the OpenAI services page once an OpenAI key is saved
([design](design/openai-key-services.md)).

How it works:

- **Live streaming:** on each dictation start the server mints a client secret
  (`POST https://api.openai.com/v1/realtime/client_secrets`, 120-second expiry)
  for a session of `type: "transcription"`: model `gpt-live-transcribe`,
  languages Ukrainian, Russian and English, `delay: "low"`, input
  `audio/pcm` at 24 kHz and no server VAD (the model has none). The browser
  opens a WebSocket to `wss://api.openai.com/v1/realtime?intent=transcription`
  with the subprotocols `realtime` and `openai-insecure-api-key.<client secret>`,
  restates that session with `session.update`, and sends the PCM it captured
  since the press, then the live audio, as `input_audio_buffer.append` events,
  resampled from the capture rate to 24 kHz. The browser decides where a turn
  ends: 700 ms of quiet after speech, ten seconds with no speech, or thirty
  seconds without a pause. It sends `input_audio_buffer.commit` there, once at
  least 100 ms of 24 kHz audio has been sent; a shorter tail at Stop is padded
  with silence to that minimum.
  `conversation.item.input_audio_transcription.delta` events update the words
  shown on the input while you speak; the turn's `…completed` transcript
  replaces them and enters the draft. Completed turns are matched to commits
  by `item_id` and enter the draft in the order they were spoken, each once.
- **Reconnect and fallback:** an error event, a failed item, a refused commit
  of speech, a close or a stall replaces the socket on the same 90-second
  budget as Soniox, with a new client secret; the new socket receives the audio
  after the last confirmed turn. A socket that keeps answering but leaves a
  committed turn untranscribed for 15 seconds counts as stalled. When the budget is spent, or no secret can be minted at the press, the
  audio goes through the batch route (`gpt-transcribe`).

A WebSocket replaces the earlier WebRTC transport because WebRTC sends only the
live microphone track and could not send the audio captured before the client
secret arrived, so every OpenAI dictation had fallen back to batch.

Your API key stays on the server: it mints the client secret, and the browser
receives only that secret.

**Privacy:** audio is streamed/uploaded to OpenAI.

## Read-aloud (text-to-speech)

The speaker button on an assistant answer reads it out. Its provider is chosen
the same way, one selector over:

1. **Environment variable `LLV_TTS_BACKEND`** — accepts `openai`, `elevenlabs`,
   `soniox`, or `fishaudio`. When set it wins and locks the in-app picker.
2. **Override file `~/.config/delegatus/tts-backend`**, written by that
   picker or by hand.
3. **Default: `openai`.**

OpenAI, ElevenLabs and Soniox share their key files with transcription, so a Soniox
key set up above needs nothing more:

```bash
echo 'YOUR_SONIOX_KEY' > ~/.config/delegatus/soniox-api-key
echo soniox > ~/.config/delegatus/tts-backend
```

The server posts the answer text to `https://tts-rt.soniox.com/tts` (model
`tts-rt-v2`, voice `Adrian`, language `en`, 24 kHz PCM) and streams the audio
back to the browser; the key never leaves the server. Model, voice and language
follow the same per-provider override pattern as the other backends —
`LLV_TTS_SONIOX_MODEL` / `LLV_TTS_SONIOX_VOICE` / `LLV_TTS_SONIOX_LANGUAGE`, or
the files `tts-model-soniox`, `tts-voice-soniox`, `tts-language-soniox`. The
language is the language of the text being read; Soniox requires it on every
request, so set it if your agents answer in something other than English.

ElevenLabs reads `ELEVENLABS_API_KEY` or `elevenlabs-api-key` from the
same config folder. It uses `eleven_v4_turbo` and streams 24 kHz PCM through
`/v1/text-to-speech/{voice_id}/stream?output_format=pcm_24000`.

The existing read-aloud menu contains a **Voice** group under the selected
provider. Filter its own voice list by name or id, choose a row, or type an id
and press Enter. OpenAI accepts a typed voice name. Each choice is saved in
`tts-voice-<provider>` and applies to the next read, including after a restart.
`LLV_TTS_<PROVIDER>_VOICE` overrides that file and locks the voice controls.
ElevenLabs includes account-generated voices; Fish lists owned voices and
resolves a saved public id; Soniox lists shared voices for its configured model
and cloned voices. A failed list offers Retry while manual entry remains
available. An unknown voice produces a visible error; no substitute is chosen.
One provider serves every message, with no message-language routing.

Without a readable key the button reports text-to-speech as unavailable and
names the file to drop the key into — the same degradation as the other
providers.

Fish Audio reads `FISH_AUDIO_API_KEY` or `fishaudio-api-key` in the same config
folder; **Settings → Keys** writes the file. Select it in the read-aloud right-click menu, which also offers
**S2.1 Pro Free** (the default, free through 30 November 2026) and **S2.1 Pro**
(paid). The model is saved in `tts-model-fishaudio`; `LLV_TTS_FISHAUDIO_MODEL`
overrides and locks it. `LLV_TTS_FISHAUDIO_VOICE` or `tts-voice-fishaudio` can
set a reference voice; otherwise Fish uses its default voice. The server calls
`https://api.fish.audio/v1/tts` with streamed 24 kHz PCM. Fish detects the
language automatically. It returns no timestamps on this endpoint, so the
client estimates word positions from the audio duration.

The free model is refused locally from 1 December 2026 UTC and never switched
to the paid model automatically. Provider refusals also point to the paid
choice. Free requests may be used by Fish Audio to improve its models. Paid
synthesis costs $15 per million UTF-8 bytes: a Cyrillic letter uses two bytes.
The [research record](design/fish-audio-tts.md) links the official sources and
lists the transport and voice quality checks still awaiting a key.

### Long answers, replay, and following along

OpenAI answers are split client-side into chunks of roughly 400–800 characters on
paragraph and sentence boundaries, and a word is never cut. (What reaches the
splitter is the spoken text, which has already had code blocks, inline code,
tables and `http(s)://…` runs stripped out of it.) Two chunks are synthesized at
a time — the route admits three syntheses at once, so a slot is left for another
card — and playback starts as soon as the FIRST chunk is ready, while the rest
are still being made. Chunks play back to back on two alternating audio
elements, so the joins are inaudible.

ElevenLabs, Soniox and Fish stream PCM through Web Audio. The first sentence
is requested separately; later requests contain up to three sentences. Audio
starts before the first response finishes. A message past 20,000 characters
shows an alert before synthesis.

Chunks are cached per provider/model/voice/chunk text, so:

- **Replay** — once an answer has been read to the END, and while all of its
  chunks are still cached, the speaker button becomes a replay control that
  replays at no cost. Any other state — stopped part-way, or evicted since — is
  a new synthesis, with its billing shown in the control and menu. The cache
  holds one whole message at the length ceiling (~22 MB of audio at the worst case), so a replay of the answer just
  read is free.
- **Karaoke** — while a message is being read, the word being spoken is
  highlighted in the rendered answer. The highlight uses the CSS Custom
  Highlight API over the markdown already on screen: nothing is re-parsed or
  rewritten, and selecting text still works. ElevenLabs and Fish estimate word
  positions from the streamed audio duration. Soniox highlights its sentence
  batch. OpenAI interpolates inside its MP3 chunk and snaps to word boundaries.
- **Click-to-seek** — while an answer is playing, clicking anywhere in its text
  jumps the audio there: exactly with an alignment, proportionally without one.
  Clicking in a part that has not been synthesized yet queues that chunk next
  and starts from it. Selecting text, or clicking a link or a copy chip inside
  the message, never seeks.

Stop still halts the whole sequence, and only one answer plays at a time across
the whole board.

## Troubleshooting

| Symptom (message in the UI)                              | Cause                                                            | Fix                                                                 |
| -------------------------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------- |
| "no microphone access"                                   | Browser denied microphone permission.                           | Grant mic permission for the site and retry.                        |
| "Final words were not received…"                         | The live drain deadline expired or batch recovery failed.      | Review the preserved draft and inspect the server diagnostics.      |
| "Dictation stopped: the audio buffer filled…"             | Uncommitted audio reached the bounded recovery limit.          | Review the recovered text and start another dictation to continue.  |
| "silence — nothing recognized"                           | Recording contained no recognisable speech.                     | Speak up / check the mic; the input-level meter should move.        |
| "audio too large (16 MB limit)"                          | Upload exceeded the 16 MB cap.                                  | Record a shorter clip; the one-hour auto-stop and the byte limit apply independently. |
| Error mentioning `scripts/setup-whisper.sh`              | Local backend selected but the whisper venv/Python is missing.  | Run `scripts/setup-whisper.sh`.                                     |
| "faster-whisper missing…"                                | The venv exists but `faster-whisper` is not installed in it.    | Re-run `scripts/setup-whisper.sh`.                                  |
| `open() got an unexpected keyword argument 'metadata_errors'` | faster-whisper 1.2.1 passes an argument removed in PyAV 19. | Re-run `scripts/setup-whisper.sh` to install the committed pins, including PyAV 18.1.0, and pass the transcription smoke step. |
| "no Codex ChatGPT token (~/.codex/auth.json)…"           | ChatGPT backend selected but no Codex login found.              | Log in with Codex, then retry.                                      |
| "ChatGPT token expired…"                                 | The stored Codex token is stale.                                | Open Codex so it refreshes the token, then retry.                   |
| "no ElevenLabs key…"                                     | ElevenLabs backend selected but no key found.                   | Add it in Settings → Keys, or set `ELEVENLABS_API_KEY`.             |
| "missing Soniox key…"                                    | Soniox backend selected but no key found.                       | Add it in Settings → Keys, or set `SONIOX_API_KEY`.                 |
| "Soniox token: HTTP 401"                                 | The key was rejected when minting the temporary key.            | Check the key; live mode stays off and dictation falls back to batch. |
| "live transcription is only available with the elevenlabs or soniox backend" | Live token requested while another backend is active. | Expected — the client falls back to batch automatically.            |
| "OpenAI live transcription unavailable"                  | The client secret could not be minted (key rejected, network).  | Dictation records and transcribes through batch; check the key in Settings → Keys. |

The batch HTTP API returns provider errors such as `ElevenLabs STT: HTTP 401 …`
and `Soniox STT: upload: HTTP 402 …`. The composer reports a missing tail on a
failed recovery and preserves the confirmed draft. The server's bounded
[diagnostic records](design/dictation-recovery.md) distinguish token, connection,
drain and batch outcomes without retaining audio or recognized text.
