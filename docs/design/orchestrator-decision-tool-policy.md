# Orchestrator decision tools

Every operator decision a seat needs goes through `publish_prototype_review`
with 3–7 questions when attached to a board task, or 1–7 questions without a
task to gather open decisions together. Every question has options and exactly
one recommended option. Variants are optional. Chat and reports point to the
form, where the operator answers the decision.

PR #2758 supplies the project's «Рішення» column and seat rounds through this
same tool. This change adds no form store, delivery route or rendered surface.
It upgrades shipped mandate text and appends the rule to bespoke mandates.
Version 49 preserves main's outcome-report rule and marks existing default
seats stale until rotation or upgrade.

Native questions are denied on fresh launches, boot re-hosts and terminal
resume commands. Claude receives `AskUserQuestion` and
`ExitPlanMode` in `--disallowedTools`. Codex disables the synchronous question
tool and installs a trusted `PreToolUse` denial for `request_user_input`,
`request_user_input_async` and its catalog alias `send_user_message_async`.
In Codex 0.162.1 the synchronous setting alone leaves the asynchronous tool
available. The hook refuses it before execution and directs the seat to
`publish_prototype_review`.

Denial uses the engines' existing launch boundaries. Converting native calls
would require translating their payloads, binding a task, tracking publication
and supplying an engine response through another delivery path. Denial keeps
one form contract. The role recorded at launch selects this policy; an active
seat designation also selects it when an existing conversation is re-hosted.
Worker launches retain their existing tools and hooks, with one exception.

## A launched Codex worker's message to the user

Codex answers `send_message_to_user_async` itself. It returns
`{"accepted":true}` and writes the text into the worker's own thread; no client
request reaches Delegatus, so the conversation that launched the worker never
hears of it. A launched worker therefore gets a trusted `PreToolUse` denial for
that one tool, appended behind the cleanup hook. The refusal names the launching
conversation, `send_message`, `message_receipt` and `stage_report`.

Delegatus refuses `send_message` to some roles (`ROLE_WRITE_BOUNDARIES` in
`src/lib/mcp/toolAllowlist.ts`). Their native call is refused as well, and the
refusal names that role's own path: the `issue_report` preview for an issue
reporter, the attention list for a maintainer, and the final message.

`launchedWorker` (`src/lib/agent/launchedWorker.ts`) decides who is a worker: a
launcher stamp, or a delegation depth above zero. Launches through the Delegatus
MCP are recorded at depth zero, so the stamp is read first. Conversations a
person started and seats keep the tool. The rule applies to fresh launches,
resumes, boot re-hosts, account migration and terminal resume commands. It was
checked against Codex 0.178.0, where the model, the catalog and the hook input
all use the plain tool name.

This takes effect at the next engine process launch. A running process keeps
the tool policy it started with.
