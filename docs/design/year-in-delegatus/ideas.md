# Year in Delegatus («Рік із Delegatus») — Ideas & Presentation Directions

**Originating requirement (2026-12-20, operator chat request):**
Build a playful, Spotify-Wrapped-style «Year in Delegatus» («Рік із Delegatus») experience inside the Delegatus web UI with entertaining, truthful facts and strong visualisations, ending on a shareable summary card. The ideas stage brainstorms candidate facts and presentation directions; the subsequent critique and build stages select the winning direction and implement it.

**Scope & guardrails anchored from the pinned specification:**
- **In-product story:** a short sequence of full-screen cards the operator steps through (desktop click/keyboard and phone tap/swipe), each presenting one true, runtime-computed fact with a visualisation, ending on a shareable summary card.
- **Entry point:** an item inside an existing menu (the app header `⋯` menu in `src/components/headerMenu/headerMenuModel.ts` and/or a link from the Activity page header); **zero new permanent chrome on the main board**.
- **Truthfulness & bounded reads:** every number is computed at runtime from this installation's local records with bounded/indexed queries and request-level caching (never scanning a whole store on a tick or poll). If a fact has no data on an installation, that card is omitted rather than fabricated.
- **Visual language:** Delegatus's real components and dark theme tokens (`src/styles/tokens.css`, `--surface-board` / `--surface-card` / `--border-default`, engine & model glyph tokens, `--mark-*` dataviz palette). **No liquid glass.** Status, where shown, is a dot (`CoverageDot` / `AccountStatusDot`).
- **Privacy boundary:** the shareable summary card carries **no account names, emails, ids, hostnames, or file paths**. Accounts are named solely by **engine and plan tier** (e.g., `Claude Max`, `Codex Pro`). Copy ships in Ukrainian and English through `src/lib/i18n/uk.ts` and `src/lib/i18n/en.ts`.

---

## 0. Verified Local Data Inventory (What This Installation Actually Records)

Every candidate fact below rests on persisted stores verified in this repository. Retention boundaries are flagged upfront so no annual fact accidentally queries a short-TTL store.

| Store / Path | Primary Code | Key Tables / Collections / Fields | Retention & Read Bound |
|---|---|---|---|
| `<state>/activity/records.sqlite` | `src/lib/activity/store.ts`, `method.ts` | `activity_inputs` (`at`, `project`, `kind`, `surface`, `conversation`, `author`); `activity_turns` (`conversation`, `project`, `engine`, `role`, `pipeline`, `stage`, `start`, `end`) | Permanent (no TTL expiry). Indexed on `(host, at)` and `(host, "end", start)`. |
| `<state>/activity/records.sqlite` (tokens) | `src/lib/activity/tokenStore.ts`, `tokenReport.ts`, `tokenPrices.ts` | `usage_days` & `usage_summaries` (`day`, `week`, `dimension`, `key`, `model`, `tier`, `engine`, `requests`, `input`, `cache_read`, `cache_write`, `cache_write_1h`, `output`, `reasoning`); `task_limit_spend` | **760 days (~2 years)** on `usage_days` / `usage_summaries`. Indexed on primary key; fast aggregate reads. *(Do **not** use `usage_hours` for full-year totals: `USAGE_RETENTION_DAYS = 92`.)* |
| `<state>/state.sqlite` — `pipelines` & `pipelines_archive` | `src/lib/pipelines/store.ts`, `types.ts`, `accounting.ts`, `src/lib/forge/postMerge.ts` | Active + archived pipelines: `project`, `createdAt`, `closedAt`, `state`, `stages[]`, `runs[].attempts[]` (`startedAt`, `completedAt`, `effectiveRole`, `executionRuntime`, `activatedBy`, `verdict.rankedFindings`, `outOfMemory`, `providerRecoveries`, `usageLimitedAccounts`, `commitRepair`, `publicationRepair`, `runtimeSwitches`, `accounting.time`), `merge` (`state`, `by`, `prNumber`, `mergedAt`, `method`, `updates`, `recovery`), `reviewGrants`, `decisionAnswers`, `taskFinishes`, `refreshOf` | Permanent across `pipelines` + `pipelines_archive`. Read once per year-summary computation and cached by collection revision. |
| `<state>/state.sqlite` — `tasks` | `src/lib/tasks/store.ts`, `types.ts`, `accounting.ts` | `id`, `project`, `status`, `createdAt`, `doneAt`, `priority`, `color`, `steps[]`, `assignments[]`, `proactive`, `finding.count`, `prototypeReviews[]`, `statusBy`, `accounting.holds[]` | Permanent. Read once per cached summary generation. |
| `<state>/state.sqlite` — `operator_decisions` & `operator_decision_revisions` | `src/lib/decisions/schema.ts` | Indexed SQL tables: `project`, `asked_at`, `answered_at`, `answered_by`, `answered_via` (`viewer`/`telegram`/`legatus`/`autonomy`/`deadline`), `outcome`, `chose_recommended` | Permanent. Direct SQL `COUNT`/`AVG`/percentile aggregation. |
| `<state>/state.sqlite` — `project_catalog` | `src/lib/scanner/projectCatalogStore.ts`, `describe.ts` | Every on-disk transcript across all engines (`claude`, `codex`, `copilot`, `antigravity`, `opencode`, `openclaw`, `shell`): `project`, `projectName`, `engine`, `kind`, `size`, `mtimeMs`, `sessionStartedAt`, `nativeParentThreadId`, `nativeForkSourceThreadId`, `worktree` | Reflects all transcripts currently on disk. |
| `<state>/state.sqlite` — `role_memory` | `src/lib/memory/roleStore.ts`, `roleTypes.ts` | Learned rules (`scope`, `state`, `operatorCorrection`, `source.origin`, `source.fixRound`, `createdAt`, `reason`) | Permanent (archived/merged rules kept for history). |
| `<state>/state.sqlite` — `orchestrator_seats` | `src/lib/orchestrator/seatStore.ts`, `seatRecords.ts` | Active seats, monotonic `seatEpoch` per project, `designatedAt`, `activatedAt`, `triggeredBy`, terminal history (capped at 50 per project) | `seatEpoch` is an exact monotonic counter even past the 50-row history cap. |
| `<state>/state.sqlite` — `accounts` | `src/lib/accounts/accountsStore.ts`, `contracts.ts` | Maps `accountId` → `{ engine, auth.plan }` | Used strictly to map `accountId` to sanitized `engine + plan tier` labels; never emits names, emails, or ids. |
| `<state>/registry.sqlite` | `src/lib/agent/registry.ts`, `registryArchive.ts` | `registry_hot_rows` + `registry_cold`/`registry_archive` (`registry_records` view): permanent launch, model, migration, handoff, and `telegramReport` metadata | No time-based expiry. Use only bounded indexed queries if needed. |
| `<state>/self-update/history.jsonl` & `deployments.json` | `src/lib/selfUpdate/history.ts`, `deployments.ts` | Self-updates (`at`, `by`: `operator`/`auto`/`seat`, `kind`: `apply`/`build`/`restart-web`/`restart-host`, `outcome`: `done`/`failed`/`fell-back`) and checkout deployments (`phase`: `succeeded`/`rolled-back`/`failed`) | `history.jsonl` trims to last 500 entries once >1,000 lines; if oldest entry is mid-year, label honestly as «at least N since <date>». |

**Explicitly excluded for full-year totals (short retention / rolling caps):**
- `limits_history` (`RETENTION_S = 8 days` in `src/lib/limitsHistoryStore.ts`) — cannot tell an annual quota story.
- `voiceCompanion` call journals (`CALL_RETENTION_MS = 30 days`, max 50 calls in `src/lib/voiceCompanion/retention.ts`) — use `activity_inputs WHERE kind = 'voice'` instead for full-year voice counts.
- `telegram` daily reports history (`TELEGRAM_REPORT_HISTORY_LIMIT = 60` in `src/lib/telegram/reportContracts.ts`) — rolling 60 runs only.
- `lifecycle_journal` (`LIFECYCLE_JOURNAL_CAPACITY = 2_000` in `src/lib/lifecycle/journal.ts`) — rolling event buffer.
- `usage_hours` (`USAGE_RETENTION_DAYS = 92` in `src/lib/activity/tokenStore.ts`) — use `usage_days` / `usage_summaries` instead.

---

## 1. Candidate Fun Facts (36 Grounded Facts)

Every fact below is scoped to the selected calendar year `YYYY` in the installation's configured timezone (`activity/settings` `tz`, defaulting to `Europe/Kyiv`). Each includes a drop condition so sparse installations never show empty or awkward cards.

