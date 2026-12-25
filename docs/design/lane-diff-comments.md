# Lane changes: see what a lane changed

A person opens one lane and sees what its agent did: the words, the pictures,
then the files. The screen is for reading. Until 24 December 2026 it also took
comments on lines, a message to the lane's agent and the delivery receipts of
that message. They were removed together with their draft, their anchors and
`POST /api/pipelines/[id]/review`: what should change is said in the chat with
the orchestrator. The file keeps its old name because other notes link to it.

## 1. Where the changes come from

`src/lib/pipelines/laneChanges.ts` reads git in the lane's `repoDir`, since
worktrees share refs and the lane's own checkout may be gone:

- **Head** is `refs/heads/<branch>`, or `lastPassedCommit` once the branch is
  gone. **Base** is `merge-base(head, refs/remotes/origin/<baseBranch>)`, or
  `baseRef` when no merge base exists. Both are full commit ids.
- `laneChangeSummary` gives `{ base, head, files, total, truncated, uncommitted }`.
  `op` is `add | update | delete`; a rename shows as a delete and an add. The
  list is cut at 200 files and `total` keeps the real count. `uncommitted`
  counts what the checkout holds and the branch does not.
- `laneFileDiff` gives one `FileDiff` over exactly the named pair. A path the
  pair does not change is refused before git sees it. Its rows go through
  `diffFromGitFilePatch`, so redaction and the caps of `REVIEW_DIFF_CAPS`
  (2,000 lines, 2,000 characters in a line, 256,000 characters in a file) stay
  in one place.

Files per lane over 300 squashed lanes on `main`: p50 10, p90 41, p99 110. The
largest file diff of a lane is p50 209, p90 1,095 and p99 17,109 lines. The
summary took 36–40 ms for typical lanes, so there is no cache.

`GET /api/pipelines/[id]/changes` returns the summary, and with
`?base&head&path` one file's diff. Only a person is answered
(`src/lib/laneReview/http.ts`): the operator or an active member. An agent, a
service, another site and a signed-out caller get 403 before anything is read.
Pictures and documents are read through the task's own route, which decides who
may open them (`task-file-preview.md` §6).

## 2. The branch moves

The changes are read on open and again when the window regains the focus. When
the pair of commits is another one, the page follows it: the person stays on
their file, and its old lines stay until the new ones are here. A re-read that
fails, or finds the same commits, changes nothing.

## 3. Lines

`numberRows` (`src/lib/laneReview/model.ts`) reads the numbers from git's hunk
headers. The page shows one column of them: the new version's, or the old one's
for a deleted file. A line that is gone has no number, so the numbers only grow.
Between two hunks stands how many lines nobody touched. Where the caps cut a
file, its last line is followed by a button that opens the whole file.

## 4. The screen

`LaneReviewSheet.tsx` is the computer's sheet and `LaneReviewPhoneSheet.tsx` the
phone's. Both draw `LaneReviewBody.tsx` over `useLaneReview.ts`.

- **First page** (`LaneOverview.tsx`). The words the newest writing stage left
  for people, and what is left to do (`laneStory.ts`). Then the pictures
  (`pictureRows.ts`), in the height the words leave above the first row of the
  files: one row on a phone, two at most on a computer, the rest behind «+N» on
  the last tile. A tile has its picture's own shape and starts at its top left
  corner. Several fill the column from edge to edge while half of each is seen;
  a lone one, and those too narrow for that, stay whole on the left edge. Then
  the files, under Changed, New and Deleted, each with its line counts. Beside
  their number stand the two commits compared, and an empty page names them too. A
  changed file without lines says «changed».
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
  twelve files can be called `index.ts`.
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
  `captureLaneReviewFrames`: the rendered screen at 1440, 1000, 700 and 390 px.
