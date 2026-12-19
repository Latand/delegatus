# Relay inbound documents

## Requirement

On 2026-12-07 at 09:58 UTC the owner sent a verified owner relay from a group
chat served by the paired service (Celestia). In it, the owner asked Delegatus
to integrate document handling from the chat. Source: this lane's pinned task,
from that verified owner relay. The relay agent added this context:

- Documents attached to chat messages reach the relay agent like inbound
  photos, with a readable ref and a local path. This includes images sent as
  files, PDFs and text files.
- This applies to the current message, the replied-to message and recent
  messages.
- Sizes and types are bounded.
- Any part that belongs to the service is named and coordinated with its seat.

The incident behind the request is summarised here. A participant sent a PNG
as a Telegram document (`image/png`, 56,470 bytes). The relay context had only
the text marker `[Document attached; filename=…; mime_type=image/png;
byte_size=56470]`, so the agent answered that the picture never reached it. In
the same run, a photo sent as a photo did arrive in `<inbound_media>`.

**Verdict.** The document is lost on both sides. The service sends no
descriptor for a document on a history message. Delegatus would also drop such
a descriptor. The fix needs a new negotiated feature, `relay_history_documents`,
on both sides. This document also covers three defects on the Delegatus side
that the investigation found. They also affect documents on the trigger and
its parent, which work today only in part.

Here **R** means `src/lib/externalRelay`. Delegatus lines are read at `main`
a9d5ad59. Celestia lines are read at its `main` a6a09eb82d
(2026-12-07 04:52 UTC). The production deployment's Celestia revision was not
read. The incident claims match the behaviour of that revision.

## 1. Where the document was lost

### 1.1 The recorded claims

Delegatus stores each claimed request with `input` exactly as the service sent
it. Only requester codes and media refs are redacted
(`R/answers.ts:75`, `R/runner.ts:337`). Two stored claims contain the document
message:

| Run | Request (record prefix, request id prefix) | Claimed (UTC) | Requester and route | Negotiated media features | Position of the document message | `media` on it | Photo control |
|---|---|---|---|---|---|---|---|
| A, the failing request | `1796637423598_*`, `e2fb0202…` | 09:57:01.9 | Member flags. Restricted Claude run, no tools. | `relay_media_in`, `relay_history_media`, `relay_media_any_document` | History, index 1 of 3 items. The trigger has no `reply_to`, `quote` or `external_reply_context`. | absent | none in the claim |
| B, the follow-up | `1796637485558_*`, `62d86b3e…` | 09:58:04.2 | Owner. Local owner run, Claude, 80 service tools, including `get_media`. | Same three features | History, index 28 of 40 items. The trigger replies to run A's answer. | absent | Index 11 has a `ready` `image/jpeg` photo descriptor |

- **Absence is established by the descriptor.** In both runs the document
  message carries the document marker and has no `media` key. The service
  appends that marker for every document, for reply-context consumers too
  (`apps/backend/application/usecase/clones/relay_answer_input.py`, about
  :395-410, as the Celestia seat confirmed). The marker alone therefore proves
  nothing either way. The raw `media` key does.
- **Run A is the failing request.** Its answer is the chat message the owner
  replied to in run B: the SHA-256 of run A's answer text equals that of run
  B's self-authored parent message, and that message replies to run A's
  trigger.
- **The document was not an anchor.** In neither request was it the trigger,
  the trigger's `reply_to` or a quoted message. It was a history ("recent")
  message in both claims.
- **No tool calls.** Neither run made a tool call.
- **Full request ids.** The publication privacy gate refuses UUID-shaped
  identifiers, so the full request ids went to the Delegatus seat outside
  this document. The record prefix and claim time identify each request in the
  service's logs.
- **Out of scope.** The requester key is the same in both runs and in the
  document's author. The service sent `is_owner: false` in run A and
  `is_owner: true` in run B, one minute apart in the same chat. That
  difference changed run A's route (restricted, no tools). It is unrelated to
  documents and was reported to the seat separately.

### 1.2 The service drops history documents

- `apps/backend/application/usecase/clones/relay_media_input.py:293-298`
  (`capture_media_candidates`): with history enabled, every source on a
  non-anchor message is skipped unless `source["kind"] == "photo"`. A Telegram
  document on a history message therefore never becomes a candidate.
