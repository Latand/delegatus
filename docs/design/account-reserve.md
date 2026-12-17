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
  today's allowance. Once today's spend reaches it, the account is not chosen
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
window or the weekly reset. A launch parks until then.

A pinned account, such as a pipeline stage's recorded account or an agent's
named account, is refused past the reserve with the reason. A choice the
operator makes in the launch draft is exempt. Running work is never moved or
stopped. Placing work that already runs on an account is continuity, and the
reserve does not apply to it.

## Authority

Only the operator can set a reserve, through `PATCH /api/accounts/reserve`.
That route uses the paid-spending authority: it refuses agents, MCP and
internal services, and checks the operator's proof again after the account
mutation is admitted. The record is `account-reserves.json` in the state
directory. If an entry is damaged, the record keeps its valid entries and logs
the damage. A damaged entry never stops selection on every account.

## Out of scope

Automatic moves to another engine are out of scope. A role limited to one
engine, Codex or Claude, whose accounts are all held parks with the reserve's
reason. Moving a role to the other engine is a role-registry decision.
Transferring reserves between installs is also out of scope.
