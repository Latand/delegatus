# Inbound album budgets

The client accepts ten declared media descriptors on a message and ten across
`request.input`, including admitted history photos. Repeated descriptors
still count toward the declared limit. Distinct refs count toward the byte
budget. An eleventh declared descriptor retains `too_large` (413) at media validation.
The negotiated message schema also refuses it. MIME checks,
lease authorization, expiration and cleanup retain their existing rules.

| Budget | Before | After | Reason |
|---|---|---|---|
| Message descriptors | 4 | 10 | A complete photo album fits one message. |
| Declared request descriptors | 4 | 10 | The whole album fits the request. Downloads remain sequential and distinct refs download once. |
| Read-tool media refs | shared with declared media | 10 per request | A full album leaves room for avatars and other tool images. |
| Original bytes per file | 20 MiB | 20 MiB | Keeps existing document support and covers a Telegram photo. |
| Distinct original bytes per request | 200 MiB | 200 MiB | Covers ten files at the 20 MiB file ceiling. Metadata, response lengths and streamed bytes enforce the same constants. |
| Download deadline | min(30 seconds, remaining lease, ref lifetime) | unchanged | All transfers share the existing request deadline. |
| Image decode | 20 million pixels, 3 seconds per decode | unchanged | Originals are validated one at a time. Claude preview decoding uses the same limits. |
| Claude image bytes | original, up to 20 MiB | at most 1 MiB per image | Small images at most 1568 pixels on either side stay byte-identical; larger images become JPEG previews at 1568 pixels, quality 80, falling back to 768 pixels, quality 70 when needed. |
| Claude text block | no separate cap | shares the frame's remaining bytes | The full frame counts UTF-8, JSON escaping, wrappers and actual preview bytes together. Valid claim context can exceed 1 MiB after a second JSON encoding. |
| Claude native input frame | no separate cap | 32 MiB serialized JSON | A 1 MiB claim can expand sevenfold when the prompt escapes `<` and the JSONL frame escapes those backslashes. Ten 1 MiB previews add about 13.34 MiB of base64; 32 MiB covers both with room for framing. The frame guard retains headroom for CLI-added context within the engine request limit. |
| Codex native input | local original paths | unchanged, up to ten paths / 200 MiB originals | No inline image copy is added by the relay. Even base64 expansion of all originals is under 267 MiB. |
| Extracted document text | 16000 scalars each / 32000 total | unchanged | Album support adds images without expanding text context. |
| Outbound answer attachments | 4 / 64 MiB | unchanged | The outbound protocol is independent of inbound message media. |
| Image-generation seed selection | 4 refs | 10 refs | Both image tools accept ready inbound images and successfully downloaded read-tool images from this request, following the service's advertised seed schema. |

Downloads stream to private files, and JSONL encoding streams to a private
file. The client never holds an album of original byte buffers in memory.
Claude previews decode sequentially, retain at most one encoded preview at a
time, and use the existing pixel ceiling. Original paths remain available to
tools and Codex; preview conversion does not replace source files. Disk use
for originals is bounded by 200 MiB and the Claude spool by 32 MiB. Cancellation
or lost authorization removes the incomplete spool; run cleanup removes all
originals and the spool. No latency or throughput improvement is claimed.

The producer/consumer chain is claim parsing (`protocol.ts`) → final projection
validation (`mediaInputValidation.ts`) → streamed download (`mediaInput.ts`)
→ `runner.ts`. Restricted Codex passes original paths to `runEphemeralAgent`;
restricted Claude passes the bounded stream-JSON file. Owner runs receive
original paths in their existing inbound context for tool reads. Claim polling
and tool loops share the same validation module. Capabilities absent from a
claim still strip additive media, and compact/legacy requests stay unchanged.
Existing immutable service fixtures describe their pinned protocol revisions;
the album regression extends the real `richRequest`/`requestSchema` builders
in `runner.test.ts`, exercises both native inputs, checks all ten downloads
and observes an answered completion and original cleanup. `mediaInput.test.ts`
covers count/byte refusal, valid escaped real-builder context with one or ten
photos, a near-limit claim containing `<` with ten substantial JPEGs, the exact
200 MiB download boundary and fresh-process reset. The native
writer accepts exactly 32 MiB, refuses one extra byte and removes the partial
spool in two fresh processes.

External limits checked on 2026-10-31:

