# Accounts, limits and roles

Delegatus runs agents on your own accounts. This page covers adding accounts
and reading their limits, pointing a Claude account at a compatible provider,
the role table that decides which engine and model each job uses, the Codex
CLI versions Delegatus supports, and who agents commit as.

## Accounts and limits

Add as many Claude, Codex and Copilot accounts as you like, each with its own
login.

- **Where you see limits.** The sidebar's system block shows each account
  with what is left of its weekly limit. **Windows + priority** lists every window:
  five-hour and weekly for Claude and Codex, the monthly allowance for
  Copilot, each with the share left and when it resets. Where you pick an
  account for a launch, each account is a chip with its weekly percent left.
- **Remove and Show Main again.** **Remove** takes any account out of
  Delegatus. For the engine's own default account it only forgets it, and
  **Show Main again** brings it back.
- **Account selection.** A named launch uses the account you chose. Otherwise
  Delegatus uses the active account when the project allows it, or the
  project's default choice. Usage readings never redirect a launch.
- **Switching.** Switch the active account to change the routing preference,
  or move a single agent to another account. Choose an account explicitly when
  you want a launch to use it.
- **Claude readings.** The existing Claude Code `/usage` command supplies fresh
  session, weekly and per-model reset windows, shared by the accounts panel,
  footer and `account_limits`. It runs no model turn. Direct subscription API
  fallback still requires the installation's existing consent. A failed refresh
  keeps the last reading and its original time, marked stale.
- **At a limit.** Delegatus stops the affected agent or stage, keeps its
  conversation and checkout, and leaves the selected account in place. The
  project orchestrator receives one notice naming the task, account and reset
  time when known. A reset updates the reading. Work stays stopped.
- **Paid Codex credits.** The [configurable guard](configuration.md#environment-variables)
  stops work at 99% observed usage by default for accounts with a paid balance.
- **Continuing saved work.** Ask the orchestrator to move the specific
  conversation or stage and name an eligible account for the same engine.
  It can then continue from saved progress. To stay on the original account,
  request a manual retry once capacity returns.

![Claude accounts with their five-hour, weekly and per-model limits](../media/readme/accounts.svg)

## Compatible providers

A Claude account can also point at any service that speaks the Anthropic
Messages API.

1. Under Claude accounts, choose **Add compatible provider**.
2. Enter its base URL, token, default model ID and optional small/fast model
   ID. **Load models** reads the provider's catalogue when available.

For OpenCode Go, the base URL is `https://opencode.ai/zen/go`. The token stays
in a private account file; provider usage limits remain unknown.

## Roles

Every job in Delegatus runs under a role: orchestrator, builder, reviewer,
verifier, architect, cleaner, prod-auditor, deployer, merger, visual critic
and others. The role registry decides which engine, model, effort and access
each one uses, and a stage may override any of them. Read and change the table
under **Agent mapping** in **Settings** (sidebar's ⋯ menu). The
orchestrator seat and your own session read the same table, and can change
it from a session.

A stage whose role names an engine that is not connected is refused before
any stage starts; [Getting started](getting-started.md#if-only-one-engine-is-connected)
shows how to move the roles to the engine you have.

## Codex CLI versions

Delegatus supports Codex CLI 0.154.0, 0.159.0 and 0.162.1. With any other
version, a Codex session does not start and the error lists the supported
versions. See the [protocol boundary](../design/codex-pinned-protocol.md).

## Who agents commit as

Agents commit with the Delegatus machine identity, so a personal Git
identity stays out of their commits. For a repository listed in
`forge-app-repositories.json` in the state directory, their pushes, pull
requests and merges go out as the Delegatus GitHub App.
