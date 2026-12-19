# Observer MCP with OAuth

A read-only MCP endpoint a person adds to their own MCP client, such as a
Claude custom connector, to read the board, Legatus decisions, lifecycle
events, deployments and pull requests without a browser. It changes nothing.

The endpoint is `/api/observer/mcp` on the configured public origin
(`DELEGATUS_PUBLIC_ORIGIN`; the legacy `LLV_PUBLIC_ORIGIN` still works, and
the Delegatus name wins when both are set). The existing
`/api/mcp` is untouched.

## 1. Transport

`src/lib/mcp/observer/http.ts`, served by `src/app/api/observer/mcp/route.ts`.
Streamable HTTP without sessions, like `src/lib/mcp/http.ts`: each POST builds
a server and a transport for itself and answers in JSON
(`enableJsonResponse`); GET and DELETE answer 405. Every tool carries
`readOnlyHint: true`.

## 2. Authorization server

`src/lib/oauth/server.ts`, OAuth 2.1 for public clients only.

| Path | What |
|---|---|
| `/.well-known/oauth-protected-resource/api/observer/mcp` | RFC 9728. `resource` is the exact endpoint URL; `authorization_servers` is the public origin. |
| `/.well-known/oauth-authorization-server` | RFC 8414. `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none"]`, `client_id_metadata_document_supported: true`, scopes `delegatus.read` and `offline_access`. |
| `/oauth/register` | Dynamic client registration (RFC 7591), JSON. |
| `/oauth/authorize` | The consent page over the member's session cookie. |
| `/oauth/token` | Form-encoded. `authorization_code` with PKCE (S256) and `resource`; `refresh_token` with rotation. |
| `/oauth/revoke` | RFC 7009. A refresh token ends its whole grant. |

Without a token the endpoint answers 401 with
`WWW-Authenticate: Bearer resource_metadata="…", scope="delegatus.read"`.

