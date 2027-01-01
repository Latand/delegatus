# The MCP server

The MCP server gives any agent the same board, tasks, pipelines and
conversations you see in the browser. This page covers registering it for your
own sessions, what it exposes, and how to repeat a call safely.

## Register it for your own sessions

Agents that Delegatus starts get it on their own. To use it from a Claude
Code or Codex session you started yourself, register it once. The package
ships `delegatus-mcp`, a local stdio server that works on the same state as
the web app. Install the package with `bun add -g delegatus-cli` and
register the server under the name `viewer`. The name predates the rename,
and keeping it means tool names (`mcp__viewer__*`) and the permission lists
that name them still match.

```bash
# Claude Code
claude mcp add viewer -s user -- delegatus-mcp
```

```toml
# Codex: ~/.codex/config.toml
[mcp_servers.viewer]
command = "delegatus-mcp"
```

From a clone, point the command at `bin/mcp-server.mjs`, or run
`scripts/install-mcp.sh`. The script registers the server in your Claude
Code and Codex configurations and in every account Delegatus manages.

Delegatus checks the engine's connected Viewer tool catalog before a new seat
or stage can accept work. A missing server, an empty catalog or failed discovery
appears as a launch failure on its card. The generated server definition pins
the launching installation's state directory, including when an account's
registered environment contains an older path. A separate `claude mcp list`
probe describes its own connection; the launch check reads the running agent's
connection.

## Large reads run in Delegatus

For agents Delegatus launches, large reads (pipelines, transcripts, prototype
reviews, activity and lifecycle events) run in Delegatus itself, so each
agent's MCP server returns the same answers without keeping its own copy of
the data. These reads need Delegatus running. See
[the memory replay](../investigations/mcp-memory-retention.md).

