# Bringing the board rewrite onto the current board

The card and its readers come from #5495 at `8c412e4a`. The starting tree is
`d7f0f4e3`. Project boards with visible tasks use Tracks. The task title opens
the full card with its existing actions. The conversation heading opens the
full reader. The phone keeps the timeline in the project menu.

The two origins of work share one heading until the records distinguish
requests from other tasks. Decisions come from existing forms, revisions and
stage answers. A short-choice writer and chat-to-task associations are deferred.

## Conflict decisions

The choices below refer to conflicting passages. Independent edits on both
branches carry through. Component paths are relative to `src/components`.

| Paths | Resolution and reason |
| --- | --- |
| `docs/design/subscription-usage-estimate.md` | The rewrite describes the inline spend breakdown. The old floating panel and its spacing no longer exist. |
| `evidence/task-album/readings.json` | Kept the base measurements. Earlier captures describe a different build. |
| `scripts/capture-board-geometry.ts`, `OverviewBoard.kanban.dom.test.tsx`, `OverviewKanban.tsx` | Kept the base removal of the desktop overview and its test and width case. The phone overview still filters projects. |
| `src/app/api/files/operatorProjection.ts` | Kept the base archive worker failure response and added the rewrite's standing digest for active lanes. An archive failure still leaves the health response available. |
| `kanban/AgentWindow.tsx` | The rewrite's task conversations replace the old tab content. Both navigation paths retain the base return slot. |
| `kanban/CardStateLine.tsx`, `kanban/TaskMotionLine.tsx` | Used the rewrite's smaller state line where still rendered. Kept the base shared motion text and merge hint. The card face also reads merge holds. |
| `kanban/KanbanBoard.tsx`, `kanban/KanbanBoard.dom.test.tsx` | Kept the base ownership test, conversation lookup, column widths, empty state and removal of desktop overview cases. Used the rewrite's menu and opened-card ports to reach card actions. |
| `kanban/KanbanCard.tsx`, `kanban/compactMenuModel.ts` | Used the rewrite's face, opened card and short menu because they own the new interaction. Kept the base removal of the project chip and access to hosted attempts and their tasks. |
| `kanban/KanbanReaders.dom.test.tsx`, `kanban/KanbanStages.dom.test.tsx` | Kept the base retirement of the overview and coverage of cloud panes. Used the rewrite's add-agent port, stage buttons and open procedure to exercise those paths. |
| `kanban/PipelineSection.tsx`, `pipelines/PipelineBlock.tsx` | Kept the extracted block model, asynchronous rules, cloud conversations and merge holds. The shared model also supplies the rewrite's held stage and CPU wait. |
| `kanban/TaskSpend.tsx`, `kanban/spendPopoverPlacement.ts`, `kanban/spendPopoverPlacement.test.ts` | Took the inline breakdown and deleted floating placement and its tests. The in-card disclosure keeps the base hover response budget. |
| `kanban/issue1695BrowserHarness.ts`, `kanban/issue1695Evidence.fixture.tsx` | Kept the base event retry and disk fixture, added the phone opener and removed the retired floating spend preview. |
| `kanban/kanbanBoard.browser.test.tsx` | Kept the base large-board, cloud conversation and current navigation cases. Used the rewrite's cases for card shape, dividers, priority, progress, timeline text, column shares and spend. The older checks depended on removed elements. |
| `kanban/kanbanBoard.css`, `kanban/kanbanModel.test.ts` | Kept containment and linked waiting on the base. Used the rewrite's shared button styling and removed the obsolete edge assertion with its decoration. |
| `mobile/MobileFocusView.tsx`, `mobile/MobileSheet.tsx`, `mobile/mobileNav.ts` | Kept the first request, tall sheet and wrapping title on the base. Added the rewrite's conversations sheet alongside the other destinations. |
| `mobile/MobileKanban.tsx`, `mobile/MobileKanban.dom.test.tsx` | Kept lazy row resolution, initial fill, saved taps, scroll offset, presence and cloud navigation from the base. Used the rewrite's cards, tabs, menus and age checks. Timeline work still waits for the timeline to open. |
| `mobile/issue1671Evidence.browser.test.tsx` | Kept the base opening and replacement checks. Added the rewrite's phone helpers for the changed controls. |
| `mobile/phoneKanbanModel.ts`, `mobile/phoneKanbanModel.test.ts` | Kept the base opening column, counting slice, linked pin and lazy detail access. The rewrite supplies the lane question and resolved item shape. |
| `skeletons.tsx` | Kept the base exports, saved links and scroll restoration. The initial boxes now use the same face and work facts as the phone cards they precede. |
