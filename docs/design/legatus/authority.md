# Legatus acts in every local project

On 2026-12-02 the operator asked Legatus to do the work itself: tasks,
pipelines, agents, accounts, limits and settings in every project on the
machine, on its own judgement and without a permission for each call. This
extends the seat and the switch of the [build plan](build-plan.md).

## The grant

A write by the current Legatus carries `managementReason`, one sentence on why.
That argument is the only way to use the authority. A call without it by Legatus
is refused with `management_reason_required`, and one by anybody else with
`legatus_authority_ended`.

`src/lib/orchestrator/legatusAuthority.ts` admits a grant when the caller's
server-proved conversation is the designated Legatus and the installation's
switch is on. The grant pins the seat's epoch, the switch's revision and the
seat's member binding. Every check reads the stores again, so rotation, turning
the switch off, or off and on, and a withdrawn member end it for a call already
under way. A Legatus bound to a workspace member reaches that member's projects
and none of the installation's own settings or accounts. Its helpers and
deputies hold no grant.

The checks run before the change is recorded, in the Viewer before each writer,
and directly before an effect outside the stores: a provider call, an agent's
launch or control.

## What it covers

| Work | Tool |
|---|---|
| Tasks | `create_task`, `update_task`, `link_task_to_pipeline` |
| Pipelines | `create_pipeline`, `pipeline_action` |
| Agents | `spawn_agent`, `conversation_action`, `conversation_migration` |
| Needs you | `dismiss_attention`, read and clear, with or without a seat on the project |
| Seats, roles, limits | `seat_tick_settings`, `role_presets` |
| Updates, cloud environments | `auto_updates`, `codex_cloud_environment` |
| Accounts | `manage_accounts`; `account_project_binding` for allowed projects and the fallback place |
| Settings that only a screen could write | `manage_settings` |
| Its own record | `legatus_changes`, list and undo |

Signing in, adding and permanently deleting an account, Legatus's own switch,
secret values and other machines stay with the operator or their own controls.

## Whom a call reaches

A project may be named by its key or by the name on the board. The name is
resolved once, by the resolver the tools themselves use, before the reach check,
the record and the write, so all three mean one project. A name nobody has, or
two projects have, is refused and nothing is written.

An agent may be addressed by its id, its transcript or the operator's selected
card, and an archive by a list. The call is resolved by the tool's own rules
before the row is written, and the row names the agent and each project. A call
over several projects is one row with one notice to each project's seat. A
Legatus bound to a member is refused when an address names no project.

## The record

`legatus_changes` in `state.sqlite` holds one row per write: the conversation,
the project, the reason, the value before and after, and the outcome. The row is
written before the effect under an id made from the caller, the tool and the
request key. The same key with other arguments is refused. A repeat after an
accepted write reads the row and does nothing again.

A request from the MCP server to the Viewer names its row and that attempt's
token. The Viewer rebuilds the grant from the row, so the header is no authority
by itself, and an older attempt's token stops working when a newer one takes the
row over. `manage_accounts` and `manage_settings` settle the row beside the
write, so a lost answer cannot write twice.

A limit reset sends the row's id as the provider's idempotency key, and the
route writes the attempt under that key before it asks the provider. Once
written, no repeat asks again, also after a restart. A repeat of an attempt
whose answer was lost reads the account's credits: fewer than before, less those
that lapsed or that another request may have spent, settles it as redeemed.
Anything else leaves it unknown.

A call that never came back leaves an open row. The seat tick settles rows older
than 15 minutes: a helper's launch from its launch receipt, anything else as
unknown.

Each settled write also puts one line on the project's seat agenda. It waits for
whoever holds the seat at the next wake.

## Undo

Undo sends the ordinary writer's request with the value from before, so it meets
the same checks as the control on the screen. Four things have no such request:
a cleared flag, a request handed to the operator, a card's link to a pipeline
and an archived conversation. Their earlier record is put back whole, with its
own time and author (`src/app/api/legatus/changes/restore.ts`), and only while an
admitted undo of that change runs. Any undo refuses when the value changed again
since. The operator undoes a change with one tap on Legatus's screen, in
«Answered for you»; Legatus uses `legatus_changes`, and what its undo writes
carries its name.

Undoing a created card deletes it, and undoing a created pipeline closes it. A
language or time zone set for the first time goes back to unset.

These keep a row without an undo:

| Write | Why nothing puts it back |
|---|---|
| A message, an agent's control, a launch or an account move | It already acted on a running agent |
| A started, retried, decided or accepted stage; a closed pipeline | The lane has moved on from it |
| A removed stage | No action returns it to its place with its history |
| A draft moved to another repository | The move drops the base commit the draft was pinned to |
| A spent limit reset | The provider keeps the credit |
| An acknowledged prototype decision | It settles that delivery for good |
| A card's notes, summary, progress, links, steps and hold | They are a log or have their own controls; the card's text, details, status, look, priority, due date and place return |
| A seat's tick beyond on, off and the interval | Legatus cannot set the rest for another seat |
| A selected account where none was selected | No control clears the selection |

## Its own folder

Helpers launched without `cwd` work in `legatus/<installation id>/work` under
the state directory. `src/lib/orchestrator/legatusWork.ts` recognizes the path
without reading the disk, so their conversations stay with Legatus after the
folder is gone. Only Legatus launches agents there.
