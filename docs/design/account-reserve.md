# Account reserve

The operator can keep part of an account's weekly window away from automatic
selection. The reserve extends the per-project weekly ceiling
(`src/lib/accounts/usageCeiling.ts`) to the account itself in every project.
The code is in `src/lib/accounts/accountReserve.ts`. A reserve belongs to one
account on one engine, Claude or Codex, and applies in every project. The same
account id on the other engine carries its own reserve, or none.

## Shapes

- **Ceiling.** Automatic selection stops choosing the account for new work once
  its weekly window is `percent` % used, for example 85 % or 95 %.
- **Daily pace.** The account keeps `percent` % for its weekly reset. At the
  start of each day in the operator's time zone, the selector computes
  `(100 − percent − used at day start) / days to the reset`. That value is
  today's allowance. Once today's spend exceeds it, the account is not chosen
  for new work until the next day. The account is also refused once usage
  reaches `100 − percent`. The day-start reading comes from the limits history
  (`limitsHistoryStore.ts`): the last sample at or before midnight inside the
  current window. A window that began today starts from zero. When the reset
  falls inside the day, the whole remainder above the floor is spendable.

The general weekly window governs pace. A ceiling reads the highest weekly
window of the launched model. On Claude that includes the model's own weekly
window. A weekly reading names a lower bound until its reset, however old the
reading is. A reading without a future reset counts only while it is fresh and
live.

Three typical settings, each chosen per account in the accounts panel:

- an 85 % ceiling with the default daytime hours: nights keep the last 15 %;
- a 5 % pace: the account reaches its weekly reset with at least 5 % left;
- an 85 % ceiling at all hours: the account is never chosen once less than
  15 % of its week remains.

## Daytime window

A reserve can have daytime hours, 08:00–23:00 by default, in the operator's
reported time zone. Europe/Kyiv applies until a zone is reported. The reserve
does not apply during those hours, so daytime work may spend what night work
leaves alone. A window may wrap midnight.

## Who it binds

The reserve fences new work on every automatic path:

- the reset-aware pick for unpinned work
- fallback bindings
- seat rotation
- the automatic move under rate-limit pressure (`admitAutomaticAccountTarget`)
- the reseat target
- proactive work

Unlike the project ceiling, the reserve is never overridden by the least-used
step. When no allowed account is under its reserve, the selection answers
`exhausted` with a `reserve` field. The refusal names the reserve. `resetsAt`
is the earliest time the reserve lifts: the next day, the start of the daytime
window or the weekly reset.

## Where held work goes

A pipeline stage the reserve refuses at launch, before anything was reserved,
goes one of two ways (`settleAccountReserveRefusal` in
`src/lib/pipelines/engine.ts`):

- **Unpinned Codex work** whose role may run on Claude (`lockedEngine` in
  `src/lib/roles/locks.ts`) moves to the role's Claude equivalent
  (`equivalentConfig`) and launches there in a new attempt. The controller
  records the move as a graph edit with the cause `account-reserve`, and later
  attempts of the stage stay on Claude.
- **Everything else parks** with the reserve's reason: a pinned stage, Claude
  work, a role locked to its engine, and a move the role cannot make (its
  failure is appended to the reason). The attempt keeps a structured
  `accountReserveHold` with the engine, the held accounts and `resetsAt`. The
  controller reads selection again on its ticks and admits the same attempt
  as soon as an allowed account has room: the daytime window opens, the local
  day turns, the weekly reset passes or the operator changes the reserve. A
  wake is booked for `resetsAt`, at most six hours ahead; the controller's
  periodic pass covers the rest.

## Pins and continuity

A pinned account is refused past the reserve with the reason unless the
operator pinned it. The operator's choices are:

- the account they name in the launch draft;
- a stage pin that came with a lane the operator created without a creator
  conversation, or that the operator set with `override-stage`, or a runtime
  switch onto a named account the operator requested
  (`src/lib/pipelines/operatorAccountPin.ts`). The lane's own records decide:
  the newest edit or committed switch that set the pin names its actor.

A pin an agent set, a stage an agent added, a service launch and anything a
team member names are refused past the reserve. A member's lane is never the
operator's.

Running work is never moved or stopped. A check of work that already runs on an
account is continuity, and the reserve does not apply to it: placing a live
conversation, a submitted cloud task polling its account, and a finished cloud
stage re-checking its account before it applies its diff.

An interrupted Claude stage relaunches only on the account it ran on. When the
reserve holds that account, the relaunch waits there until the reserve lifts;
it is never offered another account.

## Authority

Only the operator can set a reserve, through `PATCH /api/accounts/reserve`.
That route uses the paid-spending authority: it refuses agents, MCP and
internal services, and checks the operator's proof again after the account
mutation is admitted. The record is `account-reserves.json` in the state
directory. If an entry is damaged, the record keeps its valid entries and logs
the damage. A damaged entry never stops selection on every account.

## Out of scope

Claude work is never moved to Codex by the reserve, and nothing changes the
role registry. Transferring reserves between installs is also out of scope.
