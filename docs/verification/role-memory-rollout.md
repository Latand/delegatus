# Role memory rollout and downgrade

The installation owner controls automatic selection in `role-memory-rollout.json` in the active state directory. Publish one complete JSON file by atomic replacement. Processes read the file on the next memory preparation or launch. The first read after a policy change logs the effective values and source on stderr. A fresh process without a settings file starts silently with the defaults. No restart is needed.

```json
{ "version": 1, "blockTemporary": true, "legacySelection": false }
```

| Settings | Creation of temporary rules | New attempts and seats |
| --- | --- | --- |
| No file | Paused | Full active set |
| Valid file | Paused for both values of `blockTemporary` | Local BM25 when `legacySelection` is true. Full active set otherwise. |
| Unreadable, invalid or unknown version | Paused | Local BM25 |

The legacy selector uses the same eligible scopes, clean-role exclusions, current instructions and privacy settings. It keeps the 24,000-byte block limit. A running context keeps its instructions. Resumes on this build preserve the first stored selection across either switch, subject to removal, consent, expiry and supersession notices. Start a new attempt for a genuinely fresh selection.

This build always refuses a new temporary instruction without consuming the closing request. It also prevents turning an existing rule into a temporary exception or bringing a previous exception back into force. Ordinary lessons still work. Existing temporary instructions keep their dates and take effect as usual until they expire or the operator removes them. Never save a time-limited instruction as a permanent one to work around a hold.

## Emergency stop

`LLV_ROLE_MEMORY=off` on the serving processes stops learned-rule delivery
even on resumed attempts. It also stops lesson admission, manual rule edits,
pass undo and curator work, including an already claimed pass. A direct `search_memory` query or a
lookup by id can still retrieve an authorized active rule under the existing
project and workspace restrictions. This matches the explicit recall policy.
Stored rules, previous selections and privacy filters remain intact. The rollout settings above do not change
the process environment or remove text already in an open context.

## Resuming Codex

On a fresh thread Codex builds the first request from the launch instructions.
On a materialized thread it reuses conversation history. A successful
`thread/resume` reply alone can therefore leave a previous, smaller selection
in the next request. For an idle relaunch, check the latest developer block
before the queue starts. When it is absent or has changed, append the current
selection through `thread/inject_items` and confirm that the developer message
reached the saved history. Earlier turns remain in the conversation. The new
message identifies which block applies now. If memory was disabled or the
last rule was withdrawn, require a verified empty directive that explicitly
supersedes earlier guidance. Check the next actual request with a loopback
fixture. Then re-enable memory and verify the current set returns. Claude
starts with a nonempty instruction file remain unconfirmed pending direct
input observation.

The history check reads up to 2 MiB from the end of the assigned transcript.
An older block outside that window can be refreshed again. An unverified
nonempty refresh leaves the host available without giving delivery credit.
If history insertion is refused or unobserved during a withdrawal, require
an explicit admission failure before any turn is dispatched. Verify that
the loopback responder receives no follow-up request with obsolete rules. A socket reconnect to an existing process
does not start another delivery.

In the rehearsal, start an isolated Codex thread with no role rules and a
second with a short selection. Finish one turn in each and relaunch with the
full selection. Inspect the first outgoing request in a loopback Responses
fixture, then relaunch each again and count copies. Require one complete
current block on both turns. Separately check that an unobserved insertion
gives no lesson or citation credit for the proposed selection.

## Prepare and rehearse

In a private, isolated directory, use a consistent backup of `state.sqlite` and copy the settings file if present. A standalone copy of the main database file from a running WAL store can be incomplete. Use the installation backup path or the SQLite backup API. Check integrity on the copy. Keep the backup and the inventory private. Include the settings, the delivery ledger and the `role-memory/pending-lessons` and `role-memory/pending-edits` directories. Preserve the journal and the database together. Settle pending work before a downgrade since an older build cannot read those obligations.

Run the following from the candidate checkout with Bun. Supply an absolute backup path. The optional second argument names the absolute settings file. Omitting it inspects the sibling file in the backup directory. A missing copy means the report describes defaults, even if the active installation has an override.

```sh
umask 077
bun --no-env-file scripts/role-memory-preflight.ts "$BACKUP/state.sqlite"
```

Exit 0 means no listed downgrade hazard. Exit 2 means the report needs human review. Exit 1 means inspection failed. The preflight opens the database read-only, takes one snapshot and prints identifiers and counts only. It reports the selection policy, active exceptions with the rules they cover, expired rows still marked active, conflict holds and every frozen selection over the earlier byte limit. It includes terminal and unknown attempts as a precaution. An operator must check actual resumability. Missing data or an unreadable file must be resolved before proceeding.

In the isolated rehearsal, run the previous version, upgrade, prepare fresh and resumed launches with both adapters, write ordinary lessons, switch the selector, and check the inventory again. Record elapsed times. Check that the old selector returns the bounded set and a repeated resume stays identical. Verify a temporary write is refused during the hold. Set blockTemporary to false on the copy and verify that the write is still refused. Exercise coverage and expiry using an existing stored fixture.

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

Keep memory writers paused for the entire time the older version is serving.
Confirm any in-flight curator pass has ended. On older builds an already
claimed pass can still write after the emergency switch is set. Review
`operatorWords`, the ids of active rules carrying operator evidence the older
reader can miss. This includes original messages that still carry the
operator's wording, their surviving merges, and direct amendments. Exit 2
is expected whenever that list has entries, including lasting rules. Even
without a temporary rule or conflict, an older writer can retain that evidence
while changing the text. Compare the stored wording, revisions, evidence and
frozen selections with the pre-downgrade copy before resuming. Resolve
differences with the owner on the current version.

1. Pause launches, resumes, curator changes and other memory writers. Confirm that the pause has settled. Preserve any intervening work in a fresh consistent backup and check integrity. Run the inventory again.
2. Inspect each temporary rule and conflict hold with its owner. An earlier binary can interpret a standing rule and its temporary exception as simultaneously active. It can also apply an expired instruction. A normal owner removal in the learned-rules window archives the selected rule. Verify the original is still active before removing its exception. Check the resulting selection on a copy. If the intended rule cannot be preserved, keep launches paused and repair forward.
3. Prevent old-code resumes for every oversized attempt. Let it finish on the newer binary under supervision or start a fresh attempt. The earlier binary can permanently shorten the stored selection on resume. Upgrading again cannot reconstruct that selection automatically.
4. Rehearse opening the prepared copy on the previous build, reading the current rules and preparing a fresh bounded start. Verify a clean role receives no automatic rules, withdrawals stay withdrawn and an unrelated project's rule stays absent. Confirm these checks again on upgrade.
Never replace current state with an older backup over subsequent work. Use the earlier backup for comparison and reviewed, targeted recovery. A successful database open alone does not establish equivalent behavior.

## Checking the displayed outcome

The [browser measurements](../../evidence/role-memory-curator/recovery.json)
cover curator launch and completion states,
and the launch preparation and process failure messages in the rules window.
The Kanban fixture exercises both languages and both themes at 390, 768 and
1440 pixels. Use `LLV_KANBAN_BROWSER_TEST=1`, `CHROME_BIN` and a private
`LLV_EVIDENCE_DIR` with the existing board driver.