- Same file, `:1038-1041`: `documents[]` (extracted text) is limited to
  `mandatory & visible`, which means the trigger and its direct parent.
- The descriptor (`apps/backend/api/controllers/relay_v1.py:538-542`) offers
  `relay_media_in`, `relay_media_any_document` and `relay_history_media`. No
  offer names history documents. This matches the 2026-11-15 agreement that
  made history media photos-only.

### 1.3 Delegatus would drop it too

- `R/mediaInputValidation.ts:47`, `historyMediaKind`, admits `photo` on
  history, plus `video` with `relay_media_video`. A history `document` fails
  this check.
- `R/protocol.ts:333-352` drops every history descriptor that fails
  `historyMediaKind`, with the index-only diagnostic
  `External relay history media dropped`.
- `R/mediaInputValidation.ts:96` refuses a non-anchor descriptor of any other
  kind. `:105` refuses a `documents[]` entry whose `message_id` is not an
  anchor, and that refusal fails the whole claim.

### 1.4 What already works: documents on anchors

On the trigger and its direct parent, both sides already carry documents. The
Celestia seat confirmed the service side on 2026-12-07 from its `main`
a6a09eb82d:

- `capture_media_candidates` takes `rich_media_json` `kind: "document"` or the
  metadata `document_id`.
- `candidate_metadata` (`relay_media_input.py:343-379`) builds the descriptor.
- The claim puts that descriptor into `conversation[].media[]`, and puts the
  extraction into `documents[]` (`:1038`).
- The original is fetched by `GET` on the media ref under the lease.

Delegatus accepts all of it on anchors today. Each link was checked at
a9d5ad59:

| Link | Delegatus code | Status |
|---|---|---|
| Kind `document` in the claim schema | `R/protocol.ts:101` (`photo`, `document`, `video`) | accepted |
| Anchor normalisation keeps refused items with their `availability` | `R/protocol.ts:307-317` → `normalizeInputMediaDescriptor` (`R/mediaInputValidation.ts:67-86`) | accepted |
| Descriptor checks | `R/mediaInputValidation.ts:49-64`: allowlist of JPEG, PNG, PDF, text/plain, Markdown, CSV and JSON (`:26`); any type with `relay_media_any_document` | accepted |
| `relay_media_any_document` negotiation | `R/poller.ts:499`, claimed when offered with `relay_media_in`. Both incident runs negotiated it. | negotiated |
| Up to 10 descriptors per message and per request | `R/protocol.ts:111`, `R/mediaInputValidation.ts:95`. The service shows up to 4 per message and returns the rest through `get_media`. | accepted |
| `documents[]` extraction | Admitted for anchor messages carrying that `document` ref, within 16,000 and 32,000 characters (`R/mediaInputValidation.ts:104-115`). Rendered in `<documents>` for restricted runs (`R/prompt.ts:69,117`) and for owner runs (`R/ownerRun.ts:261`). Dropped when the original fails validation (`R/runner.ts:1298-1303`). | accepted |
| Download | Lease-bound `GET /requests/{id}/media/{ref}` with exact length, type and content checks (`R/mediaInput.ts:307-344`) | accepted, except opaque types (§1.5) |
| Image sent as a document shown as an image | The listed type is the descriptor's base type (`R/mediaInput.ts:250-251`): native image block for restricted Claude (`:185-186`), `--image` for restricted Codex (`R/runner.ts:1473`, `src/lib/agent/ephemeral.ts:258`), `local_path` for owner runs, the same as photos | works |
| PDF, text and other documents | `local_path` in `<inbound_media>` for owner runs, plus the extraction | works on owner runs. Restricted runs: §1.6 |

The stored records show anchor documents in production. Of the 1,266 stored
answers from the last 30 days, 9 carry a document descriptor: one `text/csv`
and eight `video/mp4`.

### 1.5 Defect: opaque documents are refused at download

- The service's contract downloads non-allowlisted documents (Office files,
  archives and others) with `Content-Type: application/octet-stream`. Its
  descriptor keeps the reported type, for example `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`.
  Sources: `relay_media_input.py:870`, `relay_v1.py:1245`, and the service's
  fixture README section "Arbitrary document originals", together with its
  test `test_relay_any_document.py:115`.
- Delegatus requires the response type to equal the descriptor's base type
  (`R/mediaInput.ts:314`). It answers any other type with
  `unsupported_media_type`.
