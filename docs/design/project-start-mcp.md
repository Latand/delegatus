# Start a local project with one MCP call

A currently designated orchestrator with installation-wide access can call
`start_project` in the serving Viewer. Use the same key and arguments after
a lost reply. Add `recoveryOnly: true` to rule out fresh admission.

```json
{
  "clientRequestId": "example-project-start-01",
  "operatorRequest": "Start a new local project and begin its first task.",
  "target": {
    "kind": "new_project",
    "name": "Sample",
    "folder": { "mode": "by_name" }
  },
  "task": {
    "text": "Prepare the implementation plan",
    "dueAt": "2030-01-15T12:00:00Z"
  }
}
```

The first answer acknowledges durable admission. Here is an abbreviated
example with illustrative identifiers.

```json
{
  "ok": true,
  "accepted": true,
  "operationId": "<operation>",
  "folder": "sample",
  "state": "accepted",
  "phase": "admission",
  "project": null,
  "seat": null,
  "taskId": null,
  "nextAction": "original-key-lookup"
}
```

The Viewer continues automatically. An identical lookup after the receiving
seat admits work can return the following fields.

```json
{
  "ok": true,
  "replayed": true,
  "operationId": "<operation>",
  "folder": "sample",
  "project": "<canonical project>",
  "seat": { "conversationId": "<conversation>", "seatEpoch": 1, "reused": false },
  "taskId": "<task>",
  "state": "started",
  "phase": "settled",
  "arrival": "confirmed",
  "work": { "state": "admitted", "pipelineIds": ["<pipeline>"], "launchIds": [] }
}
```

## Target and authority

- `by_name` reserves the exact normalized name and folder under the default
  projects parent. For an explicit absolute `root`, choose `create` for a
  missing directory or `reuse` to register a present one.
- Use `{ "kind": "existing_project", "project": "<canonical project>" }`
  for a registered project with one verified local root. A verified active
  seat stays in place. A fresh designation uses the standard mandate,
  project role settings and normal launch limits.
- The server checks the current primary seat, native writer and generation
  before admission, disclosure and downstream effects. A workspace member,
  ordinary worker or relay requester cannot use this tool. The input cannot
  select a workspace, account, launch profile or replacement.
- `task.details` and `task.dueTz` are optional. The ordinary task writer
  validates the deadline and creates an Inbox task. The attributed brief
  directs the recipient to that task. The recipient chooses how to work.

## Recovery

The original MCP receipt holds the frozen request, chosen directory, task
identifier, seat and message keys, and observed effects. A release-owned
controller advances due receipts. A changed payload conflicts. Each response
identifies the folder by its final component and omits the absolute path,
private request, task contents and runtime credentials.

Preparation reuses pipeline repository preflight and safe file selection.
For a plain directory the local exclusions live in Git metadata, so existing
ignore files keep their bytes. Recovery checks the prepared metadata identity,
marker, commit and input snapshot before exclusive installation. Existing
repositories need a valid commit and keep their history, index and worktree.

A queued brief leaves arrival pending. A confirmed delivery still waits for
a destination-owned task assignment or pipeline admission. A partial response
includes the stopped phase, effect dispositions, a cause and a next action.
Use the original key and `recoveryOnly: true` for a read-only lookup.
If the 15-minute controller window expired between confirmed steps,
`retry-original-key` means to repeat the original request without
`recoveryOnly`. The Viewer rechecks authority and the target before
scheduling another bounded window. An uncertain dispatch stays fenced.

Once registration succeeds, the answer identifies the directory project
and follows its verified repository successor. If preparation refuses
before installing Git metadata, `resolve-cause-and-use-existing-project`
means to correct the reported problem and submit a new request with a
fresh key and the returned project as `existing_project`.
When ownership or delivery cannot be
proven, inspect the recorded effects before any further action. A changed
caller or recipient can also prevent disclosure.