Before connecting the first GitHub repository, the operator must
[register a GitHub App](accounts-and-roles.md#register-the-first-github-app)
from the installation's terminal on macOS, or follow the
[manual Linux setup](accounts-and-roles.md#manual-registration-on-linux). The
macOS command verifies and stores a Keychain credential and declares the first repository. The
`github_app_connect` tool then reuses that registration for later repositories.
It distinguishes `credential_backend_unavailable` (install or enable the
platform store), `credential_store_locked` (unlock and allow access), and
`app_not_registered` (complete first registration). An ambiguous macOS denial
reports `credential_store_inaccessible` and asks the operator to check both lock
and access settings without requesting a dialog. Automatic macOS registration refuses
existing credentials; replacement requires manual removal in the password
manager. Private keys are never tool arguments.

## The tools

One line per area:

- **Conversations.** Read, search, message and steer agents: `list_conversations`, `get_conversation`, `conversation_messages`, `search_transcripts`, `search_memory`, `send_message`, `message_receipt`, `conversation_deliverability`, `conversation_action`, `spawn_agent`.
- **Figures.** `show_visual` draws a chart, a table, a diagram, a timeline, key metrics or a comparison in the chat, in its place in the agent's answer. It checks the data, says which field is wrong, and stores nothing. The same figures can be written as fenced blocks in the answer. Agents that answer through the Telegram relay do not have it yet. See [figures](../design/intelligent-ui/README.md).
- **Board and tasks.** `board_snapshot`, `create_task`, `list_tasks`, `get_task`, `update_task`. `publish_prototype_review`, `read_prototype_review` and `resend_prototype_review_telegram` post numbered variants for you to choose from and read your choice back.
- **Pipelines.** `create_pipeline`, `list_pipelines`, `get_pipeline`, `pipeline_action`, `link_task_to_pipeline`. A stage agent calls `stage_report` for its verdict and `leave_lesson` for the rule it leaves; `curate_rules` is the curator's.
- **The orchestrator seat.** `create_orchestrator`, `get_orchestrator`, `rotate_orchestrator`, `send_message_to_orchestrator`, `seat_tick_settings`, `bridge_report`, `bridge_directive`. A seat records a decision you give in chat with `record_operator_decision`: Delegatus checks the quote against the words you typed, and a changed decision is added beside the earlier one. A decision that holds for later work is an order: for one task, the project or the whole machine, and until the task ends, a date or your next word. Every new seat starts with the orders in force, and every wake names their number and version. See [work across projects](#work-across-projects).
- **Accounts.** `account_limits`, `account_project_binding`, `conversation_migration`.
- **Roles.** `role_presets` reads which engine, model and effort each role runs on. The orchestrator seat and your own session can change them, as **Agent mapping** under **Settings** → **Roles and workers** does. With `project` a change holds for that project alone, until a date if you give one.
- **Updates.** `auto_updates` reads the Update dialog's state. The Delegatus project's seat and your own session can turn automatic updates on or off.
- **Agent browser access.** `grant_agent_browser_access` lets a project's currently designated seat place Delegatus's existing browser-check member in the workspace holding that project, with role `member`. The server identifies the member from the live session in `$HOME/.local/share/delegatus-agent-login/state.json`. No member is created. Omit `workspaceId` to resolve the project's workspace automatically, or supply it as an assertion. Another member, workspace or role is refused, as are missing or expired logins and unassigned projects. Repeating the action keeps the existing membership; a change records the seat conversation, workspace and time in team activity on the operator's authority. An owner or workspace manager can remove it through the existing membership controls.
- **Bug reports.** `issue_report`. See [bug reports](#bug-reports).
- **Linked installs.** A designated seat or the operator's session links two machines with three tools. `link_check_address` runs this install's public address check and, when a reverse proxy fails it, answers the corrected Caddy and nginx configuration. `link_propose` takes the other install's `address` (and optionally `project`, to share it on both machines) and publishes one decision form whose link opens the confirmation there; after that press the connecting install collects the pairing code itself and links, and the project's seat hears the outcome. A solo install with no link record for that address also waits for its operator to allow the link on the form. A team install waits for an owner to choose the link on it. No code is shown, typed or returned. `link_share_project` shares a project with the linked machines and answers each machine's state; on a team install it is refused, and the owner shares in Linked installs. An agent a team member directs manages no link. See [one-click linking](../design/linked-installs.md#m14-one-click-linking).
- **GitHub App access.** A designated seat or the operator's session calls `github_app_connect` with `repository` and, when needed, a `permissions` map of GitHub keys to `read` or `write`. Delegatus publishes one decision form with the required GitHub links, polls for installation or permission approval, proves the credential, then declares the repository and reports to the project's current seat. A grant for the calling project's own repository completes without a second form answer; a different project's repository needs the person's choice in the form. Reuse `clientRequestId` to replay the first answer; use a fresh key to read the open request. The confirmation window lasts 24 hours. See [the connection design](../design/forge-app-connect-repository.md).
- **Telegram bot.** `telegram_bot_chats`, `telegram_bot_send`, `telegram_bot_send_document`, `telegram_bot_send_media` and `telegram_bot_messages` post to people who opened the bot and to groups you allowed in **Settings** → **Telegram**, and read what the bot received.
- **You and the machine.** `operator_snapshot`, `request_attention`, `dismiss_attention`, `agent_activity`, `agent_fleet`, `lifecycle_events`, `resources`, `deployment_status`, `deploy_exact_sha`, `backfill_worktree_projects`.

### Work across projects

Work for another project goes from seat to seat. A seat's `create_task`,
`create_pipeline` or `spawn_agent` on another project is refused and points
to `send_message_to_orchestrator`, which designates that project's
orchestrator first when it has none. The exception is work you asked for:
the seat quotes your request in `crossProjectRequest`.

A project can be named by its key, display name or repository folder, in any
letter case. A name that fits several projects is refused with the
candidates, and an unknown one with the closest matches.

Seat creation uses the same resolver as pipeline creation, including
`POST /api/orchestrator/seat` and existing-conversation designation. Seat
answers carry the canonical `project` key and a separate `displayName`.
Legacy seats stored under a uniquely resolved display name acquire a project
alias, preserving their tasks, conversations and seat epoch across restarts.
Ambiguous legacy names remain separate until their identity can be proved.

### Bug reports

When an orchestrator hits a Delegatus failure, it asks you first. An
`issue-reporter` then writes the report and checks its privacy. The
orchestrator shows you the exact title and body in chat, and you decide last,
even when the privacy hints are not clean. It then asks in a decision form,
under the preview and in the **Decisions** tab, with the choice it recommends
marked: publish the report, publish it and have an agent fix the defect in a
pull request to the Delegatus repository, fix it locally without publishing,
ask for an edit, or decline. Both publishing options name the whole text they
approve, so an approval of an earlier wording does not carry over. Only your
own choice of one of them publishes: taking the form's
recommendations, **Other** or a decision the orchestrator made on its own does
not. One preview is filed once.

## Asking you to look and clearing a flag

`request_attention` shows you a notice about a conversation, task or other
target: a caption on the desktop, the notices sheet on a phone. Press it to go
there. It never moves or scrolls your view by itself, and the agent is told
so. `dismiss_attention` clears a card's "needs you"
flag until something new comes up, the same as the card's Dismiss; called
without a target, it reads the project's **Needs you** list.

For a fresh read, use a new `clientRequestId`. The `kinds` filter selects
sources before gathering. A read shares the caller's deadline and uses a
3.5-second gathering budget. When a source fails or the budget expires,
`partial:true` and `omissions` say which sources or evidence were left out.
`countIsLowerBound:true` means missing sources may add rows; a partial answer
has no continuation cursor. Read again to obtain a complete panel. Native
synchronous reads cannot be interrupted mid-call; expiry is checked again
when they return, before gathering more sources or row evidence.

`seat_tick_settings` keeps its settings and schedule answer when its curation
panel is unavailable. It returns `partial:true`, `omissions:["curation"]`
and `curation.status:"unavailable"` with the reason in `runsError`.
Caller cancellation or expiry of the whole call still refuses that call.

## Approving an external Claude session

A Claude session started outside Delegatus needs your explicit approval before
attributed mutations and receipt recovery. Its first call creates an association
request in **Waiting for you → Decisions**. Verify the displayed engine,
working directory, process start time and transcript against your terminal,
then approve that exact process and generation. The agent repeats its original
call with the same `clientRequestId`.

Web approval requires signing in through the linked Telegram account of the
installation's paired owner. An authorized explicit answer through that owner's
relay also works. Local access, the Viewer access key, a newly claimed owner
account and a local passkey session cannot approve an association. If paired-owner
authorization is unavailable, the session stays unidentified. Set up the owner
pairing and Telegram sign-in before approving it. Approvals saved before this
authorization requirement need fresh approval.

Approval belongs to that live process and transcript generation. A resumed
session in a new process needs its own approval before recovering an old key.
The approved record stays in the existing **Decisions** column. Press
**Revoke access** there to withdraw access; approved records add no waiting badge.
A sibling session's PID record cannot inherit another session's approval.

Native admission is supported on Linux over stdio. Merge these hooks into your
Claude settings alongside any existing hooks, then restart Claude. Keep them
synchronous; `PreToolUse` adds a fresh session proof automatically and changes
no tool permission decision. Session changes and process exit end the old
approval. Claude documents these lifecycle events and input replacement in its
[hooks reference](https://code.claude.com/docs/en/hooks).

```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "delegatus-mcp --native-caller-hook" }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "delegatus-mcp --native-caller-hook" }] }],
    "PreToolUse": [{
      "matcher": "mcp__viewer__.*",
      "hooks": [{ "type": "command", "command": "delegatus-mcp --native-caller-hook", "timeout": 30 }]
    }]
  }
}
```

Use the updated Delegatus package for both the stdio server and the hook.
Missing, expired, replayed or mismatched proof is refused with
`session-proof-unavailable`; repeat the original call through the configured
hook, or open the conversation in Delegatus and continue under its host.
Hook input is bounded to 4 MiB. Proof expires after five minutes and is used
once; a fresh proof on a retry retains the original `clientRequestId` and
logical arguments. Never copy a proof into another call.

## Repeating a call

Every call takes a `clientRequestId`. Repeat a call with the same id and
arguments and you get the first result back, with no second action. Calls to
the `viewer` server show in transcripts as cards, and the ids in them link to
the conversation, task or pipeline they name.