- Every Office document that reaches Delegatus is therefore listed as
  `readable: false`.
- The Delegatus test for the feature uses a fake service that echoes the
  descriptor's type (`R/mediaInput.test.ts:205`), so the mismatch was never
  exercised.
- The contract the seat relayed on 2026-10-20 named the descriptor but not the
  download's `Content-Type`.
- This conclusion comes from the code on both sides. No stored claim contains
  an Office descriptor.

### 1.6 Constraint: restricted runs have no file tools

- A member, group or guest run is a restricted ephemeral agent.
  - Claude runs with `--restricted --safe-mode --tools WebSearch|""`
    (`src/lib/agent/ephemeral.ts:219-222`).
  - Codex runs with the shell, `view_image` and apps disabled
    (`ephemeral.ts:259-288`).
- Neither agent can open a `local_path`.
- In these runs, document content reaches the model only in two ways: as a
  native image, or as the service's `documents[]` extraction (at most 16,000
  characters each and 32,000 in total).
- Today `<inbound_media>` still lists `local_path` for an Office document in
  such a run, and the agent cannot open it.
- "Readable by path" therefore applies to local owner runs. Section 6 states
  what each route can read.

### 1.7 The owner attachment marker covers anchors only

`ownerAttachmentInstructions` (`R/ownerRun.ts:77-92`) tells an owner run to
fetch a marked document with `get_media` when `<documents>` has no text for it.
It does this only for the trigger and its parent. Run B's document was a
history message, so no instruction was emitted.

When an anchor's original is already downloaded, the instruction still tells
the agent to fetch it. This is a redundant call, and it contradicts the
`local_path` in `<inbound_media>`.

## 2. Split of work

| Part | Owner | Why |
|---|---|---|
| Put history documents into the claim (descriptor and `documents[]` extraction), behind `relay_history_documents` | Celestia | Only the service reads Telegram. Delegatus never downloads from Telegram itself. |
| Offer `relay_history_documents` in the descriptor, and honour it only when claimed | Celestia | Feature negotiation is how both sides stay compatible with older versions of each other. |
| Claim `relay_history_documents`, admit history documents, keep refused ones listed | Delegatus | Without this, Delegatus drops what Celestia sends (§1.3). |
| Accept `application/octet-stream` for opaque documents | Delegatus | This adapts to the service's published contract (§1.5). No change on the service side. |
| Mark documents a restricted run cannot read as `readable: false` | Delegatus | This is local prompt honesty (§1.6). |
| Suppress the `get_media` instruction when the original is already readable | Delegatus | This is local (§1.7). |
| Production acceptance after both sides ship | Delegatus seat, coordinating with the Celestia seat | The handoff text is in §3. Webhooks and bot identity are unchanged. |

## 3. Contract for the service: `relay_history_documents`

The seat hands this section to the Celestia seat. Paths are in the Celestia
repository.

**Status, 2026-12-07.** The Celestia seat read the incident the same way and
proposed this change itself: relax `relay_media_input.py:294-298` for
`kind: "document"`, keep the existing 40 MiB document total and ten refs per message, and
gate it behind a new feature so that older clients get no unexpected refs.
This section fixes the shared contract:

- **Feature name:** `relay_history_documents`.
- **Descriptor:** the existing anchor-document shape.
- **Extraction:** `documents[]` also covers history documents.
- **Gating on Delegatus:** acceptance depends on the same feature (§4.1–4.3).

Media-input eligibility is unchanged. The request needs a requester
(`relay_answer_input.py:621`, `media_input_eligible`), and the claim needs
`relay_media_in`. History documents add no eligibility rule of their own.

**Negotiation.**

- The descriptor's `features` lists `relay_history_documents` next to
  `relay_media_in`, `relay_media_any_document` and `relay_history_media`,
  under the same media-input gate (`relay_v1.py:538-542`). Add the constant to
  `domain/entities/relay_wire.py`.
- Claim normalisation (`relay_protocol.py:1035-1046`) removes it whenever it
  removes `relay_media_in`.
- Delegatus claims it whenever the descriptor offers it together with
  `relay_media_in`; `relay_history_media` is not required.
- A request carries history documents only when its frozen `features` contain
  `relay_media_in`, `requester_context` and `relay_history_documents`, plus
  history eligibility: `relay_history_media`, or a guest target as today.