- [Telegram Bot API](https://core.telegram.org/bots/api#sendphoto): 10 MB per uploaded photo; [albums](https://core.telegram.org/bots/api#sendmediagroup) contain 2–10 items.
- [Claude API request limits](https://platform.claude.com/docs/en/api/overview#request-size-limits): 128 MB for Messages. [Claude vision](https://platform.claude.com/docs/en/build-with-claude/vision): 10 MB base64 per image directly, 5 MB on Bedrock; at least 100 images per API request. The relay's new turn stays below those byte and count limits, leaving room for the CLI envelope and prior context. The CLI still owns context management; this budget cannot guarantee arbitrary accumulated history will fit.
- [OpenAI vision](https://developers.openai.com/api/docs/guides/images-vision): 512 MB payload and 1500 images per request. Ten originals, even base64-encoded, fit those transport limits; model context limits still apply.


Owner service-tool answers use the same request collector, downloader, validator
and preview encoder as the hosted loop. MCP returns image blocks beside metadata,
without structured content when images are present. Each result maps refs to the
zero-based image block index in media_images. Each answer allows ten images
and at most 14 MiB serialized, each preview at most 1 MiB. When an answer
reaches ten previews, MCP explains each omission in that answer's notes.
This leaves seed eligibility and later previews unchanged. The request-local cache
holds at most ten encoded previews (10 MiB before base64, about 13.34 MiB
after encoding) and is cleared on disposal. When a native turn replays an album,
tool images reserve space in the ten previews. The first inbound images fill the
remaining places. All eligible originals remain available as seeds.

Read tools can supply ten distinct ready image refs across all rounds.
Each well-formed ready image ref takes a place even if it expires in the queue
or exceeds the local file limit. Reusing an inbound or previously returned ref
costs no additional place. A fresh ref for the same image takes another place.
Negotiated video originals leave the image allowance intact. Declared and
returned originals share the 200 MiB byte budget. A failed download keeps
its place and reserved bytes.
Each result limits downloads and individual notes to the first ten candidates
and reports excess candidates by count. Ready photo refs beyond that cutoff
still take a place. A later result can download them without a second charge.
The service signals a count refusal with `availability: "missing"` and
`reason: "request_image_limit"`. A size refusal uses `availability: "too_large"`.
Neither descriptor has a ref or uses a place. A missing image without a reason
on an older service stays unavailable. When a cached preview expires, MCP
omits that image and updates only its note, preserving other refusal reasons.

Downloads end after the earliest of 30 seconds, lease deadline and ref
expiry. Invalid, unavailable and unsupported media retain bounded cause text.
Small JPEG/PNG originals remain byte-identical; the pixel/decoder limits above
apply to every image. The collector is request-local and clears files and caches
on completion, cancellation or revocation. Recovery owns its scratch through the
existing run ledger. Originals use private directories and files (0700/0600).
The production stdio proxy preserves these image blocks and bounded refusal
notes. It reads at most 14 MiB plus 1 KiB of JSON-RPC framing, checks the same
count/preview byte limits, and performs no additional download or image decode.
A late image refusal retains whether an action was sent and warns against
repeating actions whose outcome may already have taken effect.


The service seat's contract statement, received 2026-11-14, confirms that photo
and current-participant avatar refs are valid seeds on the two mirrored image
tools, including edit_canvas. Downloadable video-frame refs are viewable but
cannot be image seeds. It also confirms re-uploading downloaded originals through
the existing attachment PUT and answer attachment_id contract. These photo/frame
and re-upload facts rely on that statement where the older fixtures have no copy;
no production calls were made. The avatar seed fixture mirrors the advertised
1–10 unique refs and both negotiation features. The client uses the shared
200 MiB request budget. No additional wire field or unresolved client contract
question remains. Native service-agent support belongs to the paired service;
production photo acceptance belongs to the release owner after merge/deploy.

relay_answer accepts exactly one path or media_ref per attachment. A ref resolves
only to an unexpired original successfully downloaded in this request, with
identity, size and digest rechecked in the existing attachment worker. It grants
no scratch directory access. The same four-item, 64 MiB answer, 20 MiB file and
8 MiB photo limits, upload validation, replacement and late-answer custody apply.
Previews never replace attachment originals. In code mode, emit MCP image blocks
with image(block), preserving the text metadata separately.

Native relay calls protect their server-resolved transcript and its directory
before returning media (0600/0700), allowing at most three seconds for its first
file to appear and rejecting missing, linked or changed context.
Native engine context is the persistence exception: images may stay in Claude
session artifacts or Codex rollouts for continuation. Deleting context removes
its owned artifacts. Journal projections, answer history, catalog titles and
search text exclude pixels and media refs; they leave native context intact.

## Negotiated history photos

Owner and group claims advertise `relay_history_media` only when the service
also offers `relay_media_in`. Both features must be negotiated on the request.
Guest history photos retain their existing admission rule. Documents on history
messages need their own feature (next section); trigger and direct-parent
documents keep their existing validation and extraction rules. The wire fields
and pinned fixtures are unchanged.

Admission validates the complete request before downloading. Each invalid
historical descriptor is dropped separately with a diagnostic containing only
request id, item index and count. Conflicting history copies cannot replace an
anchor descriptor. Invalid trigger/direct-parent media and more than ten admitted
descriptors still refuse the request. Downloads prioritize the trigger, its direct
parent, then other photos newest first. Each admitted descriptor remains on its
own conversation item. Text markers and saved descriptions remain visible even
when no fetchable reference was admitted.

JPEG/PNG originals retain the 20 MiB file limit, 20 megapixel decode limit and
request/lease/ref deadlines. Downloads use the existing authenticated
`GET /api/relay/v1/requests/{id}/media/{ref}` path under the lease. The total
original-byte budget is 200 MiB. Tool authority still comes from requester flags,
the triggering author and the service tool index. Cloud's text-only transport
hands negotiated photo requests back to the service before any download.

For thread continuations, the reserved conversation's `seen` message ids filter
both original downloads and inbound model attachments. Already-seen references
are excluded even if repeated on a new item in the same request. Later tool
rounds in that session do not attach the inbound images again. Full request
validation still precedes filtering. A reset or compaction that clears `seen`
permits one fresh delivery of the history. Guest media does not use this filter;
guest session isolation is owned by the separate guest-session change.

`historyMedia.test.ts` drives parser and real runner paths with synthetic media,
including owner/group/guest, native Claude/Codex, explicit Cloud handoff,
individual descriptor drops, negotiation absence, overflow and failed downloads.
Its consecutive-thread tests count real HTTP downloads and inspect delivered
prompts before and after a real conversation reset.

## Negotiated history documents

`relay_history_documents` is claimed whenever the service offers it together
with `relay_media_in`. A request carries history
documents only when its features name it and history media applies: guest
delivery, or `relay_history_media` in the request's features. A non-guest
request without `relay_history_media` gets no history documents. Such a
document keeps the anchor descriptor shape on its own history message. An
oversized or refused one stays there as `too_large` or `unsupported_type`; a
structurally malformed one is dropped with the index-only diagnostic above. A
`documents[]` extraction may then name a history message that carries that ref
as a document. An extraction for a dropped history item, or for a history
message missing from the claim, is dropped with the same diagnostic, so one bad
history item never refuses the claim. Anchor items stay fail-closed. Without
the feature, history documents are dropped as before, and a history
extraction still refuses the claim.

An extraction is admitted only while its document is. Parsing removes the
`documents[]` rows of every ref whose availability is not `ready`, on every
turn, whether or not the conversation has already seen the message. A ready
document refused after download loses its row too, and because a seen message is
not fetched again, the conversation record keeps that refusal
(`withheldDocuments`, at most 200, keyed by message id, filename, type and size
because refs are addressed under one lease). It is saved before the turn is
delivered. A later fetch, after a reset or compaction, decides again.

Limits are shared with photos: ten descriptors per message, 200 MiB of
originals per request, 20 MiB per file, and 16000/32000 extracted characters.
With history documents the request-wide count is 40 unique refs
(`MAX_REQUEST_MEDIA_REFS`); without them it stays ten over every listed item.
A restricted run receives at most ten native images in admitted order; any
further ready image is listed with `readable: false` and reason `image_limit`
and is not downloaded. No `media_overflow` field is used. A history document
past the service's text budget has a descriptor and no `documents[]` entry; it
is admitted like any document without extraction.

Under `relay_media_any_document`, an opaque document (a type outside the
validated JPEG, PNG, PDF, text, Markdown, CSV and JSON allowlist, and no
negotiated video) may download as its own base type or as
`application/octet-stream`, which is how the service serves it. Its bytes are
never parsed and its listed `mime_type` stays the descriptor's. Every other
item keeps the exact type match.

Only a local owner run opens a local path. In a restricted or Cloud run, a
ready document that is neither a JPEG/PNG image nor covered by non-empty
`complete` or `truncated` extracted text is not downloaded and is listed with
`readable: false` and reason `no_file_access`. A local owner turn that
downloaded a trigger or parent document original gets no `get_media`
instruction for that message.

## Negotiated video originals

`relay_media_video` is claimed only when the paired service's descriptor offers
it together with `relay_media_in`. On a request that negotiates it, a
`kind: "video"` descriptor (or a document with a `video/*` type) is admitted on
the trigger, its direct parent and, with `relay_history_media`, on history
messages. A ready video downloads through the same lease-bound
`GET /requests/{id}/media/{ref}` path, file limit (20 MiB; see Large media below), request budget
(ten descriptors, 200 MiB) and deadlines as a photo, and `<inbound_media>` lists
it with its `local_path` (`.mp4`, `.mov`, `.webm` and similar by type). It is
never an image seed. ffprobe checks each downloaded video; bytes that are not a
video are named as an ordinary file. A restricted run (Claude, or ephemeral
Codex) then receives up to twelve key frames of it as extra native images,
within the ten-image input limit shared with photos, and a note with their
timestamps and a transcript from the local faster-whisper helper, bounded by
the request deadline less the answer reserve (`digestInboundVideos`). An owner
Codex session reads the video by its `local_path`: a GPT-6.3 Astra session with
the Video Understanding app watches it itself, and any other session gets its
digest from the Codex host (`src/lib/videoInput.ts`). An oversized, unsupported or refused video stays
on its message with that availability, and `<inbound_media>` names the reason
(`readable: false`). A history video that fails structural checks is dropped
like a history photo. A `get_media` result that returns a negotiated video
descriptor downloads it the same way and tells the agent its local path in the
result's media notes; refusals there name their reason too.

Without the feature nothing changes: a history video is dropped with the
index-only diagnostic, a video kind on an anchor refuses the claim as a
contract violation, and a `video/*` document stays `unsupported_type`.
`videoMedia.test.ts` builds these cases from the shape of recorded owner claims.
The service side of this contract, with the recorded claims that showed Celestia
sending no video descriptor, is in
`docs/design/relay-video-media-celestia-handoff.md`.

### Large media

`relay_media_large` is claimed only when the service offers it together with
`relay_media_in` and `relay_media_video`. It lifts the ceiling for video
originals, anchors, parents and history alike, from the Bot API's 20 MiB to the
large-media ceiling of the owner media fetch (`MAX_LARGE_MEDIA_FILE_BYTES`,
2 GiB, the same constant as `OWNER_MEDIA_LIMIT` in `ownerMedia.ts`; see
`docs/design/relay-media-fetch.md` §4). Photos and documents keep 20 MiB. The
request budget grows by one large-media ceiling for video only. All other
originals together remain capped at 200 MiB across inbound and tool results. The file still comes from the
lease-bound `GET /requests/{id}/media/{ref}`, which then answers with the
owner media fetch's transfer contract: the service reads files above 20 MB
through TDLib, and while it prepares one it answers
`202 {"status":"preparing","retry_after_s":n}` (n from 1 to 30). Delegatus
waits as told and asks again under the same lease and descriptor expiry.

A large transfer may use the request's own deadline less a 60-second answer
reserve, where every other download has 30 seconds; a ref that expires sooner
cuts the timer to its expiry. A `202` outside the strict preparing shape is
malformed and ends the request, as does a lease lost while Delegatus waits.

Before a file above 20 MiB, Delegatus reserves the file's declared size in the
owner media fetch's per-filesystem disk budget (`diskBudget.ts`, one budget per
`st_dev` shared by both): the probe passes only when free space covers the file,
the 2 GiB reserve and every reservation other relay requests and owner media
jobs already hold, with no await between that test and the debit. The
reservation is released when the file is written or removed. A large video that
runs out of time (`download_deadline`), whose ref expires during the wait
(`media_unavailable`), or that finds no space in the probe or a full disk
(`ENOSPC`) during the write (`insufficient_space`) stays on its message, and
`<inbound_media>` names that reason; the request continues. Without
`relay_media_large`, a `202` answer is malformed and a ready video above
20 MiB is refused as before.

The owner media fetch (`relay_owner_history` `action: "media"`) is not used for
request media: it addresses a group by its chat id and a stored Telegram
message id under owner-tools authority, while request media is addressed by
opaque refs under the claim's lease and also covers private chats.