### Cluster A — Time, Rhythm & Leverage

#### 1. Total Agent-Hours & Your Multiplier
- **UK:** «Ти працював годину — флот допрацював ще {ratio}×»
- **EN:** "For every hour you spent, your fleet put in {ratio}× more"
- **Measures:** Total summed wall-clock duration of all agent turns (`sum(end - start)`), total human active hours (via `activityReport` in `src/lib/activity/method.ts`), and the leverage multiplier `agentHours / humanHours`. *(Drop if `agentHours < 1`.)*
- **Source record:** `activity/records.sqlite` → `activity_turns` (`start`, `end`) + `activity_inputs` (`at`) through `src/lib/activity/method.ts`.
- **Why it is delightful:** Translates abstract background execution into a visceral superpower ("you effectively had a team of N working beside you all year").

#### 2. The Night Shift («Поки ти спав»)
- **UK:** «Поки ти спав, агенти відпрацювали {hours} годин без нагляду»
- **EN:** "While you slept, your agents logged {hours} unattended hours"
- **Measures:** Total unattended agent hours (outside human engagement episodes, specifically during local night hours 00:00–07:00, plus overall unattended share of all agent time). *(Drop if unattended hours < 1.)*
- **Source record:** `activity/records.sqlite` → `activity_turns` + `activity_inputs`, using the existing `unattendedMs` partition in `src/lib/activity/method.ts`.
- **Why it is delightful:** Delegatus's core promise is delegation that keeps moving when the operator closes the laptop; seeing how many full workweeks happened overnight feels magical.

#### 3. The Night Owl Hour (Human vs. Fleet Peak)
- **UK:** «Твоя година піку — {humanHour}:00. Агенти прокидались о {agentHour}:00»
- **EN:** "Your peak hour was {humanHour}:00. Your agents peaked at {agentHour}:00"
- **Measures:** Mode of local clock hour (0–23 in `tz`) for operator `activity_inputs` vs. mode of local clock hour for unattended `activity_turns`, plus the latest/earliest human prompt timestamp of the year. *(Drop if < 20 inputs.)*
- **Source record:** `activity/records.sqlite` → `activity_inputs.at` and `activity_turns.start..end` bucketed by `tz`.
- **Why it is delightful:** The playful contrast between when *you* issue orders and when *your fleet* hits maximum burn reveals your real circadian rhythm.

#### 4. The Busiest Day of the Year
- **UK:** «Найгарячіший день року: {date} — {agentHours} год роботи агентів за одну добу»
- **EN:** "Your wildest day: {date} — {agentHours} agent-hours packed into 24 hours"
- **Measures:** Calendar day with the highest total agent-hours (with secondary stats for that same day: human inputs, pipelines merged, and tokens burned). *(Drop if < 3 active days.)*
- **Source record:** `activity/records.sqlite` → `activity_turns` + `activity_inputs` + `usage_summaries` (`dimension = 'all'`).
- **Why it is delightful:** Packs more than 24 hours of agent work into a single 24-hour calendar day — immediately evokes "what on earth were we shipping that day?!"

#### 5. Peak Fleet Concurrency («Усі на палубу»)
- **UK:** «Рекорд паралелізму: {maxConcurrent} агентів працювали одночасно»
- **EN:** "All hands on deck: {maxConcurrent} agents running at the exact same second"
- **Measures:** Maximum number of distinct `conversation` intervals overlapping at any single millisecond (simple `O(N log N)` sweep-line over `(start, +1)` and `(end, -1)`), plus the date/time of that peak. *(Drop if `maxConcurrent < 2`.)*
- **Source record:** `activity/records.sqlite` → `activity_turns` (`conversation`, `start`, `end`).
- **Why it is delightful:** Almost nobody knows how wide their parallel agent swarm actually fanned out at peak chaos.

#### 6. The Marathon Agent (Longest Single Run)
- **UK:** «Марафонець року: один агент протримався {duration} без зупинки»
- **EN:** "The marathon runner: one agent kept going for {duration} straight"
- **Measures:** Longest single continuous agent turn (`end - start` in `activity_turns`) AND longest single pipeline stage attempt (`completedAt - startedAt`), reporting its role (`builder`, `reviewer`, `architect`, etc.) and engine/model (never private paths or prompts). *(Drop if longest < 5 min.)*
- **Source record:** `activity/records.sqlite` → `activity_turns` (`start`, `end`, `role`, `engine`) and `state.sqlite` → `pipelines` / `pipelines_archive` (`runs[].attempts[]`).
- **Why it is delightful:** Gives a heroic spotlight to the single most stubborn agent session of the year.

#### 7. Longest Active Streak
- **UK:** «Безперервна серія: {days} днів поспіль у роботі»
- **EN:** "Unstoppable streak: {days} days in a row with Delegatus"
- **Measures:** Longest consecutive calendar-day streak with at least one human input (and separately, longest streak of days with agent turns), plus total active days out of 365. *(Drop if streak < 3 days.)*
- **Source record:** `activity/records.sqlite` → distinct local days in `activity_inputs` and `activity_turns`.
- **Why it is delightful:** Classic Wrapped emotional anchor — instantly familiar and surprisingly revealing about weekend habits.

#### 8. Pocket Director (Phone & Voice Control)
- **UK:** «Режисер із кишені: {pct}% команд прийшли з телефону або голосом»
- **EN:** "Directed from your pocket: {pct}% of commands came from phone or voice"
- **Measures:** Breakdown of human inputs by `surface` (`desktop`, `phone`, `tablet`, `terminal`) and `kind === 'voice'`, highlighting total mobile + voice directives issued away from a desk. *(Drop if phone + voice inputs = 0.)*
- **Source record:** `activity/records.sqlite` → `activity_inputs` (`surface`, `kind`).
- **Why it is delightful:** Captures the uniquely Delegatus moment of approving a PR or steering an orchestrator while walking down the street.

#### 9. Quietest Day of the Week vs. Power Day
- **UK:** «{busiestWeekday} — твій день прориву, а {quietestWeekday} — день тиші»
- **EN:** "{busiestWeekday} was your power day; {quietestWeekday} was your day off"
- **Measures:** Mean agent-hours and human inputs grouped by day of week (Mon–Sun in `tz`). *(Drop if < 14 active days.)*
- **Source record:** `activity/records.sqlite` → `activity_turns` + `activity_inputs`.
- **Why it is delightful:** Exposes whether the operator is a Monday sprinter, a Thursday closer, or a secret Sunday builder.

---

### Cluster B — Engines, Models & Token Scale

#### 10. Engine Rivalry: Claude vs. Codex (and Guests)
- **UK:** «Дербі двигунів: Claude {claudePct}% проти Codex {codexPct}%»
- **EN:** "Engine derby: Claude {claudePct}% vs. Codex {codexPct}%"
- **Measures:** Share of agent-hours, turns, tokens, and pipeline stage attempts across engines (`claude`, `codex`, plus `antigravity` / `copilot` / `opencode` where present in `project_catalog` or `pipelines`). *(Drop if only 1 engine was ever used; replace with a «Loyalist» variant naming the one engine.)*
- **Source record:** `activity/records.sqlite` → `usage_summaries` (`dimension = 'engine'`) + `activity_turns` (`engine`); `state.sqlite` → `project_catalog` (`engine`) and `pipelines` (`effectiveRole.engine`).
- **Why it is delightful:** Every multi-engine operator has a hunch about which engine carries their fleet — seeing the actual scoreboard (especially when Claude leads turns while Codex leads tokens, or vice versa) is instant fun.

#### 11. Your Ride-or-Die Model (MVP Model)
- **UK:** «Твоя головна модель року: {model} — {sharePct}% усіх запитів»
- **EN:** "Your ride-or-die model: {model} — {sharePct}% of every request"
- **Measures:** Top-ranked model by total requests and by total tokens, plus top-3 model podium paired with Delegatus's native model glyphs (`Sol`, `Astra`, `Terra`, `Luna`, `Neon`, `Argon`, `Hydrogen`, `Flash`). *(Drop if no token records.)*
- **Source record:** `activity/records.sqlite` → `usage_summaries` (`dimension = 'model'`, `requests`, tokens).
- **Why it is delightful:** Mirrors Spotify's "Top Artist" card and showcases Delegatus's own celestial model glyphs (`src/components/kanban/modelGlyph.css`).