**Candidate capture.**

- `capture_media_candidates` (`relay_media_input.py:293-298`) admits history
  sources of kind `photo`, and of kind `document` when history documents are
  enabled.
- Enablement follows the pairing's last claim features, the same way
  `history_media_enabled` works (`relay_requester_context.py:136-144`;
  `relay_answer_input.py:622-641`).
- At claim time, if the request does not negotiate the feature, history
  document candidates are dropped. `legacy_media_candidates` already does this
  for history photos.
- Selection order is unchanged: the anchors (and their album siblings) first,
  then history messages from newest to oldest. A history document never
  displaces an anchor item.

**Limits per message (seat decision, 2026-12-07, with the Celestia PR in
final review).** History documents arrive on several messages, so a count of
ten over the whole request would refuse a legitimate claim: three history
messages with four documents each are twelve refs. With
`relay_history_documents` in the request's features:

- each message carries at most ten descriptors in `conversation[].media[]`,
  which the claim schema already enforces (`R/protocol.ts:111`);
- the request carries at most 40 unique refs (`MAX_REQUEST_MEDIA_REFS`), four
  full messages' worth. This bounds the download loop and the
  `<inbound_media>` listing independently of the 200-message window;
- original bytes stay bounded per request by `maxInputMediaTotalBytes`
  (200 MiB at Delegatus; the service's document total is 40 MiB);
- a request over any of these is refused with 413, as today.

No `media_overflow` field is used: every history document travels in the same
`conversation[].media[]` list as an anchor item. The Celestia seat confirmed
this on 2026-12-07: the service limits candidates per message, and keeps its
40 MiB document byte budget and its extracted-text budget.

A document past the service's text budget arrives with its descriptor in
`media[]` and no entry in `documents[]`, and it can still be downloaded under
the lease. Delegatus admits it like any other document, with no diagnostic. A
local owner run downloads it and reads it by path. A restricted run has no
file tools, so a non-image document without text is listed with
`readable: false` and reason `no_file_access` and is not downloaded. An image
sent as a file still downloads and is shown to the model. Without
`relay_history_documents` the request keeps its single count of ten over every
listed item, unchanged.

A restricted run still sees at most ten images, because it receives images
only as native input. With more ready images than that, the first ten in
admitted order (trigger, parent, newest history first) are downloaded and
shown. The rest are listed with `readable: false` and reason `image_limit`,
and are never downloaded. A local owner run reads every downloaded original by
path, so this cap does not apply there.

**Descriptor.** The existing `$defs/InputMedia` is unchanged in kind, fields
and limits, and has the same shape as an anchor document:

```json
{"ref":"media_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","kind":"document","availability":"ready","filename":"diagram.png","mime_type":"image/png","byte_size":56470,"expires_at":"2026-12-07T10:08:00Z"}
```

- It goes in the `media` array of its own history message.
- An item that is over a limit, protected, missing or of an unsupported type
  stays on the message with that `availability`, as on anchors. An oversized
  item has no `byte_size`.

**Extraction.**

- With the feature, `documents[]` also carries entries for history documents:
  `title`, `text`, `message_id`, `media_ref` and `extraction`.
- Caps are unchanged: 16,000 characters per document and 32,000 in total. The
  anchors are filled first.
- Filter `documents[]` against the messages that remain after the
  response-size trim (`relay_media_input.py:1064-1069`). Without this filter,
  an entry can point at a removed message.
- Opaque types keep `text: ""` and `extraction: "unavailable"`.

**Unchanged on the service side:**

- the download route and its `Content-Type` rules, including
  `application/octet-stream` for opaque documents;
- `get_media`;
- the per-file limit of 20,971,520 bytes;
- the 40 MiB document total and the ten-ref limit;
- the stickers rule;
- the media-input guide text;
- behaviour without the feature, which keeps its existing bytes.

A wire fixture `claimed_group_history_documents.json` should be added next to
the history-photo fixture, with a README section in the same style as "History
photo references". Delegatus mirrors that fixture after it merges (§8).

**Compatibility.**

- An older Delegatus never claims the feature, so it receives no history
  documents. Without the feature, a history `documents[]` entry would make an
  older Delegatus refuse the whole claim (`R/mediaInputValidation.ts:105`).
  This is why the extension cannot reuse `relay_history_media`.
- A new Delegatus paired with an older Celestia does not see the offer and
  behaves as today. The download fix in §4.4 still applies.

## 4. Delegatus changes, file by file

1. **`R/mediaInputValidation.ts`**
   - Add `RELAY_HISTORY_DOCUMENTS = "relay_history_documents"`.
   - Add `hasHistoryDocuments(request) = hasHistoryMedia(request) && features includes it`.
   - Extend `historyMediaKind` (`:47`) to admit `document` when the feature is
     present.
   - In `validateMediaInput`, change the `documents[]` check (`:105`):
     - an entry may name a history message when `hasHistoryDocuments`;
     - the existing check still applies: the message must carry that
       `media_ref` as `kind: "document"`;
     - the 16,000-character and 32,000-character caps stay;
     - anchors keep their current rule.
2. **`R/protocol.ts`** (`requestSchema` preprocess, `:319-361`):
   - Parse a history `document` with `claimMediaSchema` and run
     `normalizeInputMediaDescriptor`, as is already done for history video.
     An oversized or unsupported history document then stays on its message
     with `too_large` or `unsupported_type`, and is not dropped.
   - A structurally malformed history document is still dropped with the
     index-only diagnostic. Any `documents[]` entry that points at a dropped
     history ref, or at a history message missing from the claim, is dropped
     with the same diagnostic. One bad history item never refuses the claim.
   - Anchors stay fail-closed.
   - Without the feature, the current history handling is unchanged.
3. **`R/poller.ts`** (`relayClaimCapabilities`, `:497-501`): claim
   `RELAY_HISTORY_DOCUMENTS` whenever the service offers it together with
   `relay_media_in`, without requiring `relay_history_media`.
   - **Celestia clarification, 2026-12-07.** The Celestia seat agreed the
     contract with one clarification: "with `relay_history_media`" means
     "whenever history is enabled at all". Celestia enables history in media
     input for `relay_history_media` or for guest delivery, so the feature
     applies in both cases, always together with `relay_media_in`. The
     service offers it in the descriptor the same way as
     `relay_history_media`.
   - Whether the feature applies to one request is still decided by
     `hasHistoryDocuments`: `hasHistoryMedia` (guest delivery or
     `relay_history_media`) plus the feature. A guest request without
     `relay_history_media` admits history documents; a non-guest request
     without it does not.
4. **`R/mediaInput.ts`**
   - **Download type (`:314`).** For an opaque document, the response may be
     the descriptor's base type or `application/octet-stream`. An opaque
     document is one where:
     - `kind: "document"`;
     - `relay_media_any_document` is negotiated;
     - the base type is outside `inputMediaExtensions`;
     - it is not a negotiated video.

     The listed `mime_type` stays the descriptor's base type, and the bytes
     are kept as untrusted and are never parsed. All other items keep the
     exact type match: photos, the allowlisted JPEG, PNG, PDF, text, Markdown,
     CSV and JSON, and video.
   - **File access (new option `fileAccess`, default `true`).** When it is
     `false`, a ready item that the model cannot receive is not downloaded.
     That is a non-image document with no `documents[]` entry for its ref that
     has non-empty text and `extraction` `complete` or `truncated`. The item is
     added to `skipped` with the reason `no_file_access`. The existing
     projection (`:386`) then lists it as `readable: false, reason:
     "no_file_access"` with no `local_path`.
   - Images and extracted documents are unaffected by `fileAccess`.
5. **`R/runner.ts`**
   - Pass `fileAccess: !!owner && !usingCloud` to `prepareInboundMedia`
     (`:1291`). A Codex Cloud run reads no local path, the same as a
     restricted run.
   - Add `no_file_access` to the labels of the media-only notice (`:1309`) as
     "document type not readable here".
   - The refused-media pass (`:1298-1303`) already turns a skipped ref into
     `unsupported_type` and removes its empty extraction.
   - The Cloud handoff (`:1255-1262`) already hands off ready history images.
     A PNG sent as a document is one of them because its `mime_type` is
     `image/png`, so it is covered without a change.
6. **`R/ownerRun.ts`** (`ownerAttachmentInstructions`, `:77-92`)
   - Skip a marked anchor message when this turn downloaded a document
     original for it. The agent reads that original from `local_path`.
   - Pass in `OwnerPromptAdditions` a new `readableDocumentMessageIds`. The
     runner sets it only for local owner runs, from the inbound files whose
     kind is `document`.
   - Cloud owner turns and turns without a download keep today's instruction.
   - The marker regular expression and the `promptBudget.ts:74-77` and
     `runner.ts:1306` uses of the marker are unchanged.
7. **`R/mediaInput.md`**
   - Replace "Historical documents remain outside scope" in "Negotiated history
     photos" with a short "Negotiated history documents" section: the feature,
     admission, limits, `no_file_access` and the octet-stream rule.
   - Update the any-document paragraph with the download type.
8. **`docs/design/relay-video-media-celestia-handoff.md`**: no change. This
   document links to it as the precedent for a cross-service handoff.

No new endpoint, downloader, dependency, state file, migration or UI is added.

## 5. Limits

All limits are the existing ones, shared with photos and non-large video.

| Limit | Value | Where |
|---|---|---|
| Descriptors per message | 10 (photos, documents and videos together) | `MAX_INPUT_MEDIA_REFS`; the service's `INPUT_LIMITS` |
| Descriptors per request | Without `relay_history_documents`: 10 over every listed item, unchanged. With it: 40 unique refs (§3, limits per message). | `MAX_INPUT_MEDIA_REFS`; `MAX_REQUEST_MEDIA_REFS` |
| Native images in a restricted run | 10, in admitted order; later images are listed as `image_limit` | `R/mediaInput.ts` (`fileAccess: false`) |
| Original per file | 20 MiB, the Bot API ceiling. Large media (2 GiB) stays video-only. | `MAX_INPUT_MEDIA_FILE_BYTES`; the service schema `byte_size` maximum |
| Distinct original bytes per request | 200 MiB at Delegatus. The service's document total is 40 MiB. | `MAX_INPUT_MEDIA_TOTAL_BYTES`; `MAX_DOCUMENT_TOTAL_BYTES` |
| Extracted text | 16,000 characters each, 32,000 in total, anchors first. Text for history documents may be cut under prompt budget, and `documents_omitted` reports the cut. | `R/mediaInputValidation.ts:107,115`; `R/promptBudget.ts:134-143` |
| Download deadline | The earliest of 30 s, the lease and the ref's expiry | `R/mediaInput.ts:288` |
| Validated types | JPEG and PNG: decoded, at most 20 MP, 3 s. PDF: structure checked in a 256 MiB scope within 5 s. Text, Markdown, CSV and JSON: UTF-8 with no control characters, markup tags or binary signatures. | `R/mediaInput.ts:47-85,87-148,355-361` |
| Opaque types (Office, archives and others) | Downloaded as untrusted bytes with `relay_media_any_document`, which is already negotiated in production. Never parsed. Readable by path in local owner runs. | §4.4 |
| Refused types | `image/gif` (no decoder); `video/*` without `relay_media_video`; any non-allowlisted type without `relay_media_any_document` | `R/mediaInputValidation.ts:57-62,83` |

Every refusal stays visible. The descriptor keeps its `availability`, and
`<inbound_media>` lists `readable: false` with one of these reasons:
`too_large`, `unsupported_media_type`, `protected`, `missing`,
`media_unavailable`, `download_deadline`, `no_file_access` or `image_limit`. A structurally
malformed history descriptor is the only item that is dropped. It is logged
with the index-only diagnostic, as history photos are today.

## 6. What each route shows the model

| Route | Image sent as a document (PNG or JPEG) | PDF, text, Markdown, CSV or JSON | Office or other opaque type | Refused item |
|---|---|---|---|---|
| Local owner run (Claude or Codex, owner or trusted requester) | `local_path` in `<inbound_media>`. Opened with the agent's file tool, which shows it as an image. Photos are handled the same way today. | `local_path`, plus the extraction in `<documents>` | `local_path` | `readable: false` and its reason |
| Restricted Claude (member, group, guest) | A native image block in the stream-JSON input, with the same preview limits as photos | Extraction in `<documents>`. With no text, `readable: false, no_file_access`. | `readable: false, no_file_access` | `readable: false` and its reason |
| Restricted Codex | `--image` with the original path | Same as restricted Claude | Same as restricted Claude | Same |
| Codex Cloud (owner) | Ready history images are handed off to the service, as today | Extraction in `<documents>` | `readable: false, no_file_access` | Same |

The `<inbound_media>` notice is unchanged. Originals and filenames are
untrusted data, read only to answer the current request and never executed.
`<documents>` remains data under the existing closing rules. These are the
same guards that photos already have.

## 7. Tests

Each fixture is synthetic, built in the test from existing builders. No test
file is named after this task.

1. **`R/historyMedia.test.ts`**
   - Extend `runnerCase` so that the fake service answers each ref with its
     own bytes and `Content-Type`.
   - Add a document matrix over:
     - role: owner, group, guest;
     - position: trigger, replied-to, history;
     - engine: Claude, Codex, Codex Cloud.
   - Use these items:
     - PNG as a document: 2×2 `sharp` PNG with `mime_type: image/png`;
     - PDF: the minimal valid PDF builder from `R/mediaInput.test.ts:295`;
     - `text/plain` file;
     - oversize document: `too_large` with no `byte_size`;
     - `image/gif` document: unsupported;
     - XLSX document served as `application/octet-stream`.
   - Assert:
     - downloads happen in anchor-first, then newest-first order;
     - `<inbound_media>` has `local_path` in owner runs and the
       `readable: false` reason otherwise;
     - restricted Claude gets an image block, and restricted Codex gets
       `--image`, for the PNG;
     - history extraction reaches `<documents>`;
     - files are removed at the end of the run.
   - Three history messages with four documents each (two PNGs sent as files
     and two extracted PDFs) reach owner, group and guest Claude runs: twelve
     downloads, twelve local paths, six native images in restricted runs.
   - A history document past the service's text budget (descriptor, no
     `documents[]` entry) is admitted with no drop diagnostic: owner runs
     download it and get a local path; restricted runs list the PDF as
     `no_file_access` and still show the PNG as an image.
   - Negotiation cases:
     - without the feature, history documents are dropped with the index-only
       diagnostic and the claim is answered;
     - a history `documents[]` entry without the feature refuses the claim, as
       today;
     - a malformed history document and its `documents[]` entry are dropped
       while the claim is answered.
