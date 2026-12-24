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
write, so a lost answer cannot write twice. A limit reset sends the row's id as
the provider's idempotency key.

A call that never came back leaves an open row. The seat tick settles rows older
than 15 minutes: a helper's launch from its launch receipt, anything else as
unknown.

Each settled write also puts one line on the project's seat agenda. It waits for
whoever holds the seat at the next wake.

## Undo

Undo sends the ordinary writer's request with the value from before, so it meets
the same checks as the control on the screen. It refuses when the value changed
again since. The operator undoes a change with one tap on Legatus's screen, in
«Answered for you»; Legatus uses `legatus_changes`.

Undoing a created card deletes it, and undoing a created pipeline closes it. A
message, an agent's control, a launch, a retried or decided stage, a closed
pipeline and a spent reset cannot be undone, and their rows offer nothing.

## Its own folder

Helpers launched without `cwd` work in `legatus/<installation id>/work` under
the state directory. `src/lib/orchestrator/legatusWork.ts` recognizes the path
without reading the disk, so their conversations stay with Legatus after the
folder is gone. Only Legatus launches agents there.
