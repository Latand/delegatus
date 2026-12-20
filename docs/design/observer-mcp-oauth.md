# External MCP with OAuth

An MCP endpoint a person adds to their own MCP client, such as a Claude custom
connector or Claude Code, to read and manage Delegatus from a second agent
without a browser. A grant carries one of two levels:

- `delegatus.read`: ten read-only observer tools over the board, Legatus
  decisions, lifecycle events, deployments and pull requests (§5). They change
  nothing.
- `delegatus.manage`: those ten plus every tool of the Delegatus MCP server
  agents use (tasks, pipelines, messages, forms, seats, deployments, accounts
  and bindings, and whatever is added there later), acting as the member who
  consented (§4, §5.1).

The endpoint is `/api/observer/mcp` on the configured public origin
(`DELEGATUS_PUBLIC_ORIGIN`; the legacy `LLV_PUBLIC_ORIGIN` still works, and
the Delegatus name wins when both are set). The existing
`/api/mcp` is untouched.

## 1. Transport

`src/lib/mcp/observer/http.ts`, served by `src/app/api/observer/mcp/route.ts`.
Streamable HTTP without sessions, like `src/lib/mcp/http.ts`: each POST builds
a server and a transport for itself and answers in JSON
(`enableJsonResponse`); GET and DELETE answer 405. Every observer tool
carries `readOnlyHint: true`. A management grant's server also registers the
Delegatus tools through `registerViewerMcpTools` (`src/lib/mcp/server.ts`),
the same registration the agents' stdio server and `/api/mcp` use, over the
same tool service as `/api/mcp`, so their schemas, receipts, policy and
workspace fence are the agents'.

## 2. Authorization server

`src/lib/oauth/server.ts`, OAuth 2.1 for public clients only.

| Path | What |
|---|---|
| `/.well-known/oauth-protected-resource/api/observer/mcp` | RFC 9728. `resource` is the exact endpoint URL; `authorization_servers` is the public origin. |
| `/.well-known/oauth-authorization-server` | RFC 8414. `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none"]`, `client_id_metadata_document_supported: true`, scopes `delegatus.read`, `delegatus.manage` and `offline_access`. |
| `/oauth/register` | Dynamic client registration (RFC 7591), JSON. |
| `/oauth/authorize` | The consent page over the member's session cookie. |
| `/oauth/token` | Form-encoded. `authorization_code` with PKCE (S256) and `resource`; `refresh_token` with rotation. |
| `/oauth/revoke` | RFC 7009. A refresh token ends its whole grant. |

Without a token the endpoint answers 401 with
`WWW-Authenticate: Bearer resource_metadata="…", scope="delegatus.read delegatus.manage"`,
so a client that follows the MCP authorization spec asks for management. Every
grant carries `delegatus.read`: a request without a scope gets read only, and
`delegatus.manage` adds read. Grants made before management existed keep
their read scope and their ten tools. A read grant that calls a Delegatus tool
gets 403 with `error="insufficient_scope"` and the same scope, before anything
runs; a client that supports step-up connects again, and the person sees the
management consent page.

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

The principal is the member who consented. Every request reads the token, its
grant and the member again from the team store, as `verifySessionValue` reads
a session: a revoked grant, an expired token, or a member who is suspended or
removed answers 401.

The observer tools filter projects through `workspaceScope(member).access()`.

A Delegatus tool call under a management grant runs as an authenticated HTTP
caller whose `oauthMember` names the member and the grant
(`src/lib/mcp/callerContext.ts`). It presents no launch capability and names
no conversation, so it is never an orchestrator seat or a stage:
`attentionCallerAuthority` resolves it as the operator's kind of caller with
no conversation (`root`, `conversationId: null`), and every tool that needs a
seat, a stage or a launch (`stage_report`, `recorded_check`, `issue_report`,
`legatus_decide`, `deploy_exact_sha`, seat-only Telegram and browser grants,
…) answers its existing refusal.
Before each call the endpoint reads the grant, its scope and the member again,
so a disconnect between two calls of one batch ends the next one
(`oauth_grant_inactive`).

`withWorkspaceMcpFence` turns `oauthMember` into a workspace principal, read
from the team store at every check:

- the active owner gets none, which is installation reach: everything the
  owner can do;
