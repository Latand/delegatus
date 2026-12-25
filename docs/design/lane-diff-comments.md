# Lane changes: see what a lane changed

A person opens a lane to read its changes. Small changes open in full.
Large changes link to the pull request on GitHub. Until a pull request
exists, the sheet lists the paths and their line counts. Feedback goes in
the conversation. The old line comments, drafts and review POST are gone.

## 1. Where the changes come from

`src/lib/pipelines/laneChanges.ts` reads git in the lane's `repoDir`, since
worktrees share refs and the lane's own checkout may be gone:

- **Head** is `refs/heads/<branch>`, or `lastPassedCommit` once the branch is
  gone. **Base** is `merge-base(head, refs/remotes/origin/<baseBranch>)`, or
  `baseRef` when no merge base exists. Both are full commit ids.
- Both reads use the same pinned commits, literal paths, no renames and no
  external diff or text conversion. A rename counts as a deletion and an
  addition. The server matches every NUL-delimited numstat record with its
  name and status. Missing or inconsistent counts fail the read.
- `INLINE_LIMITS` in `src/lib/pipelines/laneChanges.ts` admits up to ten
  files and 400 additions plus deletions. A binary marker anywhere makes
  the comparison counts-only. For otherwise eligible comparisons,
  `ls-tree -l` checks both versions against the existing per-file character
  budget in bytes. This keeps even a huge one-line file out of the reader.
- `GET /api/pipelines/[id]/changes` returns the totals and, for small changes,
  every redacted patch. Each hunk has room for all its context lines.
  For a large change the response contains no patches. It carries a GitHub
  pull request URL resolved from the lane and its known GitHub links,
  or every filename and count. The task album retains its own list limit.
- `?base&head&path` checks membership and the same comparison-wide limits
  before reading one patch. A counts-only comparison returns HTTP 409.

Only a person is answered
(`src/lib/laneReview/http.ts`): the operator or an active member. An agent, a
service, another site and a signed-out caller get 403 before anything is read.
Pictures and documents are read through the task's own route, which decides who
may open them (`task-file-preview.md` §6).

## 2. The branch moves

The changes are read on open and again when the window regains the focus. When
the pair of commits is another one, the page follows it: the person stays on
their file, and its old lines stay until the new ones are here. A re-read that
fails leaves the previous view intact. A newly linked PR replaces the list
even if the commits stayed the same. Late replies cannot undo a newer read.

## 3. Lines

`numberRows` (`src/lib/laneReview/model.ts`) reads the numbers from git's hunk
headers. The page shows one column of them: the new version's, or the old one's
for a deleted file. A line that is gone has no number, so the numbers only grow.
Between two hunks the reader shows how many lines were unchanged.

## 4. The screen

`LaneReviewSheet.tsx` is the computer's sheet and `LaneReviewPhoneSheet.tsx` the
phone's. Both draw `LaneReviewBody.tsx` over `useLaneReview.ts`.

- **Small changes** (`LaneOverview.tsx`). The words the newest writing stage left
  for people, and what is left to do (`laneStory.ts`). Then the pictures
  (`pictureRows.ts`), in the height the words leave above the first row of the
  files: one row on a phone, two at most on a computer, the rest behind «+N» on
  the last tile. A tile has its picture's own shape and starts at its top left
  corner. Several fill the column from edge to edge while half of each is seen;
  a lone one, and those too narrow for that, stay whole on the left edge. Then
  the files follow in operation order, each with its counts and diff. Beside
  their number stand the two commits compared, and an empty page names them too. A
  changed file without lines says «changed».
- **Large changes** show totals with one GitHub link or a static list.
  This view skips the lane report, album and all file preview requests.
- **A page** (`useLanePages.ts`) is a file, or a picture of this work that the
  branch does not hold. A picture, a PDF and a new document open as themselves,
  other files as their lines; one icon turns between the two and one opens the
  file over the whole window. ←/→ or a sideways swipe goes to the next page,
  Escape or Back returns to the first page and to what was pressed there. The
  whole window steps through the same pages under the same numbers. A deleted
  file and one of an unknown type say why they do not open. Closed on another
  page, it leaves the review on that page.
- On a computer the list stands beside the file and keeps the open one in view.
  On a phone the header's second line holds the place and the folder, because
  several files can be called `index.ts`.
- **Nothing to show.** One sentence says what is so and one what to do, in the
  same place for an empty lane, a refusal and a file without lines.

The way in is «Review changes» in the lane's part of the card's ⋯ menu, and
«Changed files» in the phone's lane menu.

## 5. Checks

- `laneChanges.test.ts`: the pair, the bounds and refused paths, on real git.
- `changes/route.test.ts`: who is refused, and that a pair stays readable.
- `model.test.ts`, `laneStory.test.ts`: numbers, words, pictures, order, rows.
- `LaneReviewSheet.dom.test.tsx`: both shells over the real route handler.
- The board driver's «what an agent made» case (`madeFiles.fixture.ts`) and
  `captureLaneReviewFrames` cover both languages and themes on desktop and phone.
