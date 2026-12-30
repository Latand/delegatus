# Role memory rollout and downgrade

The installation owner controls both settings in `role-memory-rollout.json` in the active state directory. Publish one complete JSON file by atomic replacement. Processes read the file on the next memory preparation, use of the feedback cache or exceptional write. The first read after a policy change logs the effective values and source on stderr. A fresh process without a settings file starts silently with the defaults. No restart is needed.

```json
{ "version": 1, "blockTemporary": true, "legacySelection": false }
```

| Settings | Creation of temporary rules | New attempts and seats |
| --- | --- | --- |
| No file | Paused | Full active set |
| Valid file | Paused when `blockTemporary` is true | Local BM25 when `legacySelection` is true. Full active set otherwise. |
| Unreadable, invalid or unknown version | Paused | Local BM25 |

The legacy selector uses the same eligible scopes, clean-role exclusions, current instructions and privacy settings. It ignores feedback ranking and keeps the 24,000-byte block limit. A running context keeps its instructions. Resumes on this build preserve the first stored selection across either switch, subject to removal, consent, expiry and supersession notices. Start a new attempt for a genuinely fresh selection.

A hold refuses a new temporary instruction without consuming the closing request. It also prevents turning an existing rule into a temporary exception or bringing a previous exception back into force. Ordinary lessons still work. Existing temporary instructions keep their dates and take effect as usual until they expire or the operator removes them. Never save a time-limited instruction as a permanent one to work around a hold.

## Emergency stop

`LLV_ROLE_MEMORY=off` on the serving processes stops learned-rule delivery
even on resumed attempts. It also stops lesson admission and curator work,
including an already claimed pass. A direct `search_memory` query or a
lookup by id can still retrieve an authorized active rule under the existing
project and workspace restrictions. This matches the explicit recall policy.
Stored rules, previous selections and privacy filters remain intact. The two live rollout settings above do not change
the process environment or remove text already in an open context.

## Resuming Codex

On a fresh thread Codex builds the first request from the launch instructions.
On a materialized thread it reuses conversation history. A successful
`thread/resume` reply alone can therefore leave a previous, smaller selection
in the next request. For an idle relaunch, check the latest developer block
before the queue starts. When it is absent or has changed, append the current
selection through `thread/inject_items` and confirm that the developer message
reached the saved history. Earlier turns remain in the conversation. The new
message identifies which block applies now.

The history check reads up to 2 MiB from the end of the assigned transcript.
An older block outside that window can be refreshed again. When the host
cannot verify delivery, the conversation stays available and the prepared
memory entry stays unconfirmed. A socket reconnect to an existing process
does not start another delivery.

In the rehearsal, start an isolated Codex thread with no role rules and a
second with a short selection. Finish one turn in each and relaunch with the
full selection. Inspect the first outgoing request in a loopback Responses
fixture, then relaunch each again and count copies. Require one complete
current block on both turns. Separately check that an unobserved insertion
gives no lesson or citation credit for the proposed selection.

## Prepare and rehearse

In a private, isolated directory, use a consistent backup of `state.sqlite` and copy the settings file if present. A standalone copy of the main database file from a running WAL store can be incomplete. Use the installation backup path or the SQLite backup API. Check integrity on the copy. Keep the backup and the inventory private. A database alone does not reproduce files such as the settings or the delivery ledger.

Run the following from the candidate checkout with Bun. Supply an absolute backup path. The optional second argument names the absolute settings file. Omitting it inspects the sibling file in the backup directory. A missing copy means the report describes defaults, even if the active installation has an override.

```sh
umask 077
bun --no-env-file scripts/role-memory-preflight.ts "$BACKUP/state.sqlite"
```

Exit 0 means no listed downgrade hazard. Exit 2 means the report needs human review. Exit 1 means inspection failed. The preflight opens the database read-only, takes one snapshot and prints identifiers and counts only. It reports the selection policy, the presence of the optional index, active exceptions with the rules they cover, expired rows still marked active, conflict holds and every frozen selection over the earlier byte limit. It includes terminal and unknown attempts as a precaution. An operator must check actual resumability. Missing data or an unreadable file must be resolved before proceeding.

In the isolated rehearsal, run the previous version, upgrade, prepare fresh and resumed launches with both adapters, write ordinary lessons, switch both settings, and check the inventory again. Record elapsed times. Check that the old selector returns the bounded set and a repeated resume stays identical. Verify a temporary write is refused during the hold. When explicitly testing exceptions in the isolated fixture, enable them, exercise the coverage and expiry paths, then reapply the hold.

An owner can publish the settings from the checkout using the existing durable writer. Set `STATE` to the verified state directory, `BLOCK_TEMPORARY` and `LEGACY_SELECTION` to literal `true` or `false` in the environment. Serialize changes under a single owner. Verify the result with the preflight and the next log entry.

```sh
bun --no-env-file -e '
  import { isAbsolute, join } from "node:path";
  import { statSync } from "node:fs";
  import { writeJsonDurably } from "./src/lib/state/durableJson";
  import { readMemoryRollout, ROLLOUT_FILE } from "./src/lib/memory/rollout";
  const { STATE, BLOCK_TEMPORARY, LEGACY_SELECTION } = process.env;
  if (!STATE || !isAbsolute(STATE) || !statSync(join(STATE,"state.sqlite")).isFile()
      || ![BLOCK_TEMPORARY, LEGACY_SELECTION].every(s => s === "true" || s === "false"))
    throw Error("Verify state directory and both booleans");
  const target = join(STATE, ROLLOUT_FILE);
  writeJsonDurably(target, {version:1, blockTemporary:BLOCK_TEMPORARY==="true", legacySelection:LEGACY_SELECTION==="true"});
  console.log(readMemoryRollout(target));
'
```

## Before a binary downgrade

1. Pause launches, resumes, curator changes and other memory writers. Confirm that the pause has settled. Preserve any intervening work in a fresh consistent backup and check integrity. Run the inventory again.
2. Inspect each temporary rule and conflict hold with its owner. An earlier binary can interpret a standing rule and its temporary exception as simultaneously active. It can also apply an expired instruction. A normal owner removal in the learned-rules window archives the selected rule. Verify the original is still active before removing its exception. Check the resulting selection on a copy. If the intended rule cannot be preserved, keep launches paused and repair forward.
3. Prevent old-code resumes for every oversized attempt. Let it finish on the newer binary under supervision or start a fresh attempt. The earlier binary can permanently shorten the stored selection on resume. Upgrading again cannot reconstruct that selection automatically.
4. Rehearse opening the prepared copy on the previous build, reading the current rules and preparing a fresh bounded start. Verify a clean role receives no automatic rules, withdrawals stay withdrawn and an unrelated project's rule stays absent. Confirm these checks again on upgrade.
5. Keep the optional `role_view_feedback` index. The previous binary tolerates it. If maintenance explicitly requires removal, use an exclusive offline maintenance window with checked backups, no new writers and a rehearsal on a copy first. The startup owner recreates it on a future upgrade.

```sql
BEGIN IMMEDIATE;
DROP INDEX IF EXISTS role_view_feedback;
COMMIT;
PRAGMA quick_check;
```

Never replace current state with an older backup over subsequent work. Use the earlier backup for comparison and reviewed, targeted recovery. A successful database open alone does not establish equivalent behavior.