2. **`R/mediaInput.test.ts`**
   - An opaque document answered with `application/octet-stream` downloads,
     and its listed `mime_type` stays the descriptor's.
   - A PNG or PDF document answered with `application/octet-stream` is still
     refused.
   - With `fileAccess: false`:
     - an opaque document, and a PDF without extraction, are listed as
       `no_file_access` and the fake service sees no download;
     - an image, and a PDF with extraction, still download.
   - Sixteen PNG documents with history documents negotiated: without file
     access the first ten in admitted order download and become native
     input, the other six are listed as `image_limit` with no download; a
     local owner run downloads all sixteen.
3. **`R/protocol.test.ts`**
   - History document normalisation for `too_large`, `unsupported_type` and
     malformed items.
   - Orphan `documents[]` entries.
   - Gating by the request's features.
   - Limits with history documents: three history messages with four
     documents each are admitted for guest and member requests; 40 unique
     refs pass and 41 refuse with 413; a repeated ref counts once; eleven on
     one message, and a request over its byte total, refuse with 413.
   - Without history documents, the request keeps one count of ten over every
     listed item, for anchors and for history photos.
4. **`R/poller.test.ts`**: `relay_history_documents` is claimed with
   `relay_media_in`, with or without `relay_history_media`, and never without
   `relay_media_in` or the service's offer.