A client may register only redirect URIs from an allowlist: Claude's hosted
callback (`https://claude.ai/api/mcp/auth_callback`) and a loopback callback,
`http://localhost` or `http://127.0.0.1` on any port, path `/callback` (or
`/oauth/callback`, the MCP Inspector's). At authorization an https redirect
must equal a registered one exactly. A loopback http redirect matches a
registered one with the same scheme, host and path on any port (RFC 8252
§7.3): Claude Code's published document registers `http://localhost/callback`
and `http://127.0.0.1/callback` and listens on an ephemeral port. The code is
bound to the exact redirect used at authorization, and the token request must
repeat it.

Tokens are opaque random values; the team store keeps only their sha256. An
access token lives one hour. A refresh token lives 30 days from its issue and
is replaced on every use, so a grant ends after 30 days without use, and at
most 180 days after consent. A replayed authorization code or a spent refresh
token revokes the whole grant (RFC 9700 §4.5); the replay answers
`invalid_grant`. An authorization code lives ten minutes and is spent by its
first exchange, including a failed one.

Discovery is a constant answer; the token endpoint does one keyed SQLite
transaction. Both answer well under a second.

## 3. Clients

`src/lib/oauth/clients.ts`. A client names itself one of two ways:

- **Registration**: a POST to `/oauth/register` stores a public client with an
  opaque id and the allowed subset of its redirect URIs. Registrations that
  never received a grant are dropped after a day, and at most 200 are kept.
- **Client ID Metadata Document**: the `client_id` is an https URL whose
  document names the client and its redirect URIs. It is fetched only for a
  signed-in member on the consent page, never from a private, loopback,
  link-local or otherwise non-public address (every resolved address is
  checked, and the connection goes to the checked address), at most 64 KiB,
  within five seconds, without following redirects. A fetched document is
  reused for a day.

## 4. Principal

The principal is the member who consented. Every call reads the token, its
grant and the member again from the team store, as `verifySessionValue` reads
a session: a revoked grant, an expired token, or a member who is suspended or
removed answers 401. Projects are filtered through
`workspaceScope(member).access()`; `canAct` is never consulted, because
nothing here acts.

## 5. Tools

`src/lib/mcp/observer/tools.ts`, over the in-process reads in
`src/lib/mcp/observer/sources.ts`:

| Tool | Read |
|---|---|
| `list_projects` | The voice companion's project directory, filtered by reach. |
| `list_cards` | `list_tasks` (full rows, hidden cards included) cut to a compact row with `hold`, `dueAt`, `statusBy` and `board`. |
| `get_card` | `get_task` with its work links. |
| `list_waiting_on_owner` | `readNeedsYou` for the project, plus open cards whose `hold.kind` is `operator`. |
| `legatus_decisions` | `readLegatusDecisions`, with a `since` filter. Members see decisions of their projects only. |
| `legatus_status` | `legatusScreenRead` with the member's reach. |
| `orchestrator_messages` | The project seat's conversation through `conversation_messages`; text cut at 600 characters unless `full: true`. Members need the seat-transcript route's file access, and never read the Legatus seat. |
| `events_since` | The lifecycle journal as a query: no subscriber cursor is read or moved. Filters by `at`, `afterSeq`, project, pipeline and type. |
| `deployments` | `deployment_status`, read in-process from the deployment routes. Installation-wide, so owner only. |
| `list_pull_requests` | The forge cache (`forgeCacheView`) for each readable project's GitHub repository. No forge call is made. |

Pages follow `list_tasks`: a `limit` and a `nextCursor`. String output passes
through the hardened secret redaction before it leaves.

## 6. Perimeter

Only on the configured public origin. The runtime host's trusted local entry
rewrites `Authorization` for a loopback Host (`src/runtime-host/deploymentProxy.ts`),
so a bearer read there could be the operator's own key; every OAuth path and
the endpoint answer 404 on any other Host.

`src/proxy.ts` and `src/lib/team/gate.ts` admit the exact public paths without
the access key or a member session, beside the sign-in endpoints; the consent
page passes the identity gate and reads the session itself. The observer
endpoint's gate decision is `oauth-bearer` (`src/lib/team/workspaceRoutes.ts`).
An OAuth token matches no access key and no cookie, so it opens no other route.

A token may make 60 calls a minute; the count is stored with the token, so it
survives a restart and is shared by every Viewer process. Issuance, refusals,
revocations and every tool call are audited in `oauth_audit` without any token
value.

Team → Sessions lists **Connected applications**: a member's own, everyone's
for the owner. Disconnecting revokes the grant and every token it holds.

## 7. Storage

Five tables in `team.sqlite`: `oauth_clients`, `oauth_codes`, `oauth_grants`,
`oauth_tokens`, `oauth_audit`. The team store's schema number stays 1, as
`docs/design/workspaces.md` requires for added tables: raising it would make
the release before refuse the file on rollback, which is a sign-in outage, and
an older release ignores tables it does not know.

## 8. Operator guide (Ukrainian)

Інструкція для власника: як додати конектор Delegatus у Claude після деплою.

Передумови: у середовищі Delegatus задано `DELEGATUS_PUBLIC_ORIGIN` (публічна
https-адреса) і ключ доступу; ви ввійшли в Delegatus як учасник команди. Стару
назву `LLV_PUBLIC_ORIGIN` Delegatus теж читає; якщо задано обидві, діє
`DELEGATUS_PUBLIC_ORIGIN`. Без ключа доступу адресу не прийнято, і сторінки OAuth
відповідають 404. Після того як ви додали змінну (наприклад, у `service.env`),
перезапустіть службу Delegatus повністю: деплой нового випуску зберігає
середовище запущеної служби, тож нової змінної не побачить. URL конектора —
`<публічна адреса>/api/observer/mcp`, точно так, без скісної риски в кінці.

**Шлях A — опублікована особа Claude (CIMD, рекомендовано)**

1. Claude → Customize → Connectors → Add → «Add custom connector».
2. Name: Delegatus. URL: `<публічна адреса>/api/observer/mcp`. OAuth client:
   «Use Claude's published identity».
3. Add, потім Connect. Claude відкриє сторінку «Підключення застосунку» на вашому
   Delegatus; якщо ви не ввійшли, спершу буде сторінка входу, а після неї
   повернення сюди.
4. Перевірте рядок «Застосунок опублікований на claude.ai» і натисніть
   «Дозволити читання».
5. У новій розмові увімкніть конектор і попросіть, наприклад, «покажи картки, що
   чекають на мене»: має спрацювати `list_waiting_on_owner`.

**Шлях B — динамічна реєстрація (DCR)**

1. Кроки ті самі, що в A, але в пункті 2 оберіть OAuth client «Register
   automatically»: Claude зареєструється сам через `/oauth/register`.
2. На сторінці згоди буде «Цю назву застосунок дав собі сам»; далі «Дозволити
   читання».
3. Реєстрація без згоди зникає за добу.

**Що вміє конектор (лише читання):** `list_projects`, `list_cards`, `get_card`,
`list_waiting_on_owner`, `legatus_decisions`, `legatus_status`,
`orchestrator_messages`, `events_since`, `deployments` (лише власнику),
`list_pull_requests`.

**Відключення:** Delegatus → Команда → Сеанси → «Підключені застосунки» →
«Відключити». Токени перестають діяти одразу. Доступ також завершується, коли
учасника вилучено.

**Якщо не підключається:** 404 на `/.well-known/...` — запит прийшов на адресу,
відмінну від `DELEGATUS_PUBLIC_ORIGIN`; `invalid_target` — URL конектора
відрізняється від точного; 429 — понад 60 викликів за хвилину на один токен.