#### 12. The Token Ocean (and Library Equivalent)
- **UK:** «Океан токенів: {totalCompact} оброблено — і {outputCompact} написано з нуля»
- **EN:** "A token ocean: {totalCompact} processed — and {outputCompact} written from scratch"
- **Measures:** Total tokens (`input + cache_read + cache_write + cache_write_1h + output`) and pure generated `output` tokens, with a playful scale anchor (e.g. `outputTokens / 130_000` ≈ average 100k-word novels written). *(Drop if total tokens = 0.)*
- **Source record:** `activity/records.sqlite` → `usage_summaries` (`dimension = 'all'`).
- **Why it is delightful:** Raw billions of tokens feel abstract until you realize your fleet generated the equivalent of 400 novels of code and reviews.

#### 13. Cache Wizardry («Чемпіон дежавю»)
- **UK:** «Чемпіон дежавю: {cachePct}% контексту агенти згадали з кешу»
- **EN:** "Déjà vu champion: {cachePct}% of input came straight from cache"
- **Measures:** `cache_read / (input + cache_read + cache_write + cache_write_1h)` across the year. *(Drop if denominator = 0.)*
- **Source record:** `activity/records.sqlite` → `usage_summaries` (`dimension = 'all'`).
- **Why it is delightful:** Most operators are stunned to learn 85–95% of their token volume is cached context reuse rather than fresh prompts.

#### 14. The Deep Thinker (Reasoning Token Share)
- **UK:** «Тихий філософ: {reasoningCompact} токенів пішло лише на роздуми вголос»
- **EN:** "Lost in thought: {reasoningCompact} tokens spent just thinking before answering"
- **Measures:** Sum of `reasoning` tokens and its ratio to `output` tokens (`reasoning / output`), showing how much internal deliberation happened behind the scenes. *(Drop if `reasoning = 0`.)*
- **Source record:** `activity/records.sqlite` → `usage_summaries` (`dimension = 'all'`, `reasoning`, `output`).
- **Why it is delightful:** Turns invisible reasoning effort into a witty, human-relatable number ("your models thought twice as much as they spoke").

#### 15. Pedal to the Metal (Turbo / «Форсаж» Mode)
- **UK:** «Режим Форсаж: {fastPct}% запитів летіли на швидкому тарифі, {switches} перемикань на льоту»
- **EN:** "Pedal to the metal: {fastPct}% on fast tier, with {switches} live mid-turn switches"
- **Measures:** Share of requests/tokens in `usage_days` where `tier = 'fast'`, plus count of `runtimeSwitches` with `turbo` or `inPlace: true` across pipelines. *(Drop if fast requests = 0 and turbo switches = 0.)*
- **Source record:** `activity/records.sqlite` → `usage_days` (`tier`) + `state.sqlite` → `pipelines` / `pipelines_archive` (`runs[].attempts[].runtimeSwitches`).
- **Why it is delightful:** Celebrates Delegatus's signature «Форсаж» / Turbo mid-flight switching mechanic.

#### 16. Published API-Price Equivalent («Якби платив по лічильнику»)
- **UK:** «За публічними цінами API це потягнуло б на ~{usd}»
- **EN:** "At published API prices, that workload would have tallied ~{usd}"
- **Measures:** Sum of `apiCost(model, tier, counts)` over `usage_summaries WHERE dimension = 'price'`, using the existing `src/lib/activity/tokenPrices.ts` engine. Explicitly labeled as published API price equivalent (never actual spend), respecting the Activity Tokens honesty contract. *(Drop if priced tokens = 0.)*
- **Source record:** `activity/records.sqlite` → `usage_summaries` (`dimension = 'price'`) + `src/lib/activity/tokenPrices.ts`.
- **Why it is delightful:** Gives jaw-dropping financial context for subscription leverage without ever exposing billing secrets or inventing numbers.