5. **`R/ownerAttachment.test.ts`**
   - The `get_media` instruction is still emitted when no original was
     downloaded, and for Cloud.
   - It is suppressed for a local owner run with a downloaded original.
   - The existing marker cases are unchanged.
6. **Regression**: run unchanged `R/videoMedia.test.ts`,
   `R/historyMedia.test.ts` (photo cases), `R/toolResultMedia.test.ts` and
   the `document_marker` case in `R/runner.test.ts` (`:5545`).
   - `no_file_access` changes what some restricted-run cases in
     `R/runner.test.ts` expect. These are the `owner=false` text documents
     without extraction in "only unsupported media", including
     `document_marker`, and the `executable` and `archive` cases of
     "unreadable reply media". They now expect the `no_file_access` reason,
     or the notice "document type not readable here". The restricted
     any-document case now expects no download.
   - The two inbound lease-loss tests give their text document an
     extraction, so the restricted run still downloads it. Owner runs keep
     their expectations.

Checks for the build lane:

- Run the touched test files by path through `scripts/gate-slot.sh`, with
  isolated HOME, XDG, TMPDIR and `LLV_STATE_DIR` and a closed Viewer control
  URL.
- Run the publication `types` step.
- Run the privacy publication gate.
- Run the hosted required checks.
- Get an independent review of the final head.
- On this machine, each run waits for the project's go from Legatus,
  relayed by the seat.

