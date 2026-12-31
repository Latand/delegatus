# Accounts, limits and roles

Delegatus runs agents on your own accounts. This page covers adding accounts
and reading their limits, pointing a Claude account at a compatible provider,
the role table that decides which engine and model each job uses, the Codex
CLI versions Delegatus supports, and who agents commit as.

## Accounts and limits

Add as many Claude, Codex and Copilot accounts as you like, each with its own
login.

- **Where you see limits.** In the sidebar’s System block, Claude and Codex
  show the weekly share left. Press an account name for its five-hour and
  weekly limits, or the percentage or bar for its chart. Press the Copilot
  row for the active account’s monthly allowance. When Antigravity reports
  an exhausted five-hour window, press its row for details. Each panel shows
  the remaining share and the local reset time when available.
  Where you pick an account for a launch, each account is a chip with its weekly percent left.
- **Remove and Show Main again.** **Remove** takes any account out of
  Delegatus. For the engine's own default account it only forgets it, and
  **Show Main again** brings it back.
- **Automatic selection.** Unpinned work ranks the project's allowed accounts;
  an unbound project allows all listed accounts. Among fresh balances above
  25% remaining in every governing window, the account whose binding window
  resets soonest goes first. The binding window has the least headroom across
  session, week and the requested Claude model's tier; tied binding windows
  use the latest reset. If any adequately provisioned candidate's binding reset
  is missing or has passed, that group uses most headroom instead. Equal resets
  use most headroom, then the supplied account preference, then account ID.
  Smaller balances remain fallbacks in headroom order. On retries, untried
  accounts retain priority. A named account keeps its identity.
- **Switching.** Switch the active account to change the routing preference,
  or move a single agent to another account. Choose an account explicitly when
  you want a launch to use it. A conversation that already runs stays on its
  own account when you message it, as long as the project still allows that
  account and it has room.
- **Claude readings.** The existing Claude Code `/usage` command supplies fresh
  session, weekly and per-model reset windows, shared by the accounts panel,
  footer and `account_limits`. It runs no model turn. Direct subscription API
  fallback still requires the installation's existing consent. A failed refresh
  keeps the last reading and its original time, marked stale.
- **At a limit.** When a pipeline stage hits a usage limit, Delegatus moves it
  to another allowed account of the same engine. When none has room, the
  stage waits and carries on once an allowed account has room or is signed in
  again.