#### 17. Engine & Plan Tier Workhorse (Privacy-Safe)
- **UK:** «Головна робоча конячка: {enginePlan} — {sharePct}% усього обсягу»
- **EN:** "Heaviest lifter: {enginePlan} — {sharePct}% of total workload"
- **Measures:** Token/request share aggregated by `{ engine, planTier }` ONLY (mapping each `accountId` in `usage_summaries WHERE dimension = 'account'` via `accounts` store's `auth.plan`, folding multiple accounts of the same engine+tier together so **zero account names, emails, or ids** ever appear). *(Drop if no account/plan data.)*
- **Source record:** `activity/records.sqlite` → `usage_summaries` (`dimension = 'account'`) joined server-side to `state.sqlite` → `accounts` (`auth.plan`, `engine`).
- **Why it is delightful:** Answers "which subscription tier actually carried my year?" while strictly honoring Acceptance Criterion #5.

#### 18. The Role Roster (Who Did the Heavy Lifting)
- **UK:** «Найзайнятіша роль у команді: {role} ({pct}% часу флоту)»
- **EN:** "Hardest-working role on the roster: {role} ({pct}% of fleet time)"
- **Measures:** Ranked breakdown of `activity_turns` duration and `usage_summaries` (`dimension = 'role'`) across `builder`, `reviewer`, `architect`, `orchestrator`, `legatus`, `verifier`, `visual-critic`, `merger`, `cleaner`. *(Drop if fewer than 2 named roles.)*
- **Source record:** `activity/records.sqlite` → `activity_turns` (`role`) + `usage_summaries` (`dimension = 'role'`, with `LEGATUS_SEAT_ROW` split).
- **Why it is delightful:** Often reveals a surprise — e.g., that reviewers and orchestrators quietly consumed almost as much time as builders!

---

### Cluster C — Pipelines, Shipping & Drama

#### 19. Pull Requests Merged by Agents («На автопілоті в main»)
- **UK:** «Агенти змерджили {merged} PR — із них {autoPct}% повністю на автопілоті»
- **EN:** "Your agents landed {merged} PRs — {autoPct}% completely on autopilot"
- **Measures:** Count of pipelines with `merge.state === 'merged'` in the year (`merge.mergedAt`), split by `merge.by === 'auto-merge'` vs. `merge.by === 'outside'`, plus favorite merge method (`squash`/`merge`/`rebase`). *(Drop if `merged = 0`.)*
- **Source record:** `state.sqlite` → `pipelines` + `pipelines_archive` (`merge.state`, `merge.by`, `merge.mergedAt`, `merge.method`).
- **Why it is delightful:** The ultimate proof of real software shipped — not just chats, but actual merged pull requests.

#### 20. Tasks Finished Without Lifting a Finger
- **UK:** «Закрито {doneTasks} задач — {autoClosed} із них пайплайни довели до Done самі»
- **EN:** "{doneTasks} board tasks closed — {autoClosed} moved to Done automatically"
- **Measures:** Count of board tasks with `doneAt` in the year, and how many were moved to `done` by a pipeline (`taskFinishes` with `outcome === 'moved'` or `statusBy.actor.kind === 'agent'`). *(Drop if `doneTasks = 0`.)*
- **Source record:** `state.sqlite` → `tasks` (`doneAt`, `statusBy`) + `pipelines` / `pipelines_archive` (`taskFinishes`).
- **Why it is delightful:** Quantifies the exact relief of opening the board and seeing cards already sitting in Done.

#### 21. The Longest Review Fight («Бій року у рев’ю»)
- **UK:** «Бій року: {rounds} раундів рев’ю і фіксів на одній лінії»
- **EN:** "Heavyweight bout: {rounds} back-and-forth review rounds on a single lane"
- **Measures:** Pipeline with the maximum count of `fail`-edge activations (`activatedBy.edge === 'fail'`) across its runs (plus total findings raised in that bout and whether it eventually merged/completed). Displays a sanitized short label (project name + PR number if merged, or anonymized stage count — never leaking private titles on the shareable card). *(Drop if max fail rounds < 2.)*
- **Source record:** `state.sqlite` → `pipelines` + `pipelines_archive` (`runs[].attempts[].activatedBy`, `reviewGrants`, `verdict.rankedFindings`).
- **Why it is delightful:** Every developer remembers the legendary feature where the reviewer refused to blink — turning it into a boxing-match stat is pure gold.

#### 22. The «Never Give Up» Lane (Most Retries & Still Won)
- **UK:** «Лінія, що не здалася: {attempts} спроб — і все одно дійшла до фінішу»
- **EN:** "Refused to quit: {attempts} total attempts on one lane — and it still shipped"
- **Measures:** Completed/merged pipeline with the highest total stage attempts (`sum(run.attempts.length)`), breaking down what it survived (review rounds, restarts, quota waits, publication repairs). *(Drop if no completed pipeline had > 3 attempts.)*
- **Source record:** `state.sqlite` → `pipelines` + `pipelines_archive` (`state`, `runs[].attempts[]`).
- **Why it is delightful:** Celebrates sheer autonomous grit — the lane that took every punch and landed green anyway.

#### 23. One-Shot Snipers (Clean First-Try Lanes)
- **UK:** «З першого пострілу: {cleanPct}% завершених ліній пройшли без жодного повернення»
- **EN:** "First-try snipers: {cleanPct}% of finished lanes passed with zero fail rounds"
- **Measures:** Percentage of `completed` pipelines where every stage passed on attempt 1 with zero `fail` edge traversals. *(Drop if < 5 completed pipelines.)*
- **Source record:** `state.sqlite` → `pipelines` + `pipelines_archive` (`state`, `runs[].attempts[]`).
- **Why it is delightful:** Balances the drama of the «Never Give Up» card with pride in how often the pipeline works cleanly on try one.

#### 24. The Comeback After a Red Main («Пожежник року»)
- **UK:** «Камбек після червоного main: {count} разів лікували збірку (рекорд — за {fastest})»
- **EN:** "Comeback after a red main: {count} recoveries — fastest green restore in {fastest}"
- **Measures:** Count of pipelines where `merge.recovery` triggered (`firstRedAt` present) and resolved (`resolvedAt` present), count of auto-spawned fix lanes (`fixPipelineId`) vs. reverts (`revertPr`), and minimum recovery time `resolvedAt - firstRedAt`. *(Drop if 0 recoveries.)*
- **Source record:** `state.sqlite` → `pipelines` + `pipelines_archive` (`merge.recovery` defined in `src/lib/forge/postMerge.ts`).
- **Why it is delightful:** Nothing feels more futuristic than watching your own agents notice they broke `main`, launch a recovery lane, and turn it green again.

#### 25. Bug Bounty Hall of Fame (Findings Caught Before Main)
- **UK:** «Спіймано до main: {total} зауважень рев’ю, зокрема {p0p1} критичних P0/P1»
- **EN:** "Caught before main: {total} review findings — including {p0p1} P0/P1 blockers"
- **Measures:** Total `verdict.rankedFindings` across all pipeline attempts, broken down by severity (`P0`, `P1`, `P2`, `P3`), and which role (`reviewer`, `visual-critic`, `verifier`, `prod-auditor`) caught the most blockers. *(Drop if 0 ranked findings.)*
- **Source record:** `state.sqlite` → `pipelines` + `pipelines_archive` (`runs[].attempts[].verdict.rankedFindings`, `effectiveRole.roleId`).
- **Why it is delightful:** Makes the invisible ROI of autonomous code review tangible — dozens or hundreds of real bugs that never reached production.

#### 26. Stopped at the Gate (Pre-Push & Publication Repairs)
- **UK:** «Гейт не пропустив халтуру: {repairs} авто-ремонтів перед пушем»
- **EN:** "Stopped at the door: {repairs} self-repairs triggered by publication gates"
- **Measures:** Count of attempts with `commitRepair` or `publicationRepair` or `publicationProducerRepairs > 0`, and % that subsequently published cleanly. *(Drop if 0 repairs.)*
- **Source record:** `state.sqlite` → `pipelines` + `pipelines_archive` (`runs[].attempts[].commitRepair`, `publicationRepair`, `publicationProducerRepairs`).
- **Why it is delightful:** A knowing wink at Delegatus's strict pre-push/privacy hooks — and the agents that learned to clean up their own mess automatically.

#### 27. Battle Scars: OOMs & Quota Waits Survived
- **UK:** «Шрами на броні: пережито {ooms} OOM-убивств і {quotaRecoveries} пауз через ліміти»
- **EN:** "Battle scars: survived {ooms} OOM kills and {quotaRecoveries} quota waits"
- **Measures:** Count of attempts with `outOfMemory` recorded + count of `providerRecoveries` entries (`wait`, `switch`, `relaunch`). *(Drop if both = 0.)*
- **Source record:** `state.sqlite` → `pipelines` + `pipelines_archive` (`runs[].attempts[].outOfMemory`, `providerRecoveries`).
- **Why it is delightful:** Honest, self-deprecating humor about the realities of running heavy AI agents locally.

#### 28. Off-World Missions (Cloud vs. Local Execution)
- **UK:** «Виходи в хмару: {cloudAttempts} етапів відпрацювали у хмарних воркерах»
- **EN:** "Off-world missions: {cloudAttempts} stage runs executed in cloud runtimes"
- **Measures:** Split of pipeline attempts by `executionRuntime` (`local` vs. `cloud` / `codex-cloud` / `claude-cloud` vs. `cloud-then-local`). *(Drop if cloud attempts = 0.)*
- **Source record:** `state.sqlite` → `pipelines` + `pipelines_archive` (`runs[].attempts[].executionRuntime`, `stages[].runtime`).
- **Why it is delightful:** Highlights hybrid local+cloud orchestration for installations that used cloud stages.

#### 29. Where the Clock Actually Went (Model vs. Tools vs. Check Queue)
- **UK:** «На що пішов час ліній: {modelPct}% думали моделі, {toolsPct}% бігали інструменти, {checksPct}% — перевірки»
- **EN:** "Inside the pipeline clock: {modelPct}% thinking, {toolsPct}% tools, {checksPct}% checks"
- **Measures:** Aggregated `accounting.time` splits (`modelMs`, `toolsMs`, `checkRunnerMs`, `checkQueueMs`) across settled attempts that recorded `AttemptAccounting`. *(Drop if fewer than 10 accounted attempts.)*
- **Source record:** `state.sqlite` → `pipelines` + `pipelines_archive` (`runs[].attempts[].accounting.time` in `src/lib/pipelines/accounting.ts`).
- **Why it is delightful:** Answers every engineer's burning curiosity: are we waiting on LLMs, on tests, or on the check queue?

---

### Cluster D — Decisions, Trust, Memory & Growth

#### 30. The Trust Barometer (How Often You Agreed With Agents)
- **UK:** «Індекс довіри: у {agreePct}% рішень ти погодився з рекомендацією агента»
- **EN:** "Trust barometer: you sided with your agents' recommendation {agreePct}% of the time"
- **Measures:** Among `operator_decision_revisions` where a recommendation existed (`recommendation IS NOT NULL`), percentage with `chose_recommended = 1` vs. overridden/rejected, plus total decisions made. *(Drop if < 5 recommended decisions.)*
- **Source record:** `state.sqlite` → `operator_decisions` JOIN `operator_decision_revisions` (`src/lib/decisions/schema.ts`).
- **Why it is delightful:** Deeply personal and slightly cheeky — shows whether you are a trusting delegator or a fiercely opinionated override machine.

#### 31. Decision Reflexes & Favorite Channel
- **UK:** «Блискавичний шеф: медіанне рішення за {median}, найчастіше через {channel}»
- **EN:** "Quick on the draw: median decision in {median}, most often via {channel}"
- **Measures:** Median (and fastest) `answered_at - asked_at` on `operator_decisions` / `operator_decision_revisions`, plus breakdown by `answered_via` (`viewer`, `telegram`, `legatus`, `autonomy`, `deadline`). *(Drop if < 5 timed decisions.)*
- **Source record:** `state.sqlite` → `operator_decisions` + `operator_decision_revisions` (`asked_at`, `answered_at`, `answered_via`).
- **Why it is delightful:** Captures whether you rule from the web UI, tap quick replies in Telegram, or let Legatus call the shots.

#### 32. Design Jury (Prototype Reviews Judged)
- **UK:** «Дизайн-журі: розглянуто {rounds} раундів прототипів — варіант №{favVariant} перемагав найчастіше»
- **EN:** "Design jury: {rounds} prototype face-offs judged — Variant #{favVariant} won most"
- **Measures:** Count of decided `prototypeReviews` across tasks (or `operator_decisions` where `question_id = 'variants'`), and win frequency of Variant 1 vs. later variants. *(Drop if < 3 prototype rounds.)*
- **Source record:** `state.sqlite` → `tasks` (`prototypeReviews`) / `operator_decisions` (`question_id = 'variants'`).
- **Why it is delightful:** Reveals whether you usually pick the safe first variant or love an underdog redesign.

#### 33. How Much Smarter Your Fleet Got (Role Memory)
- **UK:** «Флот порозумнішав на {rules} правил — {corrections} із них народилися з твоїх правок»
- **EN:** "Your fleet learned {rules} lessons — {corrections} straight from your corrections"
- **Measures:** Count of `role_memory` rules created in the year across scopes (`role`, `project`, `machine`, `swarm`), how many carry `operatorCorrection: true`, how many came from `source.fixRound`, and how many remain `active` after curation. *(Drop if 0 rules.)*
- **Source record:** `state.sqlite` → `role_memory` collection (`src/lib/memory/roleTypes.ts`).
- **Why it is delightful:** Shows compounding intelligence — Delegatus at the end of the year literally knows things it didn't know in January.

#### 34. Living Software (Self-Updates & Deployments)
- **UK:** «Жива система: Delegatus оновив сам себе {updates} разів (відкотів: {rollbacks})»
- **EN:** "Living software: Delegatus updated itself {updates} times ({rollbacks} rollbacks)"
- **Measures:** Count of completed `apply`/`build` entries in `self-update/history.jsonl` and `succeeded`/`rolled-back` entries in `deployments.json` within the year, split by `by` (`auto`/`seat` vs. `operator`). If `history.jsonl` hit its 500-line rolling trim mid-year, displays «≥ {updates} (since {oldestDate})». *(Drop if 0 updates.)*
- **Source record:** `<state>/self-update/history.jsonl` (`src/lib/selfUpdate/history.ts`) + `<state>/self-update/deployments.json` (`src/lib/selfUpdate/deployments.ts`).
- **Why it is delightful:** Delegatus rebuilding and upgrading itself mid-flight is one of its most iconic quirks.

#### 35. Home Turf & Deepest Rabbit Hole (Top Project + Heaviest Session)
- **UK:** «Головний полігон: {project} ({pct}% часу). Найважчий діалог важив {sizeMb} МБ і породив {subagents} субагентів»
- **EN:** "Home turf: {project} ({pct}% of fleet time). Deepest rabbit hole: {sizeMb} MB & {subagents} subagents"
- **Measures:** #1 canonical project by combined agent-hours (and total distinct projects touched), plus the single largest transcript (`size` bytes) and widest subagent tree (`nativeParentThreadId` children count) in `project_catalog`. *(Note: shareable card keeps only counts/percentages or lets the operator toggle project name visibility if a repo name is private.)*
- **Source record:** `activity/records.sqlite` (`activity_turns.project`) + `state.sqlite` (`project_catalog`: `projectName`, `size`, `nativeParentThreadId`, `kind`).
- **Why it is delightful:** Grounds the year in the actual codebase that stole your heart (and the single monster session that went 40 subagents deep).

#### 36. Your Delegatus Archetype (Synthesized Finale Title)
- **UK:** «Твій архетип року: {archetypeTitle}» *(напр., «Нічний адмірал», «Капітан автопілота», «Залізний рев’юер», «Режисер із кишені», «Диригент-поліглот», «Турбо-спринтер»)*
- **EN:** "Your Year Archetype: {archetypeTitle}" *(e.g., "Night Admiral", "Autopilot Captain", "Iron Reviewer", "Pocket Director", "Polyglot Conductor", "Turbo Sprinter")*
- **Measures:** Deterministic rule-based classification computed strictly from the real metrics above (first matching high-signal threshold with a transparent one-line reason naming the exact stat that earned it, e.g. *"≥ 35% of agent hours ran while you slept"*).
- **Source record:** Derived from facts #1, #2, #8, #10, #15, #19, #21, #30.
- **Why it is delightful:** Gives the shareable summary card a memorable identity badge — the single element people actually love screenshotting and sending to friends.

*(Bonus honorable mentions verified in code that can fill gaps if a primary card is sparse: **Orchestrator Dynasties** via `orchestrator_seats.seatEpoch` — total seat rotations across projects; **Proactive Initiatives** via `tasks.proactive` — tasks Delegatus proposed itself and completed.)*

---

## 2. Presentation Directions (6 Distinct Concepts)

All six directions adhere to Delegatus's dark palette (`--surface-board: #0d0e13`, `--surface-canvas: #111218`, `--surface-card: #191b23`, `--border-default: #292c36`), crisp 1px borders, tabular monospace numerals (`--font-mono`), engine & model glyph tokens (`--color-claude`, `--color-codex`, `--glyph-*`), status dots, and **zero liquid glass**. All open from an existing menu item (`⋯` header menu / Activity page link) with no new permanent chrome on the board.

---

### Direction 1: «Історія року» / Story Deck (Editorial Telemetry Cards)

**Description:**
A classic Spotify-Wrapped stepped story rendered in Delegatus's restrained dark editorial aesthetic. The experience opens as a full-screen modal/route over `--surface-board` (`#0d0e13`) with a thin segmented progress bar along the top, one centered `--surface-card` (`#191b23`) stage per fact, and crisp tap-left/tap-right, swipe, and arrow-key navigation. Each card pairs one bold hero figure in `--font-mono` (`tabular-nums`), a two-line playful Ukrainian/English headline, and a single bespoke inline-SVG micro-visualisation tinted by the fact's semantic token (`--color-accent`, `--color-info`, `--color-claude`, `--color-codex`, `--glyph-*`). No auto-advance timer fights the reader (or an optional paused-by-default stepper), so every chart can be savored and inspected, ending on a clean 4:5 / 16:9 shareable summary card with one-click PNG download and Copy Image.

**ASCII Wireframe (3 Cards — Desktop & Phone responsive):**
```
 Card 1 — Hook & Leverage               Card 4 — Engine Derby                  Card 10 — Shareable Summary
+------------------------------------+  +------------------------------------+  +------------------------------------+
| [===][---][---][---][---]  2026 [X]|  | [===][===][===][===][---]  2026 [X]|  | [===][===][===][===][===]  2026 [X]|
|                                    |  |                                    |  | +--------------------------------+ |
|  ● 2026 · РІК ІЗ DELEGATUS         |  |  ● ДЕРБІ ДВИГУНІВ                  |  | | ◈ DELEGATUS · 2026             | |
|                                    |  |                                    |  | | НІЧНИЙ АДМІРАЛ                 | |
|         1,420 год                  |  |  Claude 58%  vs  Codex 42%         |  | |                                | |
|   Ти працював годину —             |  |                                    |  | |  1,420h     184 PR    92%      | |
|   флот допрацював ще 6.4×          |  |  [███████████████|███████████]     |  | |  агентів   змерджено  кеш      | |
|                                    |  |   ◆ Claude 824h   ◆ Codex 596h     |  | |                                | |
|   Ви    ████░░░░░░░░  221 год      |  |                                    |  | |  Топ-модель: ✦ Astra           | |
|   Флот  ████████████ 1,420 год     |  |  Пік Claude: рев’ю (71%)           |  | |  Тандем: Claude Max · Codex Pro| |
|         └─ 412 год поки ти спав    |  |  Пік Codex:  білди (63%)           |  | |  Бій року: 7 раундів рев’ю     | |
|                                    |  |                                    |  | +--------------------------------+ |
|  [< Назад]    1 / 10    [Далі >]   |  |  [< Назад]    4 / 10    [Далі >]   |  | [Завантажити PNG]  [Копіювати]     |
+------------------------------------+  +------------------------------------+  +------------------------------------+
```

- **Visualisation types:** Paired horizontal comparison bars (reusing `--mark-you` / `--mark-supervised` / `--mark-unattended`), 24-hour polar/bar rhythm strip (adapted from `ActivityRhythm`), tug-of-war split bar for Engine Derby, podium with native model glyphs, 52-week mini-heatmap sparkline, stacked severity pills (`P0`–`P3`), gauge arc for Trust Barometer.
- **Shareable summary card:** Clean dark `--surface-card` poster framed in `--border-strong` with the Delegatus emblem, year `2026`, Archetype title, 3–4 hero KPI tiles (`agentHours`, `mergedPRs`, `cachePct`, `peakConcurrency`), top model glyph, engine+plan-tier chips (zero account names/emails/ids/paths), and an optional toggle to hide/show the top project name before exporting PNG.
- **Risks:** Can feel "standard Wrapped" if typography hierarchy or micro-visualisations are too timid; needs careful text-range testing at 360px phone height so tall Ukrainian strings never clip inside a fixed-height card.

---

### Direction 2: «Картка командира» / Fleet RPG Character Sheet

**Description:**
Treats your year in Delegatus like a tabletop RPG / sci-fi commander dossier. Rather than abstract analytics slides, the operator steps through 5–6 focused full-screen dossier chapters — **Identity & Class** (Archetype + Level = merged PRs), **Core Attributes** (6-axis radar chart computed from real metrics: Autonomy, Endurance, Velocity, Rigor, Recall, Reflexes), **Loadout & Fleet** (equipped top Model Glyph, Engine/Tier split, MVP Role), **Boss Fights & Scars** (longest review fight, never-give-up lane, red-main comebacks, OOMs), and **Codex of Wisdom** (learned `role_memory` rules + Trust Barometer) — ending in a unified collectible Commander Card. Every stat bar is backed by its real underlying number in monospace beside it, so the humor stays 100% truthful.

**ASCII Wireframe (3 Cards):**
```
 Chapter 2 — Attributes (Radar)          Chapter 4 — Boss Fights                Finale — Collectible Commander Card
+------------------------------------+  +------------------------------------+  +------------------------------------+
| [==][==][--][--][--]  ДОСЬЄ 2026 X |  | [==][==][==][==][--]  ДОСЬЄ 2026 X |  | +--------------------------------+ |
|                                    |  |                                    |  | | LVL 184 · НІЧНИЙ АДМІРАЛ   2026| |
|  ХАРАКТЕРИСТИКИ КОМАНДИРА          |  |  ГОЛОВНІ БОСИ РОКУ                 |  | | ────────────────────────────── | |
|            Автономія (88)          |  |                                    |  | |  [   6-axis mini radar   ]     | |
|               /\                   |  |  ⚔ БІЙ РОКУ · 7 раундів рев’ю     |  | |  АВТ 88  ШВД 74  СТР 91        | |
|     Кеш (92) /  \ Швидкість (74)   |  |  [●]-[●]-[●]-[●]-[●]-[●]-[●] ✓    |  | |  КЕШ 92  ДОВ 81  ВИТ 95        | |
|             | ◇  |                 |  |  19 знайдених багів (3 P0/P1)      |  | | ────────────────────────────── | |
|  Рефлекс(79)\  / Строгість (91)    |  |                                    |  | |  ЕКІПІРУВАННЯ                  | |
|               \/                   |  |  🔥 КАМБЕК ПІСЛЯ ЧЕРВОНОГО MAIN    |  | |  ✦ Astra · Claude Max/Codex Pro| |
|            Витривалість (95)       |  |  4 відновлення · рекорд 14 хв      |  | |  1,420 год · 184 PR · 62 уроки | |
|                                    |  |                                    |  | |  ШРАМИ: 3 OOM · 7 раундів бою  | |
|  ● 412 год уночі · 92% кеш         |  |  🛡 ШРАМИ: 3 OOM · 11 пауз ліміту  |  | +--------------------------------+ |
|  [< Назад]    2 / 5    [Далі >]    |  |  [< Назад]    4 / 5    [Далі >]    |  | [Зберегти картку PNG] [Копіювати]  |
+------------------------------------+  +------------------------------------+  +------------------------------------+
```

- **Visualisation types:** 6-axis SVG radar/pentagon chart (normalized 0–100 against transparent fixed formulas printed on hover/tap), RPG hit-point/round chain dots for the Boss Fight, equipment slot tiles with `EngineMark` and model glyphs, attribute progress bars.
- **Shareable summary card:** A tight, collectible portrait trading card (3:4 aspect) showing Level (merged PRs), Archetype class, miniature 6-axis radar, Equipped Model + Engine/Tier tags, and 3 key numbers — super distinctive in a Telegram or Slack chat.
- **Risks:** Normalizing 6 RPG attributes to 0–100 requires transparent, non-arbitrary formulas (or else Astra critic may flag "invented scores"); RPG metaphor can feel slightly gimmicky if a user only has a few weeks of data and gets low scores.

---

### Direction 3: «Річка року» / The Year River (Chronological Stream)

**Description:**
Tells the year as a flowing chronological river from January (or the installation's first recorded month) to December. The operator steps through 4 seasonal chapters (Q1–Q4) or milestone stops pinned along an SVG streamgraph built directly from Delegatus's `--mark-you` (indigo), `--mark-supervised` (teal), and `--mark-unattended` (deep teal) palette. Where the river widens, callout pins mark the exact date of the Busiest Day, Longest Review Bout, Red-Main Comeback, and Self-Update bursts. Stepping forward smoothly scrolls/focuses the river to the next milestone card so desktop and phone both keep a clean one-focus-at-a-time rhythm, culminating in a "Year Delta" summary card.

**ASCII Wireframe (3 Stops):**
```
 Stop 1 — The River Overview             Stop 3 — Milestone Pin (Busiest Day)    Finale — River Ticket Summary
+------------------------------------+  +------------------------------------+  +------------------------------------+
| [●]───[●]───[●]───[○]───[○]   2026 |  | [●]───[●]───[●]───[●]───[○]   2026 |  | +--------------------------------+ |
|                                    |  |                                    |  | | DELEGATUS · РІЧКА 2026         | |
|  РІК У ПОТОЦІ                      |  |  📍 14 ЖОВТНЯ · ПІК РОКУ           |  | |                                | |
|  Січ   Кві   Лип   Жов   Гру       |  |                                    |  | | ░░▒▒▓▓████▓▓▒▒███▓▓▒▒░░░  1420h| |
|   ░     ▒     ▓    ███    ▓▓       |  |  38.4 год агентів за 24 години     |  | | Січ ────────────────────── Гру | |
|  ░░▒   ▒▒▓  ▓▓▓▓  █████  ▓▓▓▓      |  |  9 агентів одночасно на піку       |  | |                                | |
|  ──────────────────────────────    |  |                                    |  | | 184 PR   · 6.4× множник        | |
|  ● Ти  ● Під наглядом  ● Автономно |  |  00h ░░░▓▓████▓▓▓░░░░░░░ 23h      |  | | ✦ Astra  · Claude Max+Codex Pro| |
|                                    |  |  └─ 6 PR змерджено за одну добу    |  | | Пік: 14 жов · 38.4 год/добу    | |
|  289 активних днів · серія 41 д.   |  |                                    |  | +--------------------------------+ |
|  [< Назад]    1 / 6    [Далі >]    |  |  [< Назад]    3 / 6    [Далі >]    |  | [Завантажити PNG]  [Копіювати]     |
+------------------------------------+  +------------------------------------+  +------------------------------------+
```

- **Visualisation types:** 52-week stacked SVG streamgraph/area ribbon, annotated timeline milestone pins, zoomed 24-hour bar chart for the busiest day, river-width sparkline on the summary card.
- **Shareable summary card:** Landscape/square "Year River Ticket" featuring the unmistakable silhouette of your whole year's streamgraph waveform across the middle — every installation gets a visually unique fingerprint!
- **Risks:** Installations that started using Delegatus only in November–December will have a mostly flat/short river (must auto-trim the river axis to `[firstRecordedWeek .. lastRecordedWeek]`); harder to fit detailed river annotations cleanly on a 360px phone screen without overlapping labels.

---

### Direction 4: «Зоряна мапа» / Constellation Atlas

**Description:**
Leans into Delegatus's own astronomical model-glyph mythology (`Sol`, `Astra`, `Terra`, `Luna`, `Neon`, `Argon`, `Hydrogen`). On the deep `--surface-board` (`#0d0e13`) night sky, your models, engines, and top projects appear as stars sized by token/hour volume and tinted by their native `--glyph-*` colors (with crisp non-blurred geometric rings, no neon glow/liquid glass). Stepping card-by-card pans a subtle reticle from one celestial landmark to the next: **The Sun** (your #1 model), **Binary Stars** (Claude vs. Codex orbit), **Midnight Cluster** (night-shift unattended hours), **Supernova** (busiest day / red-main comeback), and **Constellation Chart** (your whole year mapped as a single geometric star map).

**ASCII Wireframe (3 Views):**
```
 Card 1 — Your Star System               Card 3 — Binary Orbit                   Finale — Star Chart Certificate
+------------------------------------+  +------------------------------------+  +------------------------------------+
| [===][---][---][---][---]  2026 [X]|  | [===][===][===][---][---]  2026 [X]|  | +--------------------------------+ |
|                                    |  |                                    |  | | ✦ АТЛАС DELEGATUS · 2026       | |
|         ·        ✦ Astra           |  |        ╭──────────╮                |  | |    ·   ✦         ○             | |
|            \   (46% токенів)       |  |       │  ◆ Claude  │               |  | |       /  \      /              | |
|       ○ ───────●─────── ◇          |  |       │   58%      │  ◆ Codex      |  | |     ●──────◈───●               | |
|    Sol (24%)       Neon (12%)      |  |        ╰──────────╯    42%         |  | |       \                        | |
|                                    |  |       71% рев’ю     63% білдів     |  | |        ◇   НІЧНИЙ АДМІРАЛ      | |
|  ГОЛОВНА ЗІРКА РОКУ: ASTRA         |  |                                    |  | | ────────────────────────────── | |
|  1.8B токенів · 92% з кешу         |  |  ПОДВІЙНА ЗІРКА: CLAUDE + CODEX    |  | | 1,420h · 184 PR · 1.8B tok     | |
|  ● 4 моделі працювали протягом року|  |  2,940 спільних етапів у лініях    |  | | Claude Max · Codex Pro         | |
|  [< Назад]    1 / 8    [Далі >]    |  |  [< Назад]    3 / 8    [Далі >]    |  | +--------------------------------+ |
|                                    |  |                                    |  | [Завантажити PNG]  [Копіювати]     |
+------------------------------------+  +------------------------------------+  +------------------------------------+
```

- **Visualisation types:** Geometric SVG constellation/bubble-orbit diagram using existing model glyph colors (`--glyph-sol`, `--glyph-astra`, `--glyph-neon`, `--color-claude`, `--color-codex`), proportional binary-star circles, 24-hour circular clock dial for night vs. day hours.
- **Shareable summary card:** A minimalist dark "Star Chart Certificate" whose geometric constellation graph is deterministically generated from your actual model & project proportions — deeply aesthetic and unmistakably Delegatus.
- **Risks:** Force-directed or custom star layouts risk label collisions across varying locales (especially longer Ukrainian model/role names) and narrow viewports; requires strict deterministic slot coordinates rather than physics layout to pass text-overlap checks.

---

### Direction 5: «Чорна скринька» / Mission Flight Recorder (Telemetry Debrief)

**Description:**
Frames the year as an aerospace black-box debrief printed in crisp `--font-mono` tabular columns, hairline rules (`--border-default`), and status dots (`--color-success`, `--color-warning`, `--color-danger`). Each full-screen card is one numbered telemetry flight log (`01 // FLIGHT HOURS`, `02 // PROPULSION`, `03 // TURBULENCE`, `04 // AUTOPILOT LANDINGS`, `05 // GUIDANCE & MEMORY`), featuring oscilloscope-style sparklines, exact reconciliation bars (model vs. tools vs. check queue), and dry, deadpan-playful flight-controller captions. Ends on a structured "Flight Manifest / Boarding Pass" shareable summary card.

**ASCII Wireframe (3 Cards):**
```
 Log 01 // FLIGHT HOURS                  Log 03 // TURBULENCE                    Log 06 // FLIGHT MANIFEST (Share)
+------------------------------------+  +------------------------------------+  +------------------------------------+
| LOG 01/06  DELEGATUS // 2026   [X] |  | LOG 03/06  DELEGATUS // 2026   [X] |  | +--------------------------------+ |
| ────────────────────────────────── |  | ────────────────────────────────── |  | | DELEGATUS FLIGHT LOG  //  2026 | |
| ● STATUS: NOMINAL · 289 ACTIVE DAYS|  | ● TURBULENCE SURVIVED              |  | | ===============================| |
|                                    |  |                                    |  | | CLASS     NIGHT ADMIRAL        | |
| TOTAL FLEET TIME      1,420.4 HRS  |  | MAX REVIEW BOUT       07 ROUNDS    |  | | FLT TIME  1,420.4 HRS (6.4x)   | |
| UNATTENDED NIGHT        412.0 HRS  |  | NEVER-GIVE-UP LANE    11 ATTEMPTS  |  | | NIGHT OPS   412.0 HRS          | |
| PEAK CONCURRENCY       09 AGENTS   |  | RED MAIN RECOVERIES   04 (MIN 14m) |  | | LANDINGS    184 PR (82% AUTO)  | |
|                                    |  | GATE SELF-REPAIRS     29 PUSHES    |  | | CACHE HIT    92.4%             | |
| 00 ▁▁▂▃▆██▇▄▂▂▁▂▃▅▆▇██▇▅▃▂ 23      |  | OOM / QUOTA SCARS     03 / 11      |  | | PRIMARY   ✦ ASTRA              | |
|    └─ peak fleet: 03:00 local      |  |                                    |  | | FLEET     CLAUDE MAX/CODEX PRO | |
|                                    |  | «Трясло добряче, але всі сіли.»    |  | | -------------------------------| |
| [< PREV]    ●○○○○○    [NEXT >]     |  | [< PREV]    ●●●○○○    [NEXT >]     |  | | ● ALL SYSTEMS NOMINAL          | |
+------------------------------------+  +------------------------------------+  | +--------------------------------+ |
                                                                                | [EXPORT PNG]       [COPY IMAGE]  |
                                                                                +----------------------------------+
```

- **Visualisation types:** Unicode/SVG vertical-bar equalizer histograms (24-hour and 52-week), split horizontal telemetry meters, crisp monospace key-value tables with aligned dots and units, severity tally bar (`P0`–`P3`).
- **Shareable summary card:** A razor-sharp monospace "Flight Manifest" receipt/boarding-pass card — ultra-legible at small chat thumbnail sizes, immune to wrapping bugs, and carries zero personal identifiers.
- **Risks:** Could read slightly too clinical/operational (too close to the existing Activity Dashboard) if the captions aren't lively enough; less immediately colorful/celebratory than Story Deck or Constellation.

---

### Direction 6: «Афіша року» / Single Editorial Broadsheet (Bento Poster)

**Description:**
Replaces the multi-screen stepper with one cohesive, scrollable festival-poster / bento broadsheet (`DELEGATUS · 2026`). A dramatic top masthead announces your Archetype, Agent-Hours, and Merged PRs; below it, a responsive 12-column bento grid (collapsing cleanly to a single column on phone) lays out all 8–10 visual cards side-by-side so the operator can scan the whole year at a glance, compare Claude vs. Codex right next to the 24-hour rhythm chart, and click a pinned «Share Poster» action to export the curated hero summary block as a PNG.

**ASCII Wireframe (Desktop Bento + Phone Stack):**
```
 Desktop Broadsheet (1280px)                         Phone Stack (390px)
+-------------------------------------------------+  +------------------------+
| ◈ РІК ІЗ DELEGATUS · 2026   [Поділитися PNG] [X]|  | ◈ РІК · 2026  [PNG] [X]|
| ┌─────────────────────────┬───────────────────┐ |  | ┌────────────────────┐ |
| │ 1,420 год · 6.4× ти     │  ✦ ASTRA (46%)    │ |  | │ 1,420 год · 6.4×   │ |
| │ 412 год поки ти спав    │  Claude 58/Codex42│ |  | │ 412 год уночі      │ |
| ├───────────┬─────────────┼───────────────────┤ |  | ├────────────────────┤ |
| │  184 PR   │ 7 раундів   │ 00 ▁▂▆█▇▄▂▃▅▇█ 23 │ |  | │ 184 PR · 82% авто  │ |
| │ 82% авто  │ Бій року    │ Нічна сова: 03:00 │ |  | ├────────────────────┤ |
| ├───────────┴─────────────┼───────────────────┤ |  | │ Claude 58|42 Codex │ |
| │ 92% кеш · 81% довіра    │ 4 камбеки main    │ |  | ├────────────────────┤ |
| │ 62 уроки пам’яті        │ 38 оновлень себе  │ |  | │ [Картка для шерінгу│ |
| └─────────────────────────┴───────────────────┘ |  | └────────────────────┘ |
+-------------------------------------------------+  +------------------------+
```

- **Visualisation types:** Modular bento micro-charts (sparkbars, tug-of-war ratio bar, 24h mini-histogram, 52-week dot matrix, trophy badges).
- **Shareable summary card:** Exports either the compact top hero + 4-tile summary strip or a dedicated «Share Card» modal preview stripped of private identifiers.
- **Risks:** **Conflicts directly with the pinned outcome's phrasing** (*"a short story of a few full-screen cards the operator steps through"* and *"swipe or tap between cards"* on phone); loses the surprise-and-reveal pacing that makes Wrapped feel like a story rather than another dashboard.

---

## 3. Recommendations

### Strongest 2 Presentation Directions

#### #1 Primary Recommendation: **Direction 1 — «Історія року» / Story Deck (Editorial Telemetry Cards)**
1. **Exact fit to the originating requirement:** The pinned outcome explicitly asks for *"a short story of a few full-screen cards the operator steps through"* with swipe/tap on phone and a shareable summary card at the end. Direction 1 delivers that pacing natively without shoehorning a dashboard or poster into a stepper.
2. **Lowest visual & responsive risk:** One fact + one focused SVG chart per card makes 360px phone layout, Ukrainian copy length, keyboard accessibility (`ArrowLeft`/`ArrowRight`/`Escape`), and contrast/overlap checks dramatically cleaner to guarantee than dense bento grids or star maps.
3. **Graceful omission for sparse installs:** Because each card is self-contained, any fact whose source store is empty on a fresh installation is simply omitted from the deck — the story still flows cleanly with 5 cards or 10 cards, never showing awkward zeroes.
4. **Native Delegatus identity:** Uses `--surface-board` / `--surface-card`, `--border-default`, `--font-mono`, `EngineMark`, model glyphs, `CoverageDot`, and Activity's `--mark-*` palette — feels 100% hand-crafted for Delegatus, not a generic SaaS pop-up.

#### #2 Runner-Up (and Strongest Creative Alternative): **Direction 2 — «Картка командира» / Fleet RPG Character Sheet**
1. **Highest memorability & shareability:** Turning your year's metrics into a collectible Commander Dossier with a Level (merged PRs), Class (Archetype), 6-axis attribute radar, Equipped Model/Tier, and Boss Fight makes the final shareable card genuinely exciting to post in a team chat — far more distinctive than a plain KPI list.
2. **Still works as a stepped full-screen story:** Organizing the dossier into 5–6 stepped chapters (Identity → Attributes → Loadout → Boss Fights → Wisdom → Collectible Card) preserves full-screen phone swipe/tap pacing while delivering a completely different emotional tone from Direction 1.
3. **Clean hybrid option for the critic:** Even if the Astra critic selects **Direction 1** as the core frame (lowest risk, clearest truthfulness), borrowing **Direction 2's deterministic Archetype badge** (Fact #36) and **Boss Fight framing** (Fact #21) for the finale card captures 80% of Direction 2's charm with zero arbitrary 0–100 score normalization.

*(Why not Directions 3, 4, 5, or 6 as top-2? Direction 6 breaks the stepped story requirement; Direction 4's constellation layout carries higher label-collision risk across Ukrainian/English viewports; Direction 3 degrades awkwardly for installs under 2 months old; Direction 5 is solid and faithful, but aesthetically closer to Direction 1 with less playful contrast than Direction 2.)*

---

### Strongest 10 Facts (Curated Story Arc)

These 10 facts (selected from the 36 above) form a tight 10-card narrative arc — opening with scale, shifting to personal rhythm, showcasing Delegatus's engines & pipelines, hitting peak drama with review fights & red-main comebacks, and landing on wisdom + shareable finale. Every single one uses durable, bounded reads and drops cleanly if absent:

| Card | Fact # | Story Beat | Why It Earns a Slot | Primary Store |
|---|---|---|---|---|
| **1** | **#1** | **Total Agent-Hours & Multiplier** | Instant jaw-dropping opener ("you worked 1h, your fleet worked 6.4× more"). | `activity_turns` + `activity_inputs` |
| **2** | **#2 + #3** | **Night Shift & Night Owl Hour** | Deeply personal rhythm card: your peak hour vs. when your unattended fleet peaked while you slept (24h dual bar chart). | `activity_turns` + `activity_inputs` |
| **3** | **#4 + #5** | **Busiest Day & Peak Concurrency** | Concrete "remember that day?!" spike — >24 agent-hours in one day and max simultaneous agents running together. | `activity_turns` + `usage_summaries` |
| **4** | **#10** | **Engine Derby: Claude vs. Codex** | Irresistible rivalry card with `EngineMark` tug-of-war bar across hours, turns, and pipeline stages. | `usage_summaries` (`engine`) + `activity_turns` |
| **5** | **#11 + #13** | **MVP Model & Cache Wizardry** | Top-3 model podium with native celestial model glyphs + the delightful shock of your ~90% cache hit rate. | `usage_summaries` (`model`, `all`) |
| **6** | **#12 + #16** | **Token Ocean & API-Price Equivalent** | Scale & value card: total tokens processed, novels of output written, and honest published-API-price equivalent by engine & plan tier (#17). | `usage_summaries` (`all`, `price`, `account`) + `accounts` |
| **7** | **#19 + #20** | **PRs Merged on Autopilot & Tasks Done** | Concrete shipping payoff — merged PRs (`auto-merge` vs. `outside`) and board tasks auto-closed to Done. | `pipelines` + `pipelines_archive` + `tasks` |
| **8** | **#21 + #22** | **Longest Review Fight & «Never Give Up» Lane** | Peak comic drama — the heaviest review bout (fail rounds + P0/P1 findings caught, #25) and the lane with the most attempts that still won. | `pipelines` + `pipelines_archive` |
| **9** | **#24 + #34** | **Red-Main Comebacks & Self-Updates** | Uniquely Delegatus card: times your fleet healed a red `main` after auto-merge and rebuilt Delegatus itself mid-flight. | `pipelines` (`merge.recovery`) + `self-update/history.jsonl` |
| **10** | **#30 + #33** | **Trust Barometer & Lessons Learned** | Warm human-AI partnership beat: how often you agreed with agent recommendations and how many `role_memory` rules your fleet learned from you. | `operator_decisions` + `role_memory` |
| **11 (Finale)** | **#36** | **Your Year Archetype & Shareable Summary Card** | Synthesizes your deterministic Archetype + top 4 numbers + MVP model glyph + sanitized engine/plan-tier badges into an exportable PNG card. | Derived from Cards 1–10 |

*(Card count lands at **10 fact cards + 1 shareable finale** — crisp enough to tap through in ~45 seconds, and if an installation has no pipelines or no red-main recoveries yet, optional cards like #8 or #9 drop cleanly so the deck still tells a complete 6–9 card story. Fact #8 **Pocket Director** and Fact #6 **Marathon Agent** make ideal swap-in replacements whenever pipeline cards are empty on a conversation-only install.)*

---

## 4. Implementation Notes for the Critic & Builder Stages

1. **Entry point without board chrome:** Add a `"wrapped"` entry to `HEADER_ITEMS` in `src/components/headerMenu/headerMenuModel.ts` (under the header `⋯` menu on desktop and phone, plus an optional banner/button inside `/activity`) routing to `/wrapped` (or `/year`) — keeping zero new persistent chrome on the main board.
2. **Bounded server computation & caching:** Expose `GET /api/wrapped?year=YYYY` computed once and cached in a bounded `MeasuredCache` keyed on `(year, tz, activityStoreVersion, pipelinesRevision, tasksRevision, roleMemoryRevision, decisionsCount, selfUpdateMtime)`. Never scan transcripts on disk at request time; read only `activity/records.sqlite` indexed aggregates and `state.sqlite` collection snapshots (yielding cooperatively if needed, never blocking the hot tick loop).
3. **Honest coverage dot:** Reuse `CoverageDot` when `activity_hosts` reports incomplete spans or when `self-update/history.jsonl` hit its 500-line trim, so numbers stay trustworthy even when playfully framed.
4. **Zero-leak shareable card export:** Render the shareable card via a pure SVG-to-Canvas PNG exporter (client-side, zero external services) using **only** sanitized fields: year, Archetype, numeric totals, model name/glyph, and `engine + plan tier` chips. Never include account labels, account ids, emails, hostnames, repo paths, or raw task/PR titles on the shareable card.
5. **Bilingual copy:** Keep every headline, subtitle, archetype, and empty-state string in `src/lib/i18n/uk.ts` and `src/lib/i18n/en.ts` so the TypeScript lockstep check guarantees parity.

---

## 5. Deferred — Not Currently Justified

Kept visible here per Architect scope discipline; none of these are demanded by the originating requirement:
- **Animated video / MP4 / GIF export:** Static crisp PNG (plus Copy Image) covers sharing in chat without server rendering, FFmpeg, or client media encoding complexity.
- **Soundtrack / WebAudio synth:** Audio playback adds autoplay friction and accessibility noise; silent motion respecting `prefers-reduced-motion` fits Delegatus better.
- **Multi-host remote federation for Wrapped:** Reading the local installation's own records (including any rows already pulled into `activity/records.sqlite`) satisfies the requirement without new remote pull protocols.
- **Year-over-year comparison (e.g., 2025 vs. 2026):** Only meaningful once two full years exist in `usage_days` / `activity_turns`; easy future card once `year - 1` has data.
- **Public hosted share URLs:** Violates Delegatus's local-first privacy posture; local PNG export keeps sharing strictly under the operator's control.
