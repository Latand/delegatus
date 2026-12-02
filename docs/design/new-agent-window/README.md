# «New agent» in the sidebar

Chosen from the prototype (`prototype/README.md`): variant 2, a project picker,
with the home folder where nothing is picked.

- The press, in the sidebar or the phone's project sheet, opens one window over
  whatever is on screen: one question field and the project. The page does not
  move. «New agent» on a project's board still opens a draft on that board.
- With no project picked the agent starts in the home folder (`cwd: "~"`), and
  its card lands on the home folder's own project (`home-<folder>`). A picked
  project gives the folder a draft on its board would have; a project whose
  folder is unknown starts nothing. `GET /api/spawn` names the home folder's
  project to the owner alone. A member of a workspace may not start an agent
  there and has to pick a project.
- From Send the same window is the agent window, with the launched conversation
  in it. Closing it leaves the agent among the open agents of its project's
  board («1 agent» in that board's header).
- Unsent text and its project stay in this browser tab until the next press. A
  press while an agent starts or works opens a clean window. A launch refused
  with the window closed says so in a toast, and the next press shows its text
  and the reason.
- On the phone the question is a screen of the stack, the projects are a sheet,
  and the launched conversation's own screen takes the question's entry over.

| Part | Where |
|---|---|
| The window, the phone's screen, the launches in flight | `src/components/newAgent/NewAgentHost.tsx` |
| The project line and its lists | `src/components/newAgent/ProjectLine.tsx` |
| The form | `DraftAgentPane` with `window` set |
| Frames | `src/components/kanban/kanbanBoard.browser.test.tsx`, «New agent of the sidebar» |

The server's reasons for a refused launch are shown as it sends them, in
English, as on a board's draft.
