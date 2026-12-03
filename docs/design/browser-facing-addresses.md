# Addresses a person opens

A link that leaves Delegatus for a browser, a phone or Telegram has to work on
the computer that opens it. This page says which code chooses the origin, and
lists the places that were checked on 2026-12-03.

## The resolvers

| Context | Function | Order |
| --- | --- | --- |
| A route answering a browser | `browserOriginForRequest` in `src/lib/sameOrigin.ts` | the configured public origin when `Host` names it; a declared `X-Forwarded-Host` when a proxy on this machine rewrote `Host` to loopback; `Host` itself |
| A link another person opens | `shareableLink` in `src/lib/team/http.ts` | the above; on loopback, the configured public origin, then the tailnet address |
| Nothing was requested (a Telegram post, a relay answer, an agent's tool result) | `backgroundPublicOrigin` in `src/lib/links/self.ts` | the configured public origin, then the saved address of this install, then nothing: the caller keeps its own local fallback |

The configured public origin is `DELEGATUS_PUBLIC_ORIGIN` as
`src/lib/publicOrigin.ts` validates it. `X-Forwarded-Host` is written by
whoever sends the request, so it can only choose among names the operator
already declared to the Host check: the public origin with its exact port, the
public host, the tailnet host or an allowed host. A list, a malformed
authority, a loopback name or an undeclared name is ignored. It never signs
anyone in, never selects a passkey relying party and never makes a request
local. `X-Forwarded-Proto: https` (its first value) keeps https; the port is
the one in the chosen authority.

## Places checked

| Surface | Where | Result |
| --- | --- | --- |
| Team invite, phone hand-off | `src/app/api/team/invites/route.ts`, `src/app/api/team/session/handoff/route.ts` | changed: a Host-rewriting proxy and a loopback page now give the public origin |
| Owner recovery link in the terminal | `bin/team.mjs` | changed: `--origin`, then the configured public origin, the tailnet address, loopback |
| Report frame base and content policy | `src/app/api/artifact/frame/[...rest]/route.ts` | changed: pictures load behind a Host-rewriting proxy |
| Prototype review post in Telegram | `src/lib/prototypeReview/telegramPost.ts` | changed: the configured public origin comes first |
| Task link in a relay answer | `src/lib/externalRelay/dmTask.ts` | changed: the configured public origin comes first |
| Owner's file confirmation link in a Telegram tool answer | `src/lib/telegram/bot/http.ts`, `src/lib/mcp/bindings.ts` | changed: the server process names its origin, because the MCP process does not hold the setting |
| Push notices | `src/lib/push.ts` | unchanged: a path, opened on the origin that subscribed |
| Conversation, task and board links in the page | `src/components/kanban/KanbanBoard.tsx`, `src/lib/accounts/identity.ts` | unchanged: a fragment, or the page's own `location.origin` |
| Sign-in redirect for a member without a workspace | `src/lib/team/gate.ts` | unchanged: Next.js sends a same-host proxy redirect as a relative path |
| GitHub App connection | `src/lib/forge/appConnectForm.ts` | unchanged: links go to GitHub only, and the App has no callback here |
| Claude sign-in | `src/lib/accounts/claudeLogin.ts` | unchanged: an allowlisted provider page, finished with a code |
| Codex and Copilot sign-in | `src/lib/accounts/codexAppServer.ts`, `src/lib/accounts/copilotLogin.ts` | unchanged: device codes on the provider's page |
| Linked installs | `src/lib/links/self.ts`, `src/lib/links/client.ts` | unchanged: the address each install saved and checked |
| Phone access QR | `src/lib/access/phoneAccess.ts` | unchanged: the tailnet address is what that feature publishes |

## Addresses that stay on loopback

| Address | Why |
| --- | --- |
| `http://127.0.0.1:<port>/auth/callback` for Sign in with ChatGPT | the provider accepts this redirect only (`sign-in-with-chatgpt.md` §4.3); a remote browser pastes the address or uses a tunnel |
| The control address agents and the MCP server call (`src/lib/mcp/controlEndpoint.ts`) | a process on the same machine |
| The address in the reverse-proxy snippet (`src/lib/links/proxySnippet.ts`) | the proxy's own upstream on the same machine |
| "Open http://127.0.0.1:…" in the start log (`src/lib/viewerInstrumentation.ts`) and the snapshot example in `src/app/api/agent/route.ts` | read in a terminal on the same machine |
| Synthetic `http://localhost` request URLs inside the server | never leave the process |
