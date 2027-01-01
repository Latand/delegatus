# Final frames of a visual check in the pull request

A lane that ends with a passing visual check shows the frames that check looked
at in its pull request, in one `## Screenshots` section between two markers.
The code is `src/lib/pipelines/pullRequestFrames.ts` (delivery) and
`src/lib/pipelines/frameReceipts.ts` (proof).

## 1. Frames never decide anything

A passing stage may list `frames` in `stage_report`: path under
`LLV_EVIDENCE_DIR`, SHA-256, width, language, theme. A missing or unreadable
list is dropped and the pass stands.

Delivery runs beside the controller cycle in a slot of its own
(`scheduleAutoMerge` starts it and does not wait). It writes no pipeline row,
because a changed row makes a settlement in progress start over; its state is
`pull-request-frames.json` in the state directory. Checks that passed before
the first sweep keep their pull requests as they are.

| Outcome | The section says |
| --- | --- |
| frames shown | the images, and the commit they were taken at |
| the pass listed none | the visual check passed and recorded no frames |
| a frame has no proof (§2) | how many are not shown, and to open the check in Delegatus |
| publishing failed five times | the frames could not be published, and to open the check in Delegatus |
| the branch moved after the check | the same images, marked as from an earlier commit |

Uploads wait 1, 5, 15 and 60 minutes between five tries. An edit of the
description has its own five tries, and counts as done only when a later read
finds the section in place. When the tries are used up it stops silently: the
pull request stays without the section and nothing else changes.

An edit of a description restarts the checks that read it, and one of them is
required for a merge. So no edit happens while a stage settles, for two minutes
after a lane completes, while the lane is on its way through the merge queue,
or while GitHub's own auto-merge is armed (at most three days). Such a pull
request gets its images after it lands.

## 2. Which frames may be public

In a private repository every listed frame may be shown. In any other
repository a frame needs a **receipt** that the controller checks itself.

The capture drivers' shared harness
(`src/components/kanban/issue1695BrowserHarness.ts`) writes one line to
`$LLV_EVIDENCE_DIR/frame-receipts/<run>.jsonl` for each screenshot of a page
served by its own fixture server: the run, the time, the driver, the fixture,
the Git blob ids of the driver, its helpers and the fixture, and the SHA-256 of
the image. It writes none when the process uses the operator's state directory,
when a variable names an input file, or when the case says it fills the
fixture from outside data (`outsideData`).

The controller accepts a frame when all of this holds:

1. the image bytes in this lane's evidence folder have the listed SHA-256, and
   no link leads out of that folder;
2. a receipt names that SHA-256, and both its own time and its file's time fall
   inside the lane, up to the passing check (two minutes of clock slack);
3. its driver is listed in `scripts/capture-drivers.json` **at the lane's base
   commit**, so a lane cannot appoint its own driver;
4. the driver, its helpers and the `*.fixture.tsx` it names had exactly the
   content the checked commit holds.

What this does not do: a receipt is not signed. An agent runs under the same
account as the driver and could write a false one on purpose. The check stops
frames that are published by mistake, by assumption or on an agent's word.

`scripts/capture-board-geometry.ts` is not listed. It opens a running Viewer,
whose pages can show data of the machine, so its frames stay out of public
pull requests. A lane whose base predates the list proves nothing either.

To add a driver: give it the shared harness (`caseChromium` and
`serveEvidenceFixture`), then list it in `scripts/capture-drivers.json`. It
counts for lanes started after that lands.

## 3. Where the images live

GitHub has no API for the images a person drops into a description, and a file
outside the repository needs a host of its own. The images are one commit
without parents, pushed to `refs/delegatus/pr-frames/<number>-<lane digest>` in
the repository that holds the pull request's branch. This is neither a branch
nor a tag: no branch list shows it, an ordinary clone or fetch does not
download it, no workflow starts for it, and the pull request's diff does not
contain it. GitHub keeps every pull request's own commits the same way, under
`refs/pull/`. There is nothing to delete after the merge, and the images stay
visible in the merged pull request.

A public repository's images are linked by commit through
`raw.githubusercontent.com`. Each is loaded and compared with its SHA-256
before the description is edited, so the description never links an image a
reader, or the audit of the description, cannot open. A private repository's
images use `github.com/<repository>/blob/<commit>/<file>?raw=true`, which works
for a signed-in reader with access.

## Publication review

Working rule 12 permits the forge host and repository owner only in an exact
image URL generated by Delegatus for the pull request's own repository.
Compare the raw or signed-in URL above with the delivery's image commit and
numbered file. The image commit differs from the lane head in the caption.
Keep matching attachments. A fork targeting another repository, a hand-written
link, extra parameters and surrounding prose get no such exception.

The markers delimit edits. They prove no provenance. Delivery checks the
entire generated section with `inspectPullRequestText` before writing it.
Run the usual publication checks on the whole outgoing description, including
captions and URLs. A clean scan alone cannot establish who generated a link.
Secrets and identifying prose remain forbidden everywhere.

Removing the section does not cancel delivery. A pending retry, a changed
head or a new visual pass can restore it. A settled delivery leaves the
description alone until the head or pass changes.

To remove a published image, edit the section out of the description, delete
the ref with `git push <remote> :<ref>`, and ask GitHub support to purge the
commit if it must be gone at once.