- another member gets `MEMBER_WORKSPACE_SET`, the projects where
  `workspaceScope(member).canAct()` holds, across all their workspaces, as a
  member's Legatus seat does. Every project, task, pipeline, conversation and
  path argument and every project in an answer must be one of them; a board
  collection must name its project. Removing the member from a workspace
  takes effect on the next call.

A launch inherits the reach of the conversation that starts it, and this
caller has none to lend. So a member other than the owner cannot call
`spawn_agent`, `create_orchestrator`, `rotate_orchestrator`,
`ask_orchestrator_in_parallel` or `conversation_migration` here, nor the two
prototype-review tools whose routes judge a launch capability.
`create_pipeline` binds the pipeline to the member (`workspaceMemberId`), as
`/api/pipelines` does for a member's request. Receipts and page cursors belong
to the grant, so a retry under the same `clientRequestId` answers the first
call. Records written by these tools carry the agent attribution every MCP
call carries, with no conversation; the person is named in the audit (§6).

## 5. Observer tools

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

### 5.1 Delegatus tools

A management grant lists every name in `MCP_TOOL_NAMES` with the schemas and
descriptions agents see, and answers them through the shared tool service
(`productionService` in `src/lib/mcp/http.ts`). Task tools go through the
same task executor; the caller, `oauthMember` included, crosses into it with
the call.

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

A read token may make 60 calls a minute, a management token 240; the count
is stored with the token, so it survives a restart and is shared by every
Viewer process. Management is raised because an agent steering the board reads
and writes in bursts: a page of cards, then a `get_task` and an `update_task`
for several of them in one parallel batch. Four calls a second over a minute
covers that and still stops a runaway loop within the minute. Issuance,
refusals, revocations and every tool call are audited in `oauth_audit`
without any token value. A Delegatus tool that changes state is recorded as
`mutation` with its tool, the member, the project it named or answered about,
the outcome and a refusal's code; its arguments are never recorded.

Team → Sessions lists **Connected applications**: a member's own, everyone's
for the owner. Disconnecting revokes the grant and every token it holds.

## 7. Storage

Five tables in `team.sqlite`: `oauth_clients`, `oauth_codes`, `oauth_grants`,
`oauth_tokens`, `oauth_audit`. Management added no column: the scope is the
grant's existing `scope` text and `mutation` is a new value of the audit's
`event` text. The team store's schema number stays 1, as
`docs/design/workspaces.md` requires for added tables: raising it would make
the release before refuse the file on rollback, which is a sign-in outage, and
an older release ignores tables it does not know.

## 8. Operator guide (Ukrainian)

Інструкція для власника: як підключити Delegatus до Claude (або іншого
MCP-клієнта), щоб другий агент міг читати й керувати.

Передумови: у середовищі Delegatus задано `DELEGATUS_PUBLIC_ORIGIN` (публічна
https-адреса) і ключ доступу; ви ввійшли в Delegatus як учасник команди. Стару
назву `LLV_PUBLIC_ORIGIN` Delegatus теж читає; якщо задано обидві, діє
`DELEGATUS_PUBLIC_ORIGIN`. Без ключа доступу адресу не прийнято, і сторінки OAuth
відповідають 404. Після того як ви додали змінну (наприклад, у `service.env`),
перезапустіть службу Delegatus повністю: деплой нового випуску зберігає
середовище запущеної служби, тож нової змінної не побачить. URL конектора —
`<публічна адреса>/api/observer/mcp`, точно так, без скісної риски в кінці.
Нижче замість адреси для прикладу стоїть `https://delegatus.example.com`.

**Два рівні доступу**

- **Керування** (`delegatus.manage`). Конектор отримує всі інструменти
  Delegatus MCP, ті самі, що в агентів усередині: задачі, конвеєри,
  повідомлення агентам і оркестраторам, форми та відповіді на них, місця
  оркестраторів, деплої, акаунти й прив'язки, а також усе, що з'явиться там
  пізніше. Він діє від вашого імені: власник може все, що може власник в
  інтерфейсі; інший учасник — лише те, що дозволяють його робочі простори.
  Саме цей рівень Claude просить за замовчуванням.
- **Лише читання** (`delegatus.read`). Десять інструментів спостерігача
  (список нижче). Конектори, підключені до цієї зміни, мають саме цей рівень
  і далі працюють як раніше.