- **Paid Codex credits.** Accounts reporting a paid balance stop accepting turns
  at 99% usage by default. The pipeline controller stops a running stage on a
  guarded account or one removed from the project's binding. It keeps the
  checkout and resumes the work in a linked successor attempt on an allowed
  account. With no available account, the host stays stopped while the
  controller checks for capacity. The percentage is [configurable](configuration.md#environment-variables).
  Protection uses the provider's observed usage; quota reads run periodically.
- **Retry after a limit or removal.** Retry-stage can accept an attempt whose
  account is exhausted or no longer allowed, even while the old turn or a
  delivery is still pending. Replacement waits for confirmed termination and
  delivery settlement. A stop that cannot be confirmed remains visible and
  is retried using its original operation key.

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
it from a session. With a project open, **Applies to** switches the table to
**This project**: a row changed there holds for that project alone, until a last
day if you set one, and **Clear** gives the row for all projects back. A change
reaches every stage that starts after it, unless the stage names its own engine,
model or effort.

A stage whose role names an engine that is not connected is refused before
any stage starts; [Getting started](getting-started.md#if-only-one-engine-is-connected)
shows how to move the roles to the engine you have.

## Codex CLI versions

This release tests Codex CLI 0.178.0, 0.179.0 and 0.180.0. The setup guide
warns about versions without a reviewed protocol. Delegatus checks those
versions for compatibility at launch. If the check fails, install the
version in [Getting started](getting-started.md#what-you-need).
See the [protocol boundary](../design/codex-pinned-protocol.md).

## Who agents commit as

Agents commit with the Delegatus machine identity, so a personal Git
identity stays out of their commits. For a repository listed in
`forge-app-repositories.json` in the state directory, their pushes, pull
requests and merges go out as the Delegatus GitHub App.

## Register the first GitHub App

Automatic registration is available on macOS only. For Linux, use
[manual registration](#manual-registration-on-linux). Run this once in the
installed Delegatus directory, in your own terminal on the machine running Delegatus. This is an operator setup command; never pass
the private key to an agent, chat, a command argument or an environment variable.

1. In GitHub **Settings → Developer settings → GitHub Apps**, create an App
   (or open one you administer). Give it repository **Contents: read and write**,
   **Pull requests: read and write** and **Metadata: read**. Disable **Active**
   under **Webhook**; no callback URL is needed for this flow. To publish
   approved bug reports, also grant **Issues: read and write**;
   workflow edits additionally require **Workflows: read and write**.
2. Install the App on the first repository, selecting only the repositories
   it should access. Note its numeric **App ID**, not its client ID or
   installation ID. Under **Private keys**, generate and download a PEM key;
   keep that file private and restrict its permissions to your user.
3. Ensure the macOS Keychain is available and unlocked. The system JavaScript
   bridge disables interaction; `security` resolves only the default path.
4. Run `bun bin/forge-app-token.mjs app-register --repository <owner/name> --app-id <numeric-app-id> < <private-key-file.pem>`.
   Replace the angle-bracket placeholders. Use the same state directory as
   your installation (set `LLV_STATE_DIR` explicitly for a custom installation).
   The command verifies the App and installation, mints and revokes a token
   scoped to that repository, stores the credential, proves its readback, then
   adds the repository to `forge-app-repositories.json`. It prints only a
   confirmation. A failed proof never declares the repository.
5. Start a new agent launch to pick up App routing. Existing launches keep their
   environment. For subsequent repositories or extra permissions, use
   [`github_app_connect`](mcp.md#the-tools).

Registration is create-only. An existing item is refused, including a different
spelling listed in repository declarations. There is no rotation command.
To replace one deliberately, first arrange the replacement App's permissions
and installation yourself. In macOS **Keychain Access**, remove the generic
password whose service is `delegatus-github-app` and account is the repository.
Then rerun registration. Removal interrupts App
writes until setup succeeds; keep your key securely for recovery.

macOS writes use only `SecItemAdd`, with a canonical repository account; there
is no replacement operation. Fake tests pause a native request, kill or time
out its client, and let that request finish before or after a competing insert.
It can create its own item or encounter a duplicate; it does not replace the
fake winner. These tests model atomic creation, not real native transactions.

All network verification precedes insertion. A failed readback or declaration
can leave an item without a declaration. A failed or interrupted command does
not establish whether insertion completed. Inspect the outcome before retrying;
remove the item manually and rerun setup if needed. There are no staged items,
version history or automatic rollback.

On macOS, only metadata is obtained from `security default-keychain`. Every
credential operation then opens that explicit path, rejects an absent path or
empty handle, disables Security-framework interaction, and uses the system
JavaScript bridge with a two-second command deadline. It never creates, locks,
unlocks or deletes a keychain and never changes the search list. Keys and script
travel on stdin, never in process arguments or environment variables. Only an
omitted keychain option may resolve the default; invalid explicit paths and
empty opened handles are refused before credential access. Credential payloads are bounded to
64 KiB. Keep the downloaded key secure for recovery or remove it after
registration; do not paste it into shell history.

Recovery errors are distinct:

| Error | Recovery |
| --- | --- |
| `credential_backend_unavailable` | On macOS, check that the system security/osascript tools and a default keychain exist. On Linux, install `secret-tool` and start a Secret Service session. Other platforms are unsupported for App credentials. |
| `credential_store_locked` | The store was observed locked. Unlock it in its password manager, then retry. |
| `credential_access_denied` | Access was denied or cancelled. Allow runtime access in the password manager, then retry. |
| `credential_store_inaccessible` | macOS cannot disambiguate this result without interaction: the store is locked or access is denied. Check both in the password manager. No dialog is requested. |
| `credential_store_unresponsive` | The backend exceeded its command deadline. Check the password manager; the timeout does not establish that the store is locked. |
| `credential_exists` | Remove the existing item manually as described above before registering again. |
| `app_not_registered` | Complete macOS first registration or the manual Linux steps below. |
| `registration_macos_only` | Automatic registration is macOS only; use the manual Linux steps below. |
| `credential_store_refused` | Check store access and runtime permissions; retry after fixing them. Provider output is withheld. |
| `credential_too_large` | Use a credential smaller than 64 KiB; none was stored. |

App credentials remain in the encrypted store, separate from Delegatus state.
Declared repositories refuse covered writes when credentials are unusable;
they never fall back to a personal login. No settings screen or automatic App
creation is required by this terminal registration flow.

The native macOS bridge has **not been run against a real keychain** for this
change. Tests use fake backends. Maintainers: please try first registration,
readback and unattended failure handling on a Mac before release.

## Manual registration on Linux

Linux retains its existing Secret Service setup. The automatic command refuses
before reading a key, accessing the credential backend or declaring a repository.

1. Complete App creation and installation in steps 1–2 above. In a private local
   editor, prepare a permission-restricted JSON credential file: numeric `id`
   is the App ID, numeric `installation_id` is the installation covering the
   repository, and `pem` is the private-key string with JSON-encoded line breaks.
   Keep the key out of command arguments, environment variables and logs.
2. Unlock the existing Secret Service collection and store the file through
   stdin. Replace the placeholders:
   `secret-tool store --label="Delegatus GitHub App" service delegatus-github-app repository <owner/name> < <credential-file.json>`.
   This is the existing replace-capable store operation; coordinate manual
   changes yourself. Automatic registration provides no Linux write guard.
3. Add the same `owner/name` spelling to the existing JSON array in
   `forge-app-repositories.json` in the installation's state directory. If the
   file is absent, create it as a JSON array, starting with `[]`, then add the
   repository. Preserve any existing entries. Start a new agent launch to pick up routing.
4. From the installation directory containing `bin/forge-app-token.mjs`, verify
   without printing a token:
   `LLV_STATE_DIR="<state-directory>" bun bin/forge-app-token.mjs token --repository <owner/name> --json > /dev/null`.
   Replace the state-directory placeholder with the running installation's state
   directory. Set it explicitly for packaged installs, which have no source-based
   state resolver. The normal reader rechecks the installation, permissions and
   repository scope before minting.
   Keep or remove the private credential file according to your recovery needs.
