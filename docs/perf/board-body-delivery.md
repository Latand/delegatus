# Delivery of a full board on a busy Viewer

`GET /api/files?view=summary` is the whole board: about 8 MB of JSON, 1.6 MB as
gzip. On a Viewer whose main loop is busy, the last byte took seconds to arrive
although the board was already built. Two waits caused it. Both grew with the
length of a main-loop turn.

## Cause

**The transfer.** The route answered with JSON and Next's compression layer
compressed it again for every reader. The compressed stream leaves in small
pieces, and each piece waits for a turn of the main loop. With turns of 20 to
60 ms, 1.6 MB took 3 to 7 seconds.

**The first byte.** Every board read first asks whether a transcript appeared.
`fileCatalogMembership` stats every directory that can hold one, 48 at a time,
and each batch waits for the main loop. The same walk over the same directories
takes about 0.1 s on an idle loop and over 1 s on a busy one. It grows with the
history of the machine. The steps suspected earlier are small: parsing,
filtering, serializing and hashing a member's board take 60 to 150 ms together,
once per new board, and the wait for a new generation's build was already
limited to 100 ms.

## What a read does now

- The files worker compresses each new summary body once, on its zlib pool, and
  hands the bytes over beside the body. The projection cache keeps both, and
  every reader of that body gets the same bytes. A delta is small and still goes
  through Next's compression.
- A member's projection is compressed once per authority and source body, on the
  Viewer's zlib pool. Concurrent readers of one authority share that work. The
  cache holds only the gzip; a caller that takes no gzip has it inflated.
- The answer leaves in pieces of 1 MiB, with one main-loop turn between two.
- A board read waits at most 100 ms for the directory walk. A later answer
  serves the last completed catalog, the shared walk runs on, and the next read
  joins the scan it starts.

Next 16.4 drops `content-encoding` from a route's headers
(`send-response.js`), then compresses what looks like a plain body, so a route
that answers with gzip reaches the browser under two layers. `gzipResponse`
(`src/lib/http/gzipResponse.ts`) names the encoding under a header of its own.
The Node response turns it into `content-encoding: gzip` while Next copies
headers, and the compression layer passes such an answer through. If nothing
copied the header, the body is the plain JSON. Next's compression stays on for
every other answer.

## Measurement

`scripts/measure-board-reads.ts` serves a finished build with `next start` in a
private state directory and reads the board as a team's owner and as a member
of 19 of its 20 projects. The board has 3,650 tasks (7.8 MB, 1.68 MB as gzip),
and 4,000 directories can hold transcripts. The main loop is kept busy with
turns of 20 to 60 ms, in the same sequence every time. "Settled" reads one board
ten times. "Changing" edits a task every second meanwhile. The script is new
because the other measurements run a projection inside their own process, or
drive the release gate's fixed scenario; none serves signed-in readers from a
busy server.

Each cell gives the medians of the runs, and the worst single read in brackets.
All runs come from one job on one 16-core Linux machine under Bun 1.4.0,
alternating between the two builds. "Settled" ran once per build. "Changing" ran
three times before and five times after.

| `next start` | Before | After |
|---|---|---|
| Owner, settled: last byte | 5.0 s (5.3) | 0.21 s (0.23) |
| Member, settled: last byte | 5.3 s (5.9) | 0.20 s (0.25) |
| Owner, changing: last byte | 5.1–5.3 s (5.7) | 0.24–0.32 s (0.47) |
| Member, changing: last byte | 5.4–6.1 s (6.7) | 0.47–0.71 s (0.99) |
| Owner: first byte | 1.2–1.5 s (2.0) | 0.16–0.28 s (0.42) |
| Member: first byte | 1.1–1.5 s (1.7) | 0.16–0.66 s (0.84) |
| Longest main-loop gap in ten reads | 38–168 ms | 24–132 ms |
| Gaps over 50 ms in ten reads, member, changing | 12–17 | 1–9 |
| Bytes sent, owner / member | 1.68 / 1.64 MB | 1.67 / 1.58 MB |

A gap is the server's own work between two of the busy turns. Most of the
longest ones that remain hold the serialization of a member's board, which
happens once per new board. The largest one in the after runs (132 ms) held an
89 ms `JSON.stringify`.

The standalone server gives 0.21–0.67 s to the last byte (worst 0.84 s) and a
longest gap of 103 ms. Chromium displayed all 3,650 tasks under both servers,
with one gzip layer on the wire. That check ran on the build before the member's
projection was split into its present steps; the owner's path it reads is the
same.

These numbers describe the synthetic board. The live wait for a first byte
varied more (0.3 to 8 s), and the number of transcript directories and the
length of the turns there were not measured.

```
bun run build
bun scripts/measure-board-reads.ts --root .
bun scripts/measure-board-reads.ts --root . --entry .next/standalone/server.js   # built with LLV_STANDALONE=1
CHROME_BIN=<chromium> bun scripts/measure-board-reads.ts --root . --browser
```

`--root` accepts the build of another revision, which is how "before" was
measured with the same script and state.

## Memory

| Held per scope for this board | Before | After |
|---|---|---|
| Owner's projection | 7.8 MB of JSON | the same and 1.7 MB of gzip |
| Member's entry | 7.4 MB of JSON | 1.6 MB of gzip |

The limits are unchanged: 32 scopes and 192 MiB for projections, now counting
the gzip, and 16 entries and 32 MiB for members. The server's resident memory
after a run was 729 to 753 MB before and 716 to 857 MB after.

Nothing new is written to state. The gzip crosses from the worker in a result
file like the body's, with the same name pattern, removal and sweep. The saved
board keeps its format and reuses the same compressed bytes.