**Шлях A — опублікована особа Claude (CIMD, рекомендовано)**

1. Claude → Customize → Connectors → Add → «Add custom connector».
2. Name: Delegatus. URL: `https://delegatus.example.com/api/observer/mcp`.
   OAuth client: «Use Claude's published identity».
3. Add, потім Connect. Claude відкриє сторінку «Підключення застосунку» на вашому
   Delegatus; якщо ви не ввійшли, спершу буде сторінка входу, а після неї
   повернення сюди.
4. Сторінка прямо скаже: «просить керувати Delegatus від вашого імені» і що
   застосунок діятиме як ви. Перевірте рядок «Застосунок опублікований на
   claude.ai» і натисніть «Дозволити діяти від мого імені».
5. У новій розмові увімкніть конектор і попросіть, наприклад, «створи картку в
   проєкті X з терміном на завтра»: має спрацювати `create_task`.

**Шлях B — динамічна реєстрація (DCR)**

1. Кроки ті самі, що в A, але в пункті 2 оберіть OAuth client «Register
   automatically»: Claude зареєструється сам через `/oauth/register`.
2. На сторінці згоди буде «Цю назву застосунок дав собі сам»; далі
   «Дозволити діяти від мого імені».
3. Реєстрація без згоди зникає за добу.

**Claude Code:** `claude mcp add --transport http delegatus
https://delegatus.example.com/api/observer/mcp`, потім `/mcp` → delegatus →
Authenticate; у браузері відкриється та сама сторінка згоди.

**Як перейти з читання на керування.** Конектор, підключений раніше, має лише
читання. Коли агент спробує змінити щось, Delegatus відповість, що бракує
`delegatus.manage`. Відключіть застосунок (нижче) і підключіть його знову:
нова згода дасть керування.

**Що вміє конектор**

- Читання (обидва рівні): `list_projects`, `list_cards`, `get_card`,
  `list_waiting_on_owner`, `legatus_decisions`, `legatus_status`,
  `orchestrator_messages`, `events_since`, `deployments` (лише власнику),
  `list_pull_requests`.
- Керування: усі інструменти Delegatus MCP, наприклад `list_tasks`,
  `create_task`, `update_task`, `create_pipeline`, `pipeline_action`,
  `get_pipeline`, `send_message`, `send_message_to_orchestrator`,
  `read_prototype_review`, `dismiss_attention`, `deployment_status`,
  `account_limits`, `account_project_binding`, `role_presets`. Рішення
  конвеєра відповідається через `pipeline_action` з `resolve-decision`.
- Конектор — це ви, а не агент і не оркестратор. Інструменти, які має право
  викликати лише етап конвеєра, місце оркестратора, Legatus чи запуск
  деплоєра (`stage_report`, `recorded_check`, `issue_report`,
  `legatus_decide`, `deploy_exact_sha` тощо), відповідають відмовою, як і
  для будь-кого без такого місця.
- Учасник, який не є власником, не може через конектор запускати агентів чи
  призначати оркестраторів (`spawn_agent`, `create_orchestrator`,
  `rotate_orchestrator`, `ask_orchestrator_in_parallel`,
  `conversation_migration`); конвеєр, який він створює, прив'язується до його
  робочих просторів. Списки дошки він читає, називаючи проєкт.

**Повторний виклик.** Кожна зміна приймає `clientRequestId`. Якщо відповідь
загубилася, повторіть виклик з тим самим ключем: Delegatus поверне першу
відповідь і не виконає дію вдруге.

**Журнал.** Кожна зміна записується в журнал OAuth: інструмент, хто (учасник),
проєкт, результат. Аргументи, тексти й токени не записуються.

**Відключення:** Delegatus → Команда → Сеанси → «Підключені застосунки» →
«Відключити». Токени перестають діяти одразу, навіть посеред пакета викликів.
Доступ також завершується, коли учасника вилучено.

**Якщо не підключається:** 404 на `/.well-known/...` — запит прийшов на адресу,
відмінну від `DELEGATUS_PUBLIC_ORIGIN`; `invalid_target` — URL конектора
відрізняється від точного; 403 `insufficient_scope` — застосунок має лише
читання, підключіть його знову; 429 — понад 60 викликів за хвилину на токен
читання або понад 240 на токен керування.
