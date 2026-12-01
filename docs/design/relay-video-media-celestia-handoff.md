# Relay video media: handoff to the Celestia seat

Status: open on the Celestia side. Delegatus accepts video originals once the
service offers `relay_media_video` (`src/lib/externalRelay/mediaInput.md`,
"Negotiated video originals"). Celestia paths and lines below are read at
Celestia `main` 66033c9f4e.

## What the records show

On 2026-12-01 a media-downloader bot posted two videos in a group served by the
Delegatus relay bot: `m_8679a571f8063353607bf591` (sent 15:39:20 UTC, 17:39
Kyiv) and `m_27530832b03b204036320568` (sent 15:41:26 UTC). A photo in the same
chat, `m_6c8da8f51d7cde043fffc834`, is the control case.

Delegatus stores every claimed request with its answer under the external-relay
answers directory. These answers are the evidence, named by their numeric
prefix:

| Answer | Claimed (UTC) | Negotiated media features | Video messages in `input.conversation` | Photo control |
|---|---|---|---|---|
| `1796139589825_*` | 15:39:47 | `relay_media_in`, `relay_history_media`, `relay_media_any_document` | `m_8679…` at index 38, keys `author`, `id`, `reply_to`, `sent_at`, `text`; no `media` | index 11, `media: [{kind: photo, availability: ready, mime_type: image/jpeg}]` |
| `1796139713907_*` | 15:41:51 | same | `m_8679…` at 35 and `m_2753…` at 38, both without `media` | index 8, same ready photo |
| `1796139770016_*` and the five later answers up to `1796141497570_*` | 15:42 to 16:11 | same | both videos without `media` | ready photo |

In `1796139589825_*` the trigger (the last message, equal to `respond_to`) has
`reply_to: m_8679a571f8063353607bf591`, so the video was the trigger's direct
parent, an anchor. An anchor descriptor is not subject to the history photo
filter, and before this change Delegatus refused a claim whose anchor carried
an unknown kind (`src/lib/externalRelay/protocol.ts` at e746be1410 keeps
anchor media unparsed, and the request schema then rejects it). The claim was
admitted, so Celestia sent no
descriptor at all for the video. That answer's only tool call is `get_media`
(status `ok`) between 15:39:49 and 15:41:14 UTC. The answer record keeps only the
call status; the agent reported `media_type: video`, `selected_frames: []`,
"Video frames unavailable: frame extraction failed", and no original or
download ref.

## Where the video is dropped in Celestia

1. Claim input,
   `apps/backend/application/usecase/clones/relay_media_input.py`:
   - :233-253 read `rich_media_json` and keep only `kind == "photo"` and
     `kind == "document"`; a `video` item is skipped.
   - :256-268, the fallback without rich media, looks only at `photo_id` and
     `document_id`.
   - :270-275 skip every non-photo history source, so even a video modelled as
     a document would not reach history.
   - :339-342 mark any type outside `IMAGE_MIMES` or `DOCUMENT_MIMES`
     `unsupported_type`; :349 adds `mime_type` only for document types.
2. The wire schema, `apps/backend/api/schemas/relay_v1.json` :2910-2927
   (`$defs/InputMedia`), allows `kind` to be only `photo` or `document`.
3. The `get_media` original walk, same `relay_media_input.py` :500-503, returns
   every non-`image/*` `BinaryContent` unchanged, so a video original never
   becomes a downloadable descriptor in the tool output.

## Why frame extraction failed is not visible from Delegatus

Delegatus receives only the text of the hint. The hint comes from
`apps/backend/ai_agent/services/history_media.py:39-55`: "frame extraction
failed" is the default reason, used when the error is neither
`ResourceFloodedError` nor a `VideoFrameExtractionError` with code
`unusable_video` or `extractor_transient`. That leaves three candidates:

- the extractor answered `extractor_failed`, logged with its `error_code` at
  `apps/backend/infrastructure/nats/media_processor.py:451-455`
  ("Video frames unavailable", `error_code=…`);
- the extractor answered "file is too big" or "too large",
  `media_processor.py:457-459`, which logs "Video too large for analysis,
  skipping frames" and returns no frames without an error;
- another extractor error, raised at `media_processor.py:460-463`.

`apps/backend/ai_agent/agent/tools/media.py:289-292` logs only `error_type`,
so look at the `media_processor.py` lines for the `get_media` call on
`m_8679a571f8063353607bf591` between 15:39:49 and 15:41:14 UTC (17:39 to 17:41
Kyiv). The 20 MiB Bot API download ceiling is suspected: a downloader bot's
YouTube video is often larger, and that case gives exactly the second branch.
Celestia's history-media lane for files up to 2 GB (their lane 4943a905) is
the related work. A video above 20 MiB still reaches Delegatus as
`availability: too_large` with no file, which the agent now sees named.

## Expected contract (`relay_media_video`)

- Pairing: the service lists `relay_media_video` in its descriptor `features`
  beside `relay_media_in`. Delegatus claims it only when both are offered
  (`src/lib/externalRelay/poller.ts`, `relayClaimCapabilities`), and the
  request's negotiated `features` must contain it.
- Descriptor: `$defs/InputMedia` gains `kind: "video"`. A ready video carries
  `ref`, `availability: "ready"`, a `video/*` `mime_type`, `byte_size` up to
  20 971 520 and `expires_at`. A document with a `video/*` type is accepted too.
- Placement: the `media` array of the trigger and its direct parent, and of
  history messages when `relay_history_media` is also negotiated. The existing
  limits hold: ten descriptors and 200 MiB per request.
- Refusals stay on the message: `too_large`, `unsupported_type`, `missing` or
  `protected` with no `expires_at`. Delegatus shows that reason to the agent.
- Download: `GET /requests/{id}/media/{ref}` under the request lease, answered
  with the descriptor's `mime_type` and exact byte length, as for photos.
- `get_media`: for a video message the tool output's `media` array carries the
  same video descriptor, so Delegatus downloads it and tells the agent its
  local path. Frames, when extracted, keep their current form.