## 8. Rollout and coordination

1. **Delegatus ships first.** The download-type fix, `no_file_access` and the
   owner instruction take effect on merge for anchors. History documents stay
   inert until the service offers the feature.
2. **The seat hands §3 to the Celestia seat** through the existing seat
   channel. The paired report bot, its webhook and the relay transport are
   unchanged.
3. **After Celestia ships**, the Delegatus seat:
   - mirrors the service's wire fixture into `R/fixtures/relay_v1/`;
   - adds one fixture-driven case to `R/historyMedia.test.ts`.
4. **Production acceptance**, by the seat after both deploys:
   - In a relayed group, send a PNG as a file, a PDF and a text file.
   - In a later message, ask about them without replying to them.
   - Read the stored answer record. Check for:
     - a `document` descriptor on each history message;
     - `relay_history_documents` in the features;
     - in the owner run, `local_path` entries;
     - in a member run, an image block for the PNG.
   - Repeat with each document on the trigger and on the replied-to message.

## 9. What stays unchanged

- Photo intake on all routes. Only photos in history before this change.
- Video intake, large media and their negotiation.
- Image previews and seed admission. A ready PNG document was already
  seed-eligible on anchors, and the service still decides seed acceptance.
- The owner media fetch (`relay_owner_history` `action: "media"`).
- `get_media` and the collection of tool-result media.
- Answer attachments.
- The `[Document attached; …]` marker and its three readers.
- Request deadlines, lease checks, run-directory ownership and cleanup.
- Without the new feature, every claim keeps its current admission.

