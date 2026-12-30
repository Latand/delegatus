# Accounts of one project

The panel under an engine's switch in the project header answers one question:
which accounts may this project use. The accounts screen (opened from the account
lines of the desktop sidebar, "Accounts & limits" on the phone) keeps everything about an
account itself.

## The panel

- `ProjectAccounts` draws one switch per engine; `EngineAccountSwitch` opens
  `ProjectAccountsPanel`. On the phone the project menu has one row per engine
  and opens the same panel as a sheet.
- Every account is one row in one of two groups: "For this project" and "Not
  for this project". The checkbox on the row moves it. "Any account, including
  new ones" is the first checkbox. Unticking a row while it is on keeps the
  others as a list; ticking every row by hand stays a list.
- A tick is saved at once. `projectAccountsStore.ts` shows it immediately,
  sends one `choose` mutation at a time with the list it was made against, and
  puts the tick back with a reason when the save fails. The server refuses an
  empty list, and a choice whose view has moved (`CHANGED`): the project's list,
  its workspace's list, or, when "any" becomes a list, an account the panel had
  not seen. The last account
  cannot be unticked.
- The tab's accounts are read again when the panel opens and when the project's
  view names one without a row, so an account added on another device is listed.
- "Working now" comes from the accounts whose turns are open, and "Next
  launch" from the selector that launches use. An account that cannot work
  (signed out, no subscription, hidden, a failed provider key) gets neither,
  and its row says why. For a Claude sign-in without its token or its plan that
  rule sits in the selector itself, so a launch passes over the account too, and
  a refusal with no account left names the sign-ins to repair, one whose
  credentials are gone included, also while another allowed account waits for its
  limit to reset. A sign-in that could not be read is not named;
  naming it by hand still works. "Subscription ended" needs an earlier reading that
  named a paid plan. An account with no reading says "No data".
- "No work is running on Claude accounts" names its engine and stands only when
  the server answers `idle`: no open turn of that engine is known in the
  project. A turn whose account or project is not recorded keeps the line away.
- A press on the row opens it: the weekly limit since the week began, and
  "Make default". Each fact or control there is one line in
  `data-account-details`, so another line needs no layout work.
- A project that takes its workspace's list shows it and is changed in the
  workspace. A project with its own list inside a workspace can tick only the
  accounts the workspace allows. The other boxes are dimmed; the sentence above
  the list says why once, and an opened row and the box's description repeat it.
- On the desktop the panel hangs under its switch and rises as far as its rows
  need. It scrolls only when the window is shorter than the rows.
- A choice starts with the next launch. Running work stays on its account: a
  list that drops the account moves no conversation. Hiding the account and an
  engine-wide switch still do. A Codex conversation also leaves an account that
  is full or signed out; a Claude one stays there and the operator decides.
  Work on a hidden account goes to the engine's default account with its next
  message, unless that Claude account is known to have no sign-in, token or
  plan; then it stays. A switch the operator makes by hand still goes through.

## What lives in the accounts screen

Adding an account, signing in, hiding, removing, providers, cleanup, paid
credits, limit resets, moving sign-ins between computers and copying the CLI
command. The project panel links there from an account that needs a sign-in
(a hidden sidebar or a folded system block opens for it),
and Show brings a hidden account back in place.