## 10. Check against the requirement

| Pinned acceptance | Met by |
|---|---|
| 1. A document on the current, replied-to or recent message reaches the agent like a photo. An image is shown as an image. PDF and text are readable. Owner and guest/group routes. | Anchors already work. History needs §3 on the service and §4.1–4.3 at Delegatus. Section 6 gives what each route shows. A restricted route reads PDF and text through extraction, because those agents have no file tools by design (§1.6). |
| 2. Allowed types and size caps. Refused items are listed with `readable: false` and a reason, never dropped silently. | Section 5. Office documents become readable through §4.4. `no_file_access` covers the items a restricted route cannot read. |
| 3. Name what the service must send. Accept it behind negotiation. No downloads from Telegram. | Section 3 and §4.3. Downloads use only the lease-bound route. |
| 4. Contents stay untrusted. No regression for photos, video or the owner marker. | Sections 6, 7.6 and 9 |
| 5. Focused synthetic tests for PNG as a document, PDF, text, oversize and unsupported, on current, replied-to and recent messages | Section 7 |

## Alternatives considered

- **Reuse `relay_history_media` for documents.** Rejected. An older Delegatus
  refuses a claim that has a history `documents[]` entry (§3, Compatibility).
- **An owner-only fallback through `relay_owner_history` media fetch.**
  Rejected. It addresses a group by chat id and stored message id under owner
  tools, so it misses private chats, members and guests. It also adds a second
  path for the same file.
- **Delegatus extracts PDF and Office text locally for restricted routes.**
  Rejected. It needs a new parser in the request path. The service already
  extracts PDF and text within the existing caps.

## Deferred — not currently justified

- **File-read tools for restricted (member, group, guest) agents**, so that
  they read PDFs or Office files by path. This widens a security boundary. The
  verified requirement does not name it, and no operator approval exists for
  it.
- **Office or other opaque text extraction** at either side.
- **Native image blocks for owner runs.** Owner runs read photos by path
  today, and documents follow photos.
- **Large-media (above 20 MiB) documents through TDLib.** The large-media
  contract stays video-only.
- **Decoding GIF, WebP or HEIC documents** into image input.
- **`get_media` downloading non-image documents in tool results.**
- **A pre-ship fallback** that points owner runs at history document markers.
