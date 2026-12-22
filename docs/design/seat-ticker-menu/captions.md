# Seat Ticker Menu (Variant 3) — Labels & Copy Specification

## Originating Requirement

- **Date:** 2026-12-20
- **Source:** Operator voice feedback in the project orchestrator chat (2026-12-20) and prototype review decision `pr_29d6b4c7c924f781134b1fa10e2b9129` (2026-12-20 14:37 UTC; prototype reference commit `743f5efb70:docs/design/seat-ticker-menu/`).
- **Requirement (paraphrased for publication):** Build **Variant 3** («Список із переходом на підсторінку» — master-detail list with sub-pages): shortest root list with one row per section and no inline toggles in rows; each row shows its current value in one short line and opens its own sub-page with `← Назад` on desktop and phone. Show auto-rotation on the root as one line in the form **«раз на 24 год»** (reflecting the real configured value) with a hint explaining context threshold and compaction sync; editing lives on its sub-page. Show both provider and model icons wherever an engine or model is chosen (reusing `EngineMark` and `modelGlyph` / `identityMarks`). Rewrite every visible label of Variant 3 in Ukrainian and English through `seatTick.*` i18n keys: shorter, less text, nothing redundant, clear plain wording, secondary detail hidden behind hints or sub-pages, plain Ukrainian without anglicisms where a common Ukrainian word exists, while preserving full functional parity and every fact the current strings carry.

---

## Copy & Style Rules

1. **Root row typography (left vs right):**
   - Left row titles use **Sentence case** (`Стан`, `Повна автономія`, `Авторотація` / `Status`, `Full autonomy`, `Auto-rotation`).
   - Right one-line summaries use **lowercase** concise values matching the operator's phrasing `раз на 24 год` (`наступне через 4 хв`, `до 18:00`, `кожні 10 хв`, `раз на 24 год`, `вимкнено` / `next in 4 min`, `until 18:00`, `every 10 min`, `every 24 h`, `off`).
2. **One fact once per surface:**
   - Remove multi-sentence prose (`*.about`, `maintenance.clause`, 4-sentence `reasonHint`) from the root. Keep concise 1-line hints inside each sub-page (and the single auto-rotation sync hint on the root).
   - Never repeat engine/model/effort prose above `AgentPicker`, and never duplicate maintenance status lines across two blocks on the same screen.
3. **Plain Ukrainian (anglicism replacements):**
   - `деплой` → **розгортання**
   - `на проді` → **у роботі** / **стабільної роботи**
   - `у цій інсталяції Delegatus` → **у цьому Delegatus**
   - `статус` → **стан**
   - `воркер` / `воркери` → **виконавець** / **виконавці**
   - `пул-реквест` → **запит на злиття**
   - `usage credits` → **окремі кредити**
   - `не пресет` → **власний інтервал**
   - `рушій` / `модель` / `зусилля` match `onboarding.agents.col.*`
   - Use typographic apostrophe `’` (U+2019), guillemets `«»`, em dash `—`, middle dot `·`, ellipsis `…`, and non-breaking spaces `\u00A0` before short units where line breaks would split a number from its unit.
4. **Placeholder & plural parity:**
   - Every `{variable}` placeholder and plural shape (`{ one, few, many, other }` in `uk.ts`, `{ one, other }` in `en.ts`) matches the current consumers in `SeatTickBody.tsx`, `seatTickView.ts`, and `SeatTickTurbo.tsx`.
5. **Key legend:**
   - **Existing (kept)** — key stays unchanged in `uk.ts` and `en.ts`.
   - **Existing (rewritten)** — key keeps its name; text is shortened/cleaned.
   - **NEW** — proposed new `seatTick.*` key to add in `uk.ts` and `en.ts`.
   - **Dropped** — key removed from active UI (see [Dropped, Merged & Relocated Strings](#dropped-merged--relocated-strings)).

---

## Variant 3 Root Screen Preview

```text
UKRAINIAN (320 px desktop / 390 px phone)     ENGLISH (320 px desktop / 390 px phone)
┌────────────────────────────────────────┐    ┌────────────────────────────────────────┐
│ Тікер · Delegatus                      │    │ Seat tick · Delegatus                  │
├────────────────────────────────────────┤    ├────────────────────────────────────────┤
│ ● Стан             наступне через 4 хв ›│    │ ● Status                 next in 4 min ›│
│ ● Повна автономія             до 18:00 ›│    │ ● Full autonomy            until 18:00 ›│
│ ● Турбо                       вимкнено ›│    │ ● Turbo                            off ›│
│ ● Пробудження      кожні 10 хв · 2 нот. ›│    │ ● Wakes        every 10 min · 2 notes ›│
│ ⚠ Обслуговування              2 чекають ›│    │ ⚠ Maintenance              2 need you ›│
│ ● Куратор пам’яті           кожні 6 год ›│    │ ● Memory curator            every 6 h ›│
│ ● Авторотація             раз на 24 год ›│    │ ● Auto-rotation            every 24 h ›│
│   Або при 50% контексту — у першу паузу  │    │   Or at 50% context — when idle        │
│ ○ Релізи               12/30 · питати   ›│    │ ○ Releases              12/30 · ask   ›│
│   Деталі                               ›│    │   Details                              ›│
├────────────────────────────────────────┤    ├────────────────────────────────────────┤
│ [              Зберегти              ] │    │ [                 Save                 ] │
└────────────────────────────────────────┘    └────────────────────────────────────────┘
```

*(On every sub-page, the top bar replaces the root title with `← Назад` / `← Back` beside the sub-page title. Unsaved changes keep one `Зберегти` / `Save` button across all sub-pages, sticky on desktop and pinned in the sheet footer on phone.)*

---

## 1. Header, Navigation, Actions & Shared States

| Element / State | Key | Status | Ukrainian (`uk.ts`) | English (`en.ts`) | Placement / Notes |
| --- | --- | --- | --- | --- | --- |
| Desktop popover title | `seatTick.head` | Rewritten | `Тікер · {project}` | `Seat tick · {project}` | Root header (320 px); shorter than `Тікер оркестратора · {project}` |
| Mobile sheet title | `seatTick.sheetTitle` | Rewritten | `Тікер · {project}` | `Seat tick · {project}` | Phone root header; matches desktop |
| Back link on sub-pages | `seatTick.nav.back` | **NEW** | `← Назад` | `← Back` | Top of every sub-page on desktop and phone |
| Back button accessible label | `seatTick.nav.backAria` | **NEW** | `Назад до списку розділів тікера` | `Back to seat tick sections` | Optional `aria-label` when icon/short label needs context |
| Root `<nav>` accessible label | `seatTick.nav.listAria` | **NEW** | `Розділи тікера` | `Seat tick sections` | Landmark label for the master list |
| Unsaved section indicator | `seatTick.nav.unsaved` | **NEW** | `Є незбережені зміни` | `Unsaved changes` | Tooltip / `aria-label` on a root row carrying dirty draft edits |
| Sub-page primary toggle label | `seatTick.toggle.enable` | **NEW** | `Увімкнути` | `Enable` | Shared first-row label inside toggleable sub-pages (each switch keeps its section-specific `aria-label`) |
| Dialog accessible label | `seatTick.dialogAria` | Rewritten | `Налаштування тікера · {project}` | `Seat tick settings · {project}` | `role="dialog"` label |
| Save button | `seatTick.save` | Kept | `Зберегти` | `Save` | Sticky on desktop, footer-pinned on phone |
| Save button (in flight) | `seatTick.saving` | Kept | `Зберігаємо…` | `Saving…` | Shown while `state.saving` |
| Loading state (body/root) | `seatTick.summary.loading` | Rewritten | `завантаження…` | `loading…` | Used while full panel record loads |
| Unreadable state (body/root) | `seatTick.summary.unreadable` | Rewritten | `не вдалося прочитати` | `could not read` | Used when settings read fails |
| Generic unknown token | `seatTick.unknown` | Kept | `невідомо` | `unknown` | Shared fallback |
| Generic never token | `seatTick.never` | Kept | `ніколи` | `never` | Shared fallback |
| Generic none token | `seatTick.none` | Kept | `немає` | `none` | Shared fallback |
| Generic no-conversation token | `seatTick.noConversation` | Kept | `без розмови` | `no conversation` | Used in Details `setBy` |
| Reusable root value: on | `seatTick.state.on` | **NEW** | `увімкнено` | `on` | Root row right-hand value |
| Reusable root value: off | `seatTick.state.off` | **NEW** | `вимкнено` | `off` | Root row right-hand value |
| Reusable root value: paused | `seatTick.state.paused` | **NEW** | `пауза` | `paused` | Root row right-hand value |
| Reusable root value: running | `seatTick.state.running` | **NEW** | `триває` | `running` | Root row right-hand value |
| Reusable root value: failed | `seatTick.state.failed` | **NEW** | `помилка` | `failed` | Root row right-hand value |
| Reusable root value: unavailable | `seatTick.state.unavailable` | **NEW** | `недоступно` | `unavailable` | Root row right-hand value |

---

## 2. Status (`Стан` / `Status`)

### 2.1 Root Row & Sub-Page Lines

| Element / State | Key | Status | Ukrainian (`uk.ts`) | English (`en.ts`) | Placement / Notes |
| --- | --- | --- | --- | --- | --- |
| Root row & sub-page title | `seatTick.nav.status` | **NEW** | `Стан` | `Status` | First row on root; opens Status sub-page |
| Root value: healthy | `seatTick.status.rootNext` | **NEW** | `наступне {value}` | `next {value}` | e.g. `наступне через 4 хв` / `next in 4 min` |
| Root value: confirming | `seatTick.status.rootConfirming` | **NEW** | `чекаємо підтвердження` | `awaiting confirmation` | While delivery confirmation window is open |
| Root value: blocked | `seatTick.status.rootBlocked` | **NEW** | `затримано` | `held` | Warning dot; full blocker inside Status sub-page |
| Root value: stale | `seatTick.status.rootStale` | **NEW** | `не перевіряється` | `stale` | Warning dot; check-interval detail inside Status sub-page |
| Root value: paused / off | `seatTick.state.off` | **NEW** | `вимкнено` | `off` | Muted dot (or warning dot if checks also stopped) |
| Root value: unknown | `seatTick.unknown` | Kept | `невідомо` | `unknown` | Hollow dot |
| Sub-page wake headline | `seatTick.status.wakes` | Rewritten | `Пробудження: {summary}` | `Wakes: {summary}` | Status sub-page primary wake line |
| Sub-page blocker line | `seatTick.status.held` | Rewritten | `Затримано: {blocker}` | `Held: {blocker}` | Shown under wake line when blocked |
| Sub-page stale hint | `seatTick.status.staleHint` | Rewritten | `Перевірки кожні {every} хв — тікер міг зупинитись.` | `Checks run every {every} min — the tick may be down.` | Shown under wake line when stale |
| Sub-page checks-off hint | `seatTick.status.checksOff` | Rewritten | `У цьому Delegatus перевірки вимкнено — оркестратор не прокидатиметься.` | `Checks are off in this Delegatus — the orchestrator will not wake.` | Removes anglicism «інсталяція»; see Legatus form in §12 |
| Sub-page last wake clause | `seatTick.status.lastWake` | Rewritten | `Останнє: {value}` | `Last: {value}` | Paired with `status.nextWake` |
| Sub-page next wake clause | `seatTick.status.nextWake` | Rewritten | `наступне: {value}` | `next: {value}` | Paired with `status.lastWake` |
| Single-line wake summary | `seatTick.status.wakeLine` | Rewritten | `Наступне {value} · {every}` | `Next {value} · {every}` | Compact single-line status helper |
| State store unreadable | `seatTick.stateUnreadable` | Rewritten | `Не вдалося прочитати стан тікера. Подробиці — у «Деталях».` | `Could not read tick state. See Details.` | Warning line on Status sub-page (keeps raw error paths out) |
| Journal unreadable | `seatTick.journalUnreadable` | Rewritten | `Не вдалося прочитати журнал тікера. Подробиці — у «Деталях».` | `Could not read tick journal. See Details.` | Warning line on Status sub-page (keeps raw error paths out) |
| Next wake: due now | `seatTick.nextWake.due` | Rewritten | `на наступній перевірці` | `at next check` | Used in `status.rootNext` and `status.nextWake` |
| Next wake: in minutes | `seatTick.nextWake.inMin` | Kept | `через {n} хв` | `in {n} min` | |
| Next wake: in hours | `seatTick.nextWake.inHour` | Kept | `через {n} год` | `in {n} h` | |
| Next wake: off | `seatTick.nextWake.off` | Rewritten | `немає (тікер вимкнено)` | `none (tick is off)` | |
| Next wake: blocked | `seatTick.nextWake.blocked` | Rewritten | `затримано перешкодою` | `held by blocker` | |
| Last wake with reasons | `seatTick.row.wakeWithReasons` | Kept | `{age} · {reasons}` | `{age} · {reasons}` | |

### 2.2 Status Sentences, Blockers, Wake Reasons & Outcomes

| Element / State | Key | Status | Ukrainian (`uk.ts`) | English (`en.ts`) | Notes |
| --- | --- | --- | --- | --- | --- |
| Sentence: healthy | `seatTick.sentence.healthy` | Rewritten | `Увімкнено; остання перевірка {age}.` | `Enabled; last check {age}.` | |
| Sentence: healthy (no age) | `seatTick.sentence.healthyNoAge` | Rewritten | `Увімкнено й перевіряється.` | `Enabled and checking.` | |
| Sentence: paused | `seatTick.sentence.paused` | Rewritten | `Вимкнено — пробудження не надсилаються.` | `Off — no wakes are sent.` | |
| Sentence: paused since | `seatTick.sentence.pausedSince` | Rewritten | `Вимкнено {age} — пробудження не надсилаються.` | `Off since {age} — no wakes are sent.` | |
| Sentence: paused, still checking | `seatTick.sentence.pausedChecking` | Kept | `Перевірки все одно йдуть.` | `Checks still run.` | |
| Sentence: paused, checks stopped | `seatTick.sentence.pausedStopped` | Rewritten | `Перевірки теж зупинились (остання {check}).` | `Checks also stopped (last {check}).` | |
| Sentence: paused, no check | `seatTick.sentence.pausedNoCheck` | Rewritten | `Перевірок не зафіксовано.` | `No check recorded.` | |
| Sentence: blocked | `seatTick.sentence.blocked` | Rewritten | `Увімкнено, але наступне пробудження затримано: {blocker}.` | `Enabled, but the next wake is held: {blocker}.` | |
| Sentence: confirming | `seatTick.sentence.confirming` | Rewritten | `Очікуємо підтвердження доставки.` | `Awaiting delivery confirmation.` | |
| Sentence: stale | `seatTick.sentence.stale` | Rewritten | `Застаріло: остання перевірка {age} (кожні {every} хв).` | `Stale: last check {age} (every {every} min).` | |
| Sentence: stale (no check) | `seatTick.sentence.staleNoCheck` | Rewritten | `Застаріло: перевірок не зафіксовано (кожні {every} хв).` | `Stale: no check recorded (every {every} min).` | |
| Sentence: stale (checks off) | `seatTick.sentence.staleChecksOff` | Rewritten | `У цьому Delegatus перевірки вимкнено — оркестратор не прокидатиметься.` | `Checks are off in this Delegatus — the orchestrator will not wake.` | See Legatus form in §12 |
| Sentence: unknown (no row) | `seatTick.sentence.unknownNoRow` | Rewritten | `Стан невідомий: тікер ще не записував цей проєкт.` | `State unknown: the tick has not recorded this project yet.` | |
| Sentence: unknown (unreadable) | `seatTick.sentence.unknownUnreadable` | Rewritten | `Стан невідомий: не вдалося прочитати запис тікера.` | `State unknown: could not read the tick record.` | |
| Blocker: unresolved | `seatTick.blocker.unresolved` | Rewritten | `незавершене пробудження від {age}` | `unresolved wake since {age}` | |
| Blocker: unconfirmed | `seatTick.blocker.unconfirmed` | Rewritten | `доставку не підтверджено (спроба {age})` | `delivery unconfirmed (attempted {age})` | |
| Blocker: unresolved dispatch | `seatTick.blocker.unresolvedDispatch` | Rewritten | `незавершене пробудження від {age} ({dispatch})` | `unresolved wake since {age} (dispatch {dispatch})` | |
| Blocker: retry guard | `seatTick.blocker.retryGuard` | Rewritten | `запобіжник повторів: {reason} ({wakes} без змін)` | `retry guard: {reason} ({wakes} wakes with no change)` | |
| Blocker: source gap | `seatTick.blocker.sourceGap` | Rewritten | `джерело недоступне: {source} від {since} ({gap})` | `source gap: {source} since {since} ({gap})` | |
| Blocker: check errors | `seatTick.blocker.checkErrors` | Rewritten | `помилки перевірок від {since}` | `checks keep failing since {since}` | |
| Blocker: migration pending | `seatTick.blocker.migrationPending` | Rewritten | `триває перенесення обліку тікера` | `tick accounting import is still running` | |
| Blocker: migration blocked | `seatTick.blocker.migrationBlocked` | Rewritten | `перенесення обліку заблоковано` | `tick accounting import is blocked` | |
| Source: pull requests | `seatTick.source.pullRequests` | Rewritten | `запити на злиття` | `pull requests` | Replaces «пул-реквести» |
| Source: children | `seatTick.source.children` | Rewritten | `запущені виконавці` | `spawned workers` | Replaces «воркери» |
| Dispatch: active | `seatTick.dispatch.active` | Kept | `активне` | `active` | |
| Dispatch: refused | `seatTick.dispatch.refused` | Kept | `відхилено` | `refused` | |
| Reason: lane event | `seatTick.reason.laneEvent` | Kept | `подія конвеєра` | `lane event` | |
| Reason: unmerged PR | `seatTick.reason.unmergedPr` | Rewritten | `незлитий запит на злиття` | `unmerged pull request` | Replaces «пул-реквест» |
| Reason: stalled | `seatTick.reason.stalled` | Kept | `конвеєр застряг` | `stalled lane` | |
| Reason: stopped lane | `seatTick.reason.stoppedLane` | Kept | `перегляд зупинених конвеєрів` | `stopped lanes to review` | |
| Reason: autonomy idle | `seatTick.reason.autonomyIdle` | Rewritten | `пошук автономної роботи` | `find autonomous work` | Lowercase to match sibling reasons |
| Reason: autonomy ended | `seatTick.reason.autonomyEnded` | Rewritten | `звіт про автономію` | `autonomy end report` | Lowercase to match sibling reasons |
| Reason: unstarted task | `seatTick.reason.unstartedTask` | Kept | `незапущене завдання` | `unstarted task` | |
| Reason: overdue task | `seatTick.reason.overdueTask` | Kept | `прострочене завдання` | `overdue task` | |
| Reason: interval | `seatTick.reason.interval` | Kept | `інтервал` | `interval` | |
| Reason: child terminal | `seatTick.reason.childTerminal` | Rewritten | `виконавець завершився` | `finished worker` | Replaces «воркер» |
| Reason: own lane settled | `seatTick.reason.ownLaneSettled` | Kept | `конвеєр оркестратора завершився` | `your lane settled` | |
| Reason: maintenance settled | `seatTick.reason.maintenanceSettled` | Kept | `обслуговування дошки завершено` | `board maintenance finished` | |
| Reason: deploy settled | `seatTick.reason.deploySettled` | Rewritten | `розгортання завершено` | `your deploy settled` | Replaces «деплой» |
| Reason: release settled | `seatTick.reason.releaseSettled` | Kept | `реліз завершено` | `release finished` | |
| Reason: release blocked | `seatTick.reason.releaseBlocked` | Kept | `реліз чекає` | `release waiting` | |
| Reason: permission request | `seatTick.reason.permissionRequest` | Kept | `чекає запит дозволу` | `permission request waiting` | |
| Reason: worker ask | `seatTick.reason.workerAsk` | Rewritten | `питання виконавця` | `worker question waiting` | Shorter; replaces «воркера» |
| Reason: legatus question | `seatTick.reason.legatusQuestion` | Kept | `форма чекає на відповідь` | `form waiting for answer` | |
| Reason: capacity critical | `seatTick.reason.capacityCritical` | Kept | `критичне навантаження машини` | `critical machine load` | |
| Reason: operator launch | `seatTick.reason.operatorLaunch` | Kept | `оператор запустив агента` | `operator launched an agent` | |
| Reason: legatus message | `seatTick.reason.legatusMessage` | Kept | `Легат надіслав повідомлення` | `Legatus sent a message` | |
| Reason: disk pressure | `seatTick.reason.diskPressure` | Kept | `мало місця на диску` | `disk space is low` | |
| Reason: disk cleaner | `seatTick.reason.diskCleaner` | Kept | `прибирання диска завершено` | `disk cleanup finished` | |
| Outcome: landed | `seatTick.outcome.landed` | Kept | `доставлено` | `landed` | |
| Outcome: deferred | `seatTick.outcome.deferred` | Rewritten | `відкладено` | `deferred` | Shorter |
| Outcome: queued | `seatTick.outcome.queued` | Kept | `у черзі` | `queued` | |
| Outcome: held | `seatTick.outcome.held` | Kept | `утримується` | `held` | |
| Outcome: uncertain | `seatTick.outcome.uncertain` | Kept | `невизначено` | `uncertain` | |
| Outcome: failed | `seatTick.outcome.failed` | Kept | `не вдалося` | `failed` | |
| Outcome: dropped | `seatTick.outcome.dropped` | Kept | `скинуто` | `dropped` | |
| Outcome: revoked | `seatTick.outcome.revoked` | Kept | `відкликано` | `revoked` | |

---

## 3. Full Autonomy (`Повна автономія` / `Full autonomy`)

| Element / State | Key | Status | Ukrainian (`uk.ts`) | English (`en.ts`) | Placement / Notes |
| --- | --- | --- | --- | --- | --- |
| Root row & sub-page title | `seatTick.autonomy.head` | Kept | `Повна автономія` | `Full autonomy` | Root list item and sub-page heading |
| Root value: off | `seatTick.state.off` | **NEW** | `вимкнено` | `off` | |
| Root value: timed | `seatTick.autonomy.rootUntil` | **NEW** | `до {time}` | `until {time}` | Lowercase root value, e.g. `до 18:00` |
| Root value: unlimited | `seatTick.autonomy.rootUnlimited` | **NEW** | `без терміну` | `no end` | Lowercase root value |
| Sub-page toggle label | `seatTick.toggle.enable` | **NEW** | `Увімкнути` | `Enable` | Beside the switch |
| Switch aria: enable | `seatTick.autonomy.enableAria` | Kept | `Увімкнути повну автономію` | `Turn full autonomy on` | |
| Switch aria: disable | `seatTick.autonomy.disableAria` | Kept | `Вимкнути повну автономію` | `Turn full autonomy off` | |
| Sub-page hint | `seatTick.autonomy.about` | Rewritten | `Оркестратор сам веде й шукає роботу; заборони діють як раніше.` | `The orchestrator leads and finds work on its own; forbidden rules still apply.` | Moved off root to sub-page hint; see Legatus form in §12 |
| Duration select label | `seatTick.autonomy.durationLabel` | Kept | `Тривалість` | `Duration` | Shown when autonomy draft is on |
| Duration option: hours | `seatTick.autonomy.hours` | Kept | `{n} год` | `{n} h` | 8 / 12 / 24 |
| Duration option: unlimited | `seatTick.autonomy.unlimited` | Kept | `Без терміну` | `No end` | |
| Duration option: keep stored end | `seatTick.autonomy.keep` | Kept | `До {time}` | `Until {time}` | |
| Conditional hint (wakes off) | `seatTick.autonomy.wakesToo` | Rewritten | `Увімкне також пробудження оркестратора.` | `Also turns orchestrator wakes on.` | Shown only when stored wakes are off; see Legatus form in §12 |
| Status line (timed) | `seatTick.autonomy.status` | Rewritten | `Автономія до {time} · лишилось\u00A0{left}` | `Autonomy until {time} · {left}\u00A0left` | Shown on Status sub-page (and sub-page top when active) |
| Status line (unlimited) | `seatTick.autonomy.statusUnlimited` | Rewritten | `Автономія без терміну · з {time}` | `Autonomy, no end · since {time}` | Shown on Status sub-page |
| Time-left fragment | `seatTick.autonomy.left` | Kept | `{h}\u00A0год\u00A0{m}\u00A0хв` | `{h}\u00A0h\u00A0{m}\u00A0min` | |

---

## 4. Turbo (`Турбо` / `Turbo`)

### 4.1 Root Row & Sub-Page

*(The «Форсаж» `TurboSwitch` control and immediate-save `TurboDialog` remain intact per `docs/design/turbo-mode.md`.)*

| Element / State | Key | Status | Ukrainian (`uk.ts`) | English (`en.ts`) | Placement / Notes |
| --- | --- | --- | --- | --- | --- |
| Root row & sub-page title | `seatTick.turbo.head` | Kept | `Турбо` | `Turbo` | Root list item and sub-page heading |
| Root value: off | `seatTick.state.off` | **NEW** | `вимкнено` | `off` | |
| Root value: unavailable | `seatTick.state.unavailable` | **NEW** | `недоступно` | `unavailable` | |
| Root value: switching | `seatTick.turbo.rootSwitching` | **NEW** | `перемикаю {done}/{total}` | `switching {done}/{total}` | While sweep runs |
| Root value: timed (free) | `seatTick.turbo.rootUntil` | **NEW** | `до {time}` | `until {time}` | |
| Root value: timed (paid credits) | `seatTick.turbo.rootUntilPaid` | **NEW** | `до {time} · кредити` | `until {time} · credits` | |
| Root value: unlimited | `seatTick.turbo.rootUnlimited` | **NEW** | `до вимкнення` | `until off` | |
| Switch aria | `seatTick.turbo.aria` | Kept | `Турбо-режим` | `Turbo mode` | On `TurboSwitch` inside Turbo sub-page |
| Sub-page hint (off) lead | `seatTick.turbo.aboutHead` | Kept | `Турбо:` | `Turbo:` | |
| Sub-page hint (off) body | `seatTick.turbo.about` | Rewritten | `найшвидший рівень Codex; ліміти витрачаються швидше.` | `fastest Codex speed; limits are spent faster.` | Shorter, lives inside Turbo sub-page |
| Sub-page caption (on, free) lead | `seatTick.turbo.onFreeHead` | Rewritten | `Без кредитів:` | `No credits:` | |
| Sub-page caption (on, free) body | `seatTick.turbo.onFree` | Kept | `лише включені ліміти акаунтів.` | `included account limits only.` | |
| Sub-page caption (on, paid) lead | `seatTick.turbo.onPaidHead` | Rewritten | `Із кредитами:` | `With credits:` | |
| Sub-page caption (on, paid) body | `seatTick.turbo.onPaid` | Rewritten | `після ліміту {accounts} списує кредити.` | `after the limit, {accounts} spends credits.` | |
| Sub-page caption tail | `seatTick.turbo.onTail` | Rewritten | `Вимкнення діє з наступного ходу.` | `Turning off applies from the next turn.` | |
| Sub-page disabled lead | `seatTick.turbo.disabledHead` | Rewritten | `Недоступно:` | `Unavailable:` | |
| Disabled: no faster tier | `seatTick.turbo.disabled.no-faster-tier` | Rewritten | `в акаунтів Codex немає швидшого рівня.` | `allowed Codex accounts have no faster tier.` | |
| Disabled: no account | `seatTick.turbo.disabled.no-account` | Rewritten | `немає підключеного акаунта Codex.` | `no allowed Codex account connected.` | |
| Disabled: unreadable | `seatTick.turbo.disabled.unreadable` | Rewritten | `не вдалося прочитати прив’язки акаунтів.` | `could not read account bindings.` | |
| Status sub-page line (timed) | `seatTick.turbo.status` | Kept | `Турбо до {time}` | `Turbo until {time}` | |
| Status sub-page line (unlimited) | `seatTick.turbo.statusUnlimited` | Rewritten | `Турбо до вимкнення` | `Turbo until off` | |
| Status suffix: switching | `seatTick.turbo.statusSwitching` | Rewritten | ` · перемикаю {done}/{total}` | ` · switching {done}/{total}` | |
| Status suffix: ending soon | `seatTick.turbo.statusLeft` | Rewritten | ` · ще {m} хв` | ` · {m} min left` | |
| Status suffix: failed count | `seatTick.turbo.statusFailed` | Rewritten | ` · не перемкнено: {count} (Деталі)` | ` · not switched: {count} (Details)` | |

### 4.2 Turbo Confirmation Dialog (`TurboDialog`, Preserved Paid-Credit Safety Copy)

*(All cost and credit disclosures from `docs/design/turbo-mode.md` stay intact; only `dialog.claude` removes the English «usage credits» phrase in Ukrainian.)*

| Key | Status | Ukrainian (`uk.ts`) | English (`en.ts`) |
| --- | --- | --- | --- |
| `seatTick.turbo.dialog.title` | Kept | `Увімкнути турбо?` | `Turn Turbo on?` |
| `seatTick.turbo.dialog.lead` | Kept | `Агенти Codex цього проєкту працюватимуть на найшвидшій швидкості, яку дає їхній акаунт. Ліміти витрачатимуться в кілька разів швидше.` | `This project's Codex agents will run at the fastest speed their account offers. Limits will be spent several times faster.` |
| `seatTick.turbo.dialog.nowHead` | Kept | `Зараз` | `Now` |
| `seatTick.turbo.dialog.now` | Kept | `Перейдуть на нову швидкість розмов Codex: {count} (етапів ліній — {stages}, агентів — {agents}). Ті, що працюють, завершать поточний крок, зупиняться й одразу продовжать швидше.` | `Codex conversations moving to the new speed: {count} ({stages} pipeline stages, {agents} agents). Those working finish their current step, stop and continue faster at once.` |
| `seatTick.turbo.dialog.nowNone` | Kept | `Зараз немає розмов Codex, які можна пришвидшити.` | `No live Codex conversation can be sped up right now.` |
| `seatTick.turbo.dialog.nowLoading` | Kept | `Рахую розмови…` | `Counting conversations…` |
| `seatTick.turbo.dialog.previewFailed` | Kept | `Не вдалося прочитати акаунти й розмови. Закрийте й спробуйте ще раз.` | `The accounts and conversations could not be read. Close this and try again.` |
| `seatTick.turbo.dialog.nextHead` | Kept | `Далі` | `Next` |
| `seatTick.turbo.dialog.next` | Kept | `Які наступні етапи ліній пришвидшити, вирішить оркестратор.` | `The orchestrator decides which upcoming pipeline stages to speed up.` |
| `seatTick.turbo.dialog.accountsHead` | Kept | `Дозволені акаунти Codex` | `Allowed Codex accounts` |
| `seatTick.turbo.dialog.tierUltraAndFast` | Kept | `Ultrafast для {models}, Fast для інших` | `Ultrafast for {models}, Fast for the others` |
| `seatTick.turbo.dialog.tierUltra` | Kept | `Ultrafast для {models}` | `Ultrafast for {models}` |
| `seatTick.turbo.dialog.tierFast` | Kept | `Fast для всіх моделей` | `Fast for every model` |
| `seatTick.turbo.dialog.tierNone` | Kept | `Швидших рівнів немає` | `No faster tier` |
| `seatTick.turbo.dialog.week` | Kept | `тиждень {percent} % · скидання {date}` | `week {percent} % · resets {date}` |
| `seatTick.turbo.dialog.weekNoReset` | Kept | `тиждень {percent} %` | `week {percent} %` |
| `seatTick.turbo.dialog.weekUnknown` | Kept | `тиждень: даних немає` | `week: no reading` |
| `seatTick.turbo.dialog.creditFree` | Kept | `Без кредитів: турбо лише до 90 % ліміту` | `Without credits: Turbo only up to 90 % of the limit` |
| `seatTick.turbo.dialog.creditPaid` | Kept | `З кредитами: після ліміту платить кредитами з балансу` | `With credits: after the limit it pays with credits from its balance` |
| `seatTick.turbo.dialog.creditNone` | Kept | `Кредитів немає` | `No credits` |
| `seatTick.turbo.dialog.shared` | Kept | `{ one: "Його також використовує ще {count} проєкт", few: "Його також використовують ще {count} проєкти", many: "Його також використовують ще {count} проєктів", other: "Його також використовують ще {count} проєкту" }` | `{ one: "{count} other project also uses it", other: "{count} other projects also use it" }` |
| `seatTick.turbo.dialog.unavailable.signed-out` | Kept | `Недоступний: акаунт не підключено` | `Unavailable: the account is not connected` |
| `seatTick.turbo.dialog.unavailable.removed` | Kept | `Недоступний: акаунт видалено` | `Unavailable: the account was removed` |
| `seatTick.turbo.dialog.creditsHead` | Kept | `Платні кредити` | `Paid credits` |
| `seatTick.turbo.dialog.creditsToggle` | Kept | `Дозволити платні кредити` | `Allow paid credits` |
| `seatTick.turbo.dialog.creditsText` | Kept | `Це платно. Коли включений ліміт скінчиться, турбо продовжить за кредити з балансу акаунта, до кінця турбо. Витрачатимуть кредити:` | `This costs money. When the included limit runs out, Turbo continues on credits from the account's balance until Turbo ends. These would spend credits:` |
| `seatTick.turbo.dialog.creditsRow` | Kept | `{account} · {tiers} · баланс {balance}` | `{account} · {tiers} · balance {balance}` |
| `seatTick.turbo.dialog.creditsBalanceUnknown` | Kept | `невідомий` | `unknown` |
| `seatTick.turbo.dialog.creditsFoot` | Kept | `Без позначки турбо не витрачає жодного кредиту. Інші проєкти на цих акаунтах кредитів не отримують.` | `Without the tick Turbo spends no credit at all. Other projects on these accounts get no credits.` |
| `seatTick.turbo.dialog.creditsNone` | Kept | `Жоден дозволений акаунт не має кредитів` | `No allowed account holds credits` |
| `seatTick.turbo.dialog.paidUltraAndFast` | Kept | `Ultrafast і Fast` | `Ultrafast and Fast` |
| `seatTick.turbo.dialog.paidUltra` | Kept | `Ultrafast` | `Ultrafast` |
| `seatTick.turbo.dialog.paidFast` | Kept | `Fast` | `Fast` |
| `seatTick.turbo.dialog.claude` | Rewritten | `Claude не змінюється: швидкий режим Claude оплачується окремо, з додаткових кредитів.` | `Claude is unchanged: Claude's fast mode is billed separately, from usage credits.` |
| `seatTick.turbo.dialog.duration` | Kept | `Тривалість` | `Duration` |
| `seatTick.turbo.dialog.hours` | Kept | `{n} год` | `{n} h` |
| `seatTick.turbo.dialog.untilOff` | Kept | `До вимкнення` | `Until turned off` |
| `seatTick.turbo.dialog.durationNote` | Kept | `З кредитами турбо має строк: від 1 до 8 год.` | `With credits Turbo has an end: 1 to 8 h.` |
| `seatTick.turbo.dialog.cancel` | Kept | `Скасувати` | `Cancel` |
| `seatTick.turbo.dialog.confirm` | Kept | `Увімкнути турбо` | `Turn Turbo on` |

---

## 5. Wakes & Instructions / Notes (`Пробудження` / `Wakes`)

*(On the root list, «Пробудження» is one row with no inline toggle. Opening it shows the wakes switch, interval, term, instructions, agent notes, and schedule reset. If a future layout splits «Вказівки й нотатки» into its own row as in `menu.js`, use `seatTick.nav.instructions` below.)*

| Element / State | Key | Status | Ukrainian (`uk.ts`) | English (`en.ts`) | Placement / Notes |
| --- | --- | --- | --- | --- | --- |
| Root row & sub-page title | `seatTick.wakesHead` | Rewritten | `Пробудження` | `Wakes` | Shorter than `Пробудження оркестратора`; Legatus form stays `Пробудження Легата` (§12) |
| Optional split row/sub-page title | `seatTick.nav.instructions` | **NEW** | `Вказівки й нотатки` | `Instructions & notes` | Only if instructions/notes ever open as a separate sub-page |
| Root value: enabled (no notes) | `seatTick.everyMin`, `seatTick.everyHour`, `seatTick.everyDay` | Kept | `кожні {n} хв` / `кожні {n} год` / `кожні {n} д` | `every {n} min` / `every {n} h` / `every {n} d` | Reuses `seatTickIntervalWord` |
| Root value: enabled with notes | `seatTick.wakes.rootWithNotes` | **NEW** | `{interval} · {count}\u00A0нот.` | `{interval} · {count}\u00A0notes` | Compact note badge when `notes.length > 0` |
| Root value: off | `seatTick.state.off` | **NEW** | `вимкнено` | `off` | |
| Sub-page toggle label | `seatTick.toggle.enable` | **NEW** | `Увімкнути` | `Enable` | |
| Switch aria: enable | `seatTick.enableAria` | Rewritten | `Увімкнути пробудження` | `Turn wakes on` | |
| Switch aria: disable | `seatTick.disableAria` | Rewritten | `Вимкнути пробудження` | `Turn wakes off` | |
| Interval field label | `seatTick.intervalLabel` | Rewritten | `Кожні, хв` | `Every, min` | Matches prototype `menu.js` |
| Interval placeholder | `seatTick.intervalPlaceholder` | Kept | `{minutes} (типово)` | `{minutes} (default)` | |
| Interval hint (below check cadence) | `seatTick.intervalHint` | Rewritten | `Перевірки кожні {every} хв — менший інтервал спрацює на кожній.` | `Checks run every {every} min — shorter values wake on every check.` | Conditional hint |
| Interval hint (checks off) | `seatTick.intervalHintChecksOff` | Rewritten | `У цьому Delegatus перевірки вимкнено — пробудження не надсилатимуться.` | `Checks are off in this Delegatus — no wake will be sent.` | Removes «інсталяція» |
| Term select label | `seatTick.untilLabel` | Kept | `Термін` | `Until` | Shown when leaving defaults |
| Term option: no end | `seatTick.untilStands` | Kept | `Без терміну` | `No end` | |
| Term option: keep stored | `seatTick.untilKeep` | Kept | `До {time}` | `Until {time}` | |
| Term option: 1 h | `seatTick.until1h` | Rewritten | `1 год` | `1 hour` | Drops verbose «від зараз» / «from now» |
| Term option: 4 h | `seatTick.until4h` | Rewritten | `4 год` | `4 hours` | |
| Term option: 24 h | `seatTick.until24h` | Rewritten | `24 год` | `24 hours` | |
| Term option: 7 d | `seatTick.until7d` | Rewritten | `7 днів` | `7 days` | |
| Instructions textarea label | `seatTick.reasonLabel` | Rewritten | `Вказівки` | `Instructions` | Shorter than `Вказівки на кожне пробудження`; cadence is in `reasonHint` |
| Instructions hint (base) | `seatTick.reasonHint` | Rewritten | `Надсилаються на кожне пробудження.` | `Sent on every wake.` | Concise 1-line sub-page hint |
| Instructions hint (legacy lines) | `seatTick.reasonHintUnknown` | Rewritten | `Є старіші рядки без автора.` | `Includes older lines with no author.` | Appended only when unknown-author lines exist |
| Instructions hint (with notes) | `seatTick.reasonHintNotes` | Rewritten | `Ліміт 500 символів — разом із нотатками.` | `500-char limit includes notes below.` | Appended only when `notes.length > 0` |
| Instructions hint (schedule rule) | `seatTick.reasonHintSchedule` | Rewritten | `Для зміни розкладу потрібні вказівки; скидання їх зберігає.` | `Schedule changes need instructions; resets keep them.` | Kept concise |
| Character counter (≥ 450) | `seatTick.instructionsCharacterCount` | Rewritten | `{count} / 500` | `{count} / 500` | Replaces verbose `{count} / 500 символів у всіх рядках` |
| Over-limit badge | `seatTick.instructionsOverLimit` | Rewritten | `+{over} понад ліміт` | `+{over} over limit` | Compact beside counter |
| Over-limit split (field only) | `seatTick.instructionsOverLimitField` | Rewritten | `Скоротіть текст у полі.` | `Shorten the text in the field.` | |
| Over-limit split (field + notes) | `seatTick.instructionsOverLimitSplit` | Rewritten | `Поле: {field} · нотатки: {notes}. Скоротіть поле або приберіть нотатку.` | `Field: {field} · notes: {notes}. Shorten the field or remove a note.` | |
| Save error: over 500 chars | `seatTick.instructionsOverLimitError` | Rewritten | `Вказівки перевищують 500 символів ({count}). Скоротіть текст і збережіть ще раз.` | `Instructions exceed 500 characters ({count}). Shorten the text and save again.` | |
| Save error: instructions required | `seatTick.instructionsRequiredError` | Rewritten | `Для вимкнення або зміни інтервалу потрібні вказівки: напишіть, що робити агенту й коли зупинитися.` | `Instructions are required to pause wakes or change the cadence: write what the agent should do and when to stop.` | Replaces «тихий тік» |
| Notes list heading | `seatTick.instruction.notesHead` | Rewritten | `Нотатки` | `Notes` | Each note row already shows its author (`Оркестратор` / `Легат` / `Агент`); see §12 |
| Note author: seat | `seatTick.instruction.seat` | Kept | `Оркестратор` | `Orchestrator` | Maps to `legatus.title` on Legatus |
| Note author: agent | `seatTick.instruction.agent` | Rewritten | `Агент` | `Agent` | Shorter than `Сесія агента` |
| Note date unknown | `seatTick.instruction.dateUnknown` | Rewritten | `без дати` | `no date` | |
| Note character count | `seatTick.instruction.characters` | Kept | `{count}\u00A0симв.` | `{count}\u00A0chars` | Shown when total ≥ 450 |
| Note action: remove | `seatTick.instruction.remove` | Kept | `Прибрати` | `Remove` | |
| Note aria: remove | `seatTick.instruction.removeAria` | Kept | `Прибрати нотатку: {author}` | `Remove the note from {author}` | |
| Note action: undo | `seatTick.instruction.undo` | Kept | `Повернути` | `Undo` | |
| Note aria: undo | `seatTick.instruction.undoAria` | Kept | `Залишити нотатку: {author}` | `Keep the note from {author}` | |
| Note removed tag | `seatTick.instruction.removed` | Rewritten | `Прибереться після збереження` | `Removed on save` | |
| Save error: notes changed | `seatTick.instruction.notesChangedError` | Rewritten | `Нотатки змінилися, поки меню було відкрите. Перегляньте їх і збережіть ще раз.` | `Notes changed while the menu was open. Check them and save again.` | See §12 |
| Restore defaults button | `seatTick.restore` | Rewritten | `Скинути розклад` | `Reset schedule` | Shorter and more accurate: restores schedule defaults while keeping instructions |

---

## 6. Board Maintenance (`Обслуговування` → `Обслуговування дошки`)

> **Provider & model icons (operator requirement):** Inside the `AgentPicker` on the Board Maintenance sub-page (and any other provider/model picker inside the ticker), every **engine/provider** choice displays its `EngineMark` (`src/components/EngineMark.tsx`) and every **model** choice displays its model glyph (`src/components/kanban/modelGlyph.ts` / `identityMarks.tsx`). Labels below stay short so icon + name fit cleanly on one line at 320 px and 390 px.

| Element / State | Key | Status | Ukrainian (`uk.ts`) | English (`en.ts`) | Placement / Notes |
| --- | --- | --- | --- | --- | --- |
| Root row title | `seatTick.nav.maintenance` | **NEW** | `Обслуговування` | `Maintenance` | Short 1-word root row title |
| Sub-page title | `seatTick.maintenance.head` | Kept | `Обслуговування дошки` | `Board maintenance` | Full title inside the sub-page |
| Root value: off | `seatTick.state.off` | **NEW** | `вимкнено` | `off` | |
| Root value: running | `seatTick.state.running` | **NEW** | `триває` | `running` | |
| Root value: failed | `seatTick.state.failed` | **NEW** | `помилка` | `failed` | Warning dot |
| Root value: paused | `seatTick.state.paused` | **NEW** | `пауза` | `paused` | When wakes are off |
| Root value: items need operator | `seatTick.maintenance.rootNeedYou` | **NEW** | `{ one: "{count} чекає", few: "{count} чекають", many: "{count} чекають", other: "{count} чекають" }` | `{ one: "{count} needs you", other: "{count} need you" }` | Warning dot; takes precedence over interval when `attentionCount > 0` |
| Root value: scheduled | `seatTick.everyHour` | Kept | `кожні {n} год` | `every {n} h` | Normal healthy state |
| Sub-page toggle label | `seatTick.toggle.enable` | **NEW** | `Увімкнути` | `Enable` | |
| Switch aria: enable | `seatTick.maintenance.enableAria` | Kept | `Увімкнути обслуговування дошки` | `Turn board maintenance on` | |
| Switch aria: disable | `seatTick.maintenance.disableAria` | Kept | `Вимкнути обслуговування дошки` | `Turn board maintenance off` | |
| Sub-page hint (replaces `about` + `clause`) | `seatTick.maintenance.aboutNoAgent` | Rewritten | `Упорядковує задачі й закриває застарілі конвеєри (понад 14 днів або вже злиті). На паузі, коли пробудження вимкнено.` | `Tidies tasks and closes stale lanes (over 14 days idle or already merged). Pauses while wakes are off.` | Single concise hint; drops duplicate engine/model text (`seatTick.maintenance.about` & `clause` dropped) |
| Agent picker group label | `seatTick.maintenance.agentLabel` | Kept | `Агент` | `Agent` | Above engine / model / effort controls |
| Engine picker label / aria | `seatTick.maintenance.engineAria` | Rewritten | `Рушій` | `Engine` | Matches `onboarding.agents.col.engine`; rendered with `EngineMark` |
| Model picker label / aria | `seatTick.maintenance.modelAria` | Rewritten | `Модель` | `Model` | Matches `onboarding.agents.col.model`; rendered with model glyph |
| Effort picker label / aria | `seatTick.maintenance.effortAria` | Rewritten | `Зусилля` | `Effort` | Matches `onboarding.agents.col.effort` |
| Error: agent catalog unreadable | `seatTick.maintenance.agentUnreadable` | Rewritten | `Не вдалося прочитати список агентів. Змініть його в «Налаштування → Призначення агентів».` | `Could not read agent mapping. Change it in Settings → Agent mapping.` | |
| Interval field label | `seatTick.maintenance.intervalLabel` | Rewritten | `Кожні, год` | `Every, hours` | Shared with Curator sub-page |
| Interval placeholder | `seatTick.maintenance.intervalPlaceholder` | Kept | `{hours} (типово)` | `{hours} (default)` | |
| Row label: last run | `seatTick.maintenance.row.last` | Rewritten | `Останній` | `Last` | Shared with Curator sub-page |
| Row label: next run | `seatTick.maintenance.row.next` | Rewritten | `Наступний` | `Next` | Shared with Curator sub-page |
| Last run: succeeded | `seatTick.maintenance.lastDone` | Rewritten | `{time} · змінено {n}` | `{time} · {n} changed` | |
| Last run: failed | `seatTick.maintenance.lastFailedWhy` | Rewritten | `Помилка {time} · {reason}` | `Failed {time} · {reason}` | |
| Action link: items need you | `seatTick.maintenance.needYou` | Kept | `{ one: "{count} чекає на вас", few: "{count} чекають на вас", many: "{count} чекають на вас", other: "{count} чекають на вас" }` | `{ one: "{count} needs you", other: "{count} need you" }` | Clickable link with `↗` icon to open maintenance card |
| Action link: accounts | `seatTick.maintenance.accounts` | Kept | `Акаунти` | `Accounts` | Clickable link with `↗` icon on `no-account` failure |
| Action link: open run card | `seatTick.maintenance.openRun` | Rewritten | `Картка запуску` | `Run card` | Clickable link with `↗` icon |
| Next run: off | `seatTick.maintenance.next.off` | Rewritten | `вимкнено` | `off` | |
| Next run: first run | `seatTick.maintenance.next.firstRun` | Rewritten | `перший запуск ≈ {time}` | `first run ≈ {time}` | |
| Next run: scheduled time | `seatTick.maintenance.next.at` | Rewritten | `≈ {time}` | `≈ {time}` | |
| Next run: after live run | `seatTick.maintenance.next.afterRun` | Rewritten | `після поточного` | `after current run` | |
| Next run: paused (wakes off) | `seatTick.maintenance.pausedWakesOff` | Rewritten | `пауза (пробудження вимкнено)` | `paused (wakes off)` | |
| Next run: deployment active | `seatTick.maintenance.next.waitingDeployment` | Rewritten | `чекає на розгортання` | `waiting for deployment` | Replaces «деплой» |
| Next run: no seat | `seatTick.maintenance.next.waitingNoSeat` | Rewritten | `немає оркестратора` | `no orchestrator` | |
| Next run: checks off | `seatTick.maintenance.next.checksOff` | Rewritten | `перевірки вимкнено` | `checks are off` | |
| Warning: run store unreadable | `seatTick.maintenance.runsUnreadable` | Rewritten | `Не вдалося прочитати історію запусків; налаштування працює.` | `Could not read run history; the setting still works.` | |
| Status sub-page: off | `seatTick.maintenance.status.off` | Kept | `Обслуговування вимкнено` | `Maintenance off` | Used on Status sub-page |
| Status sub-page: running | `seatTick.maintenance.status.running` | Kept | `Обслуговування триває з {time}` | `Maintenance running since {time}` | |
| Status sub-page: running (no time) | `seatTick.maintenance.status.runningNoTime` | Kept | `Обслуговування триває` | `Maintenance running` | |
| Status sub-page: scheduled | `seatTick.maintenance.status.every` | Kept | `Обслуговування кожні {n} год · {result}` | `Maintenance every {n} h · {result}` | |
| Status fragment: done | `seatTick.maintenance.status.done` | Kept | `готово {time}` | `done {time}` | Also used by Curator last run |
| Status fragment: failed | `seatTick.maintenance.status.failed` | Rewritten | `помилка {time}` | `failed {time}` | Also used by Curator last run |
| Status fragment: never | `seatTick.maintenance.status.never` | Kept | `ще не запускалось` | `never run` | |
| Status fragment: changed | `seatTick.maintenance.status.changed` | Kept | `змінено {n}` | `{n} changed` | |
| Status fragment: nobody waiting | `seatTick.maintenance.status.nobody` | Rewritten | `нічого не чекає` | `nothing needs you` | |
| Status fragment: next | `seatTick.maintenance.status.next` | Kept | `наступний ≈ {time}` | `next ≈ {time}` | |
| Status fragment: first run | `seatTick.maintenance.status.firstRun` | Kept | `перший ≈ {time}` | `first run ≈ {time}` | |
| Status fragment: retry | `seatTick.maintenance.status.retry` | Kept | `повтор ≈ {time}` | `retry ≈ {time}` | |
| Failure: no account | `seatTick.maintenance.failure.noAccount` | Rewritten | `немає акаунта {engine}` | `no {engine} account available` | |
| Failure: no repository | `seatTick.maintenance.failure.noRepository` | Rewritten | `теку репозиторію не знайдено` | `repository folder not found` | |
| Failure: launch refused | `seatTick.maintenance.failure.launchRefused` | Rewritten | `Delegatus відхилив запуск` | `Delegatus refused the launch` | |
| Failure: launch failed | `seatTick.maintenance.failure.launchFailed` | Kept | `агент не запустився` | `agent did not start` | |
| Failure: host died | `seatTick.maintenance.failure.hostDied` | Rewritten | `процес агента перервався` | `agent process stopped mid-run` | |
| Failure: turn error | `seatTick.maintenance.failure.turnError` | Rewritten | `помилка агента` | `agent ended with an error` | |
| Failure: agent fail | `seatTick.maintenance.failure.agentFail` | Rewritten | `агент не завершив перевірку` | `agent could not finish review` | |
| Failure: needs decision | `seatTick.maintenance.failure.needsDecision` | Kept | `потрібне рішення оператора` | `operator decision needed` | |
| Failure: timed out | `seatTick.maintenance.failure.timedOut` | Rewritten | `перевищено час (90 хв)` | `timed out (90 min)` | |
| Failure: unknown | `seatTick.maintenance.failure.unknown` | Rewritten | `невідома причина` | `unknown reason` | |

---

## 7. Role-Memory Curator (`Куратор пам’яті` → `Куратор пам’яті ролей`)

| Element / State | Key | Status | Ukrainian (`uk.ts`) | English (`en.ts`) | Placement / Notes |
| --- | --- | --- | --- | --- | --- |
| Root row title | `seatTick.nav.curation` | **NEW** | `Куратор пам’яті` | `Memory curator` | Short root row title |
| Sub-page title | `seatTick.curation.head` | Kept | `Куратор пам’яті ролей` | `Role memory curator` | Full title on sub-page |
| Root value: off | `seatTick.state.off` | **NEW** | `вимкнено` | `off` | |
| Root value: running | `seatTick.state.running` | **NEW** | `триває` | `running` | |
| Root value: paused | `seatTick.state.paused` | **NEW** | `пауза` | `paused` | For `wakes-off` or `memory-off` |
| Root value: no rules yet | `seatTick.curation.rootNoRules` | **NEW** | `без правил` | `no rules` | For `no-rules` |
| Root value: scheduled | `seatTick.everyHour` | Kept | `кожні {n} год` | `every {n} h` | Normal healthy state |
| Sub-page toggle label | `seatTick.toggle.enable` | **NEW** | `Увімкнути` | `Enable` | |
| Switch aria: enable | `seatTick.curation.enableAria` | Kept | `Увімкнути куратора пам’яті ролей` | `Enable role memory curator` | |
| Switch aria: disable | `seatTick.curation.disableAria` | Kept | `Вимкнути куратора пам’яті ролей` | `Disable role memory curator` | |
| Interval label | `seatTick.maintenance.intervalLabel` | Rewritten | `Кожні, год` | `Every, hours` | Reused |
| Live row label: running | `seatTick.curation.runningLabel` | Kept | `Триває` | `Running` | |
| Live row value: running | `seatTick.curation.runningSince` | Rewritten | `з {time}` | `since {time}` | Drops repeated «Працює» (label already says `Триває`) |
| Live row label: starting | `seatTick.curation.startingLabel` | Rewritten | `Запуск` | `Starting` | |
| Live row value: starting | `seatTick.curation.startingSince` | Rewritten | `з {time}` | `since {time}` | Drops repeated «Запускається» |
| Link: open conversation | `seatTick.curation.conversation` | Rewritten | `Розмова` | `Conversation` | Rendered with `↗` icon |
| Wait state: off | `seatTick.curation.off` | Rewritten | `вимкнено` | `off` | |
| Wait state: wakes off | `seatTick.curation.wakes-off` | Rewritten | `пауза (пробудження вимкнено)` | `paused (wakes off)` | |
| Wait state: memory off | `seatTick.curation.memory-off` | Rewritten | `пауза (пам’ять ролей вимкнена)` | `paused (role memory off)` | |
| Wait state: live run | `seatTick.curation.live-run` | Rewritten | `після поточного` | `after current run` | |
| Wait state: no rules | `seatTick.curation.no-rules` | Rewritten | `чекає на правила` | `waiting for rules` | |
| Empty state: never run | `seatTick.curation.never` | Kept | `ще не було` | `never` | |
| Error: read timed out | `seatTick.curation.readTimeout` | Rewritten | `Не вдалося оновити стан куратора.` | `Could not refresh curator state.` | Replaces «статус» |
| State tokens (claimed / launching / running / succeeded / failed) | `seatTick.curation.claimed`, `.launching`, `.running`, `.succeeded`, `.failed` | Kept | `запускається` / `запускається` / `працює` / `успішно` / `помилка` | `starting` / `starting` / `running` / `succeeded` / `failed` | Already 1-word tokens |
| Run count tokens | `seatTick.curation.count.calls`, `.changed`, `.rewritten`, `.merged`, `.moved`, `.split`, `.archived`, `.restored` | Kept | `{count} виклик/и/ів`, `{count} змінено`, `{count} переписано`, `{count} об’єднано`, `{count} переміщено`, `{count} розділено`, `{count} заархівовано`, `{count} відновлено` | `{count} call/s`, `{count} changed`, `{count} rewritten`, `{count} merged`, `{count} moved`, `{count} split`, `{count} archived`, `{count} restored` | Already concise |

---

## 8. Auto-Rotation (`Авторотація` → `Автоматична ротація`)

> **Operator decision (2026-12-20 14:37 UTC):** On the root list, Auto-rotation appears as **one line in the form «раз на 24 год»** (showing the real configured `maxAgeHours` value) paired with a concise **hint explaining context threshold and compaction sync**. Editing threshold `%` and hours happens on the Auto-rotation sub-page.

| Element / State | Key | Status | Ukrainian (`uk.ts`) | English (`en.ts`) | Placement / Notes |
| --- | --- | --- | --- | --- | --- |
| Root row title | `seatTick.nav.autoRotate` | **NEW** | `Авторотація` | `Auto-rotation` | Short 1-word root title |
| Sub-page title | `seatTick.autoRotate.head` | Kept | `Автоматична ротація` | `Auto-rotation` | Full title on sub-page |
| **Root one-line value (time active)** | `seatTick.autoRotate.rootEveryHours` | **NEW** | `раз на {n} год` | `every {n} h` | **Exact operator form** (e.g. `раз на 24 год`, `раз на 6 год`) |
| Root one-line value (threshold only, `maxAgeHours === 0`) | `seatTick.autoRotate.rootAtPercent` | **NEW** | `від {percent}%` | `at {percent}%` | Shown when time rotation is 0 and threshold is active |
| Root one-line value (off) | `seatTick.state.off` | **NEW** | `вимкнено` | `off` | |
| **Root hint: standard threshold** | `seatTick.autoRotate.rootHint` | **NEW** | `Або при {percent}% контексту — у першу паузу.` | `Or at {percent}% context — when idle.` | Explains context trigger beneath/beside the `раз на 24 год` line |
| **Root hint: compaction sync active** | `seatTick.autoRotate.rootHintCompaction` | **NEW** | `Поріг {percent}%, стиснення ~{compact} тис. — ротація з {rotate} тис.` | `Threshold {percent}%, compaction ~{compact}k — rotates at {rotate}k.` | Shown instead of `rootHint` when `value.compaction` is present |
| **Root hint: threshold only** | `seatTick.autoRotate.rootHintPercentOnly` | **NEW** | `У першу паузу; ротацію за часом вимкнено.` | `When idle; time-based rotation is off.` | Shown when `maxAgeHours === 0` |
| **Root hint: unknown context window** | `seatTick.autoRotate.rootHintWindowUnknown` | **NEW** | `Вікно моделі невідоме — ротація за контекстом не спрацює.` | `Model window unknown — context rotation will not trigger.` | Warning tone when `windowKnown === false` |
| **Root hint: last attempt failed** | `seatTick.autoRotate.rootHintFailed` | **NEW** | `Спроба о {time} не вдалася — повтор після {next}.` | `Attempt at {time} failed — retry after {next}.` | Warning dot + hint when `lastAttempt` failed |
| Sub-page toggle label | `seatTick.toggle.enable` | **NEW** | `Увімкнути` | `Enable` | |
| Switch aria: enable | `seatTick.autoRotate.enableAria` | Kept | `Увімкнути автоматичну ротацію` | `Turn auto-rotation on` | |
| Switch aria: disable | `seatTick.autoRotate.disableAria` | Kept | `Вимкнути автоматичну ротацію` | `Turn auto-rotation off` | |
| Sub-page hint | `seatTick.autoRotate.about` | Rewritten | `Замінює оркестратора з передачею справ у першу паузу за порогом контексту або часом.` | `Replaces the orchestrator with a handoff when idle, at the context or time limit.` | Concise sub-page description; see Legatus form in §12 |
| Field 1 label: threshold | `seatTick.autoRotate.thresholdLabel` | Rewritten | `Поріг контексту, %` | `Context threshold, %` | Shorter in EN too |
| Field 1 placeholder | `seatTick.autoRotate.thresholdPlaceholder` | Kept | `{percent}` | `{percent}` | |
| Field 2 label: age hours | `seatTick.autoRotate.ageLabel` | Rewritten | `Раз на, год` | `Every, hours` | Mirrors `раз на 24 год`; moves `(0 — вимк.)` into `ageHint` |
| Field 2 hint | `seatTick.autoRotate.ageHint` | **NEW** | `0 — не ротувати за часом` | `0 — disable time-based rotation` | Clean secondary hint under the hours input |
| Compaction sync note (sub-page) | `seatTick.autoRotate.compaction` | Rewritten | `Claude стискає на ~{compact} тис. токенів — ротація почнеться з {rotate} тис.` | `Claude compacts at ~{compact}k tokens — rotation starts at {rotate}k.` | Shown when `value.compaction` is present |
| Compaction warning (threshold ≥ ceiling) | `seatTick.autoRotate.compactionWarning` | **NEW** | `Стиснення на {compact}% випередить ротацію.` | `Compaction at {compact}% will run before rotation.` | From prototype `menu.js`, if live ceiling % is compared |
| Error: last attempt failed | `seatTick.autoRotate.lastFailed` | Rewritten | `Спроба о {time} не вдалася — оркестратор працює далі. Наступна після {next}.` | `Attempt at {time} failed — current orchestrator continues. Next try after {next}.` | See Legatus form in §12 |
| Warning: unknown window | `seatTick.autoRotate.windowUnknown` | Rewritten | `Для цієї моделі контекстне вікно невідоме — авторотація не спрацює.` | `This model’s context window is unknown — auto-rotation will not trigger.` | See Legatus form in §12 |

---

## 9. Releases (`Релізи` / `Releases`)

| Element / State | Key | Status | Ukrainian (`uk.ts`) | English (`en.ts`) | Placement / Notes |
| --- | --- | --- | --- | --- | --- |
| Root row & sub-page title | `seatTick.release.head` | Kept | `Релізи` | `Releases` | Shown only when `record.release.available` |
| Root value: off | `seatTick.state.off` | **NEW** | `вимкнено` | `off` | |
| Root value: version mismatch | `seatTick.release.rootMismatch` | **NEW** | `різні версії` | `version mismatch` | Warning dot; takes precedence on root |
| Root value: in flight | `seatTick.state.running` | **NEW** | `триває` | `running` | |
| Root value: held | `seatTick.state.paused` | **NEW** | `пауза` | `on hold` | |
| Root value: count + ask | `seatTick.release.rootSummaryAsk` | **NEW** | `{count}/{target} · питати` | `{count}/{target} · ask` | e.g. `12/30 · питати` |
| Root value: count + auto | `seatTick.release.rootSummaryAuto` | **NEW** | `{count}/{target} · авто` | `{count}/{target} · auto` | e.g. `12/30 · авто` |
| Root value: ask (no observation) | `seatTick.release.rootAsk` | **NEW** | `питати` | `ask` | Fallback when observation is absent |
| Root value: auto (no observation) | `seatTick.release.rootAuto` | **NEW** | `авто` | `auto` | Fallback when observation is absent |
| Sub-page toggle label | `seatTick.toggle.enable` | **NEW** | `Увімкнути` | `Enable` | |
| Switch aria: enable | `seatTick.release.enableAria` | **NEW** | `Увімкнути релізи` | `Enable releases` | Replaces reusing `release.head` as switch aria |
| Switch aria: disable | `seatTick.release.disableAria` | **NEW** | `Вимкнути релізи` | `Disable releases` | |
| Sub-page hint | `seatTick.release.about` | Rewritten | `Включає зміни після 6 год у роботі та свіжі знімки README.` | `Includes changes running in production for 6 hours and fresh README screenshots.` | Replaces «на проді» |
| Ask checkbox | `seatTick.release.ask` | Kept | `Питати перед публікацією` | `Ask before publishing` | |
| Field: visible changes | `seatTick.release.changesLabel` | Rewritten | `Мінімум змін` | `Minimum changes` | Shorter |
| Field: minimum gap hours | `seatTick.release.hoursLabel` | Rewritten | `Інтервал, год` | `Minimum gap, h` | Shorter |
| Progress counter | `seatTick.release.count` | Kept | `{count} із {target} видимих змін` | `{count} of {target} visible changes` | |
| Last release | `seatTick.release.last` | Rewritten | `Останній: {version}` | `Last: {version}` | |
| Next eligible time | `seatTick.release.next` | Rewritten | `Наступний після {time}` | `Next after {time}` | |
| Clear hold button | `seatTick.release.clear` | Kept | `Зняти паузу` | `Clear hold` | |
| Outcomes | `seatTick.release.outcome.published`, `.failed`, `.declined` | Kept | `опубліковано` / `невдалий` / `відхилено` | `published` / `failed` / `declined` | |
| Wait: off | `seatTick.release.wait.off` | Rewritten | `Авторелізи вимкнено.` | `Automatic releases are off.` | |
| Wait: tick off | `seatTick.release.wait.tick` | Rewritten | `Чекає на ввімкнення пробуджень.` | `Waiting for wakes to be turned on.` | |
| Wait: merge off | `seatTick.release.wait.merge` | Rewritten | `Чекає на ввімкнення автозлиття.` | `Waiting for auto-merge to be turned on.` | |
| Wait: in flight | `seatTick.release.wait.flight` | Kept | `Реліз уже триває.` | `A release is already in progress.` | |
| Wait: version mismatch | `seatTick.release.wait.versionMismatch` | Rewritten | `Версія в main не збігається з останньою міткою. Оркестратор має узгодити реліз.` | `Version on main differs from the latest tag. The orchestrator must reconcile the release.` | Shown on Status sub-page (and Releases sub-page) |
| Wait: checks | `seatTick.release.wait.checks` | Rewritten | `Чекає на обов’язкові перевірки.` | `Waiting for required checks to pass.` | |
| Wait: rollback | `seatTick.release.wait.rollback` | Rewritten | `Після відкату потрібне виправлення.` | `A deployed fix is needed after rollback.` | |
| Wait: hold | `seatTick.release.wait.hold` | Rewritten | `Реліз на паузі.` | `Release is on hold.` | |
| Wait: cut | `seatTick.release.wait.cut` | Rewritten | `Чекає 6 год стабільної роботи.` | `Waiting for 6 hours of production use.` | Replaces «на проді» |
| Wait: deploy | `seatTick.release.wait.deploy` | Rewritten | `Чекає на завершення розгортання.` | `Waiting for deployment to finish.` | Replaces «деплою» |
| Wait: gap | `seatTick.release.wait.gap` | Rewritten | `Чекає на мінімальний інтервал.` | `Waiting for the minimum release gap.` | |
| Wait: changes | `seatTick.release.wait.changes` | Rewritten | `Замало видимих змін.` | `Not enough visible changes yet.` | |
| Wait: declined | `seatTick.release.wait.declined` | Kept | `Цей реліз відхилено.` | `This release was declined.` | |
| Wait: tools | `seatTick.release.wait.tools` | Rewritten | `Потрібні інструменти зйомки.` | `Screenshot tools need to be installed.` | |

---

## 10. Details (`Деталі` / `Details`)

*(The only place in the menu where raw IDs, error paths, journal outcomes, monitor prompts, audit authors, and diagnostics links appear.)*

| Element / State | Key | Status | Ukrainian (`uk.ts`) | English (`en.ts`) | Placement / Notes |
| --- | --- | --- | --- | --- | --- |
| Root row & sub-page title | `seatTick.details` | Kept | `Деталі` | `Details` | Last row on root; opens Details sub-page |
| Root value: store/journal error | `seatTick.details.rootError` | **NEW** | `помилка читання` | `read error` | Shown with warning dot only when `stateError` or `journalError` is present; empty otherwise |
| Last delivery line | `seatTick.lastDeliveryLine` | Kept | `Остання доставка: {value}` | `Last delivery: {value}` | |
| Last delivery: outcome · age | `seatTick.row.delivery` | Kept | `{outcome} · {age}` | `{outcome} · {age}` | |
| Last delivery: empty | `seatTick.row.noDelivery` | Rewritten | `немає серед останніх перевірок` | `none in recent checks` | |
| Board card heading | `seatTick.cardHead` | Rewritten | `Картка на дошці` | `Board card` | |
| Board card empty state | `seatTick.cardNone` | Rewritten | `Типовий розклад — картки на дошці немає.` | `Default schedule — no board card.` | |
| Audit: tick set by | `seatTick.setBy` | Kept | `Змінив(ла) {who} · {at} · {conversation}` | `Set by {who} · {at} · {conversation}` | |
| Audit: tick set by nobody | `seatTick.setByNobody` | Rewritten | `Автор зміни не записаний.` | `Author not recorded.` | |
| Audit: auto-rotate set by | `seatTick.autoRotate.setBy` | Rewritten | `Авторотацію змінив(ла) {who} · {at}{why}` | `Auto-rotation set by {who} · {at}{why}` | |
| Audit: autonomy set by | `seatTick.autonomy.setBy` | Rewritten | `Автономію змінив(ла) {who} · {time}` | `Autonomy set by {who} · {time}` | |
| Actor: gateway | `seatTick.actor.gateway` | Rewritten | `оператор` | `operator` | Shorter than `власна сесія оператора` |
| Actor: legatus | `seatTick.actor.legatus` | Kept | `Легат` | `Legatus` | |
| Actor: manager | `seatTick.actor.manager` | Rewritten | `оркестратор` | `orchestrator` | Shorter than `призначений оркестратор` |
| Actor: agent | `seatTick.actor.agent` | Rewritten | `агент` | `agent` | Shorter than `сесія агента` |
| Actor: unidentified | `seatTick.actor.unidentified` | Rewritten | `невідоме джерело` | `unidentified caller` | |
| Autonomous decisions heading | `seatTick.autonomy.decisions` | Kept | `Автономні рішення` | `Autonomous decisions` | |
| Autonomous decision undo label | `seatTick.autonomy.undo` | Kept | `Як повернути` | `How to undo` | |
| Autonomy review: decided | `seatTick.autonomy.review.decided` | Kept | `Відповідь збережено` | `Form saved` | |
| Autonomy review: pending | `seatTick.autonomy.review.pending` | Rewritten | `Очікує відповіді` | `Form pending` | |
| Autonomy review: refused | `seatTick.autonomy.review.refused` | Rewritten | `Відхилено — перевірте або повторіть` | `Refused — review or retry` | |
| Monitor note heading | `seatTick.promptHead` | Rewritten | `Нотатка монітора ({chars}\u00A0симв., лише читання)` | `Monitor note ({chars}\u00A0chars, read-only)` | See Legatus form in §12 |
| Monitor note empty state | `seatTick.promptNone` | Rewritten | `Нотатки монітора немає.` | `No monitor note.` | |
| Last check summary | `seatTick.lastRun` | Kept | `Остання перевірка: {verdict} · {age} · {detail}` | `Last check: {verdict} · {age} · {detail}` | |
| Raw state error | `seatTick.stateErrorDetail` | Rewritten | `Помилка читання стану: {error}` | `State read error: {error}` | |
| Raw journal error | `seatTick.journalErrorDetail` | Rewritten | `Помилка читання журналу: {error}` | `Journal read error: {error}` | |
| Diagnostics link | `seatTick.diagnostics` | Kept | `Відкрити діагностику` | `Open diagnostics` | |
| Turbo switch details heading | `seatTick.turbo.switchDetails` | Rewritten | `Перемикання турбо` | `Turbo switches` | |
| Turbo unnamed conversation | `seatTick.turbo.unnamedConversation` | Kept | `Розмова` | `Conversation` | |
| Turbo tier names | `seatTick.turbo.tier.default`, `.priority`, `.ultrafast`, `.other` | Kept | `типово` / `Fast` / `Ultrafast` / `інша швидкість` | `standard` / `Fast` / `Ultrafast` / `other speed` | |
| Turbo switch reasons | `seatTick.turbo.reason.seat`, `.ended`, `.usage`, `.cut`, `.continuation`, `.revertFailed`, `.changedSince`, `.notLive`, `.reconciled`, `.failed`, `.skipped`, `.other` | Kept (tightened `.seat` & `.usage`) | `seat`: `Оркестратор: змінюється лише швидкість, хід не переривається.`<br>`usage`: `Ліміт акаунта вичерпано або не прочитано; не перемкнено.`<br>*(other 10 keys kept as-is)* | `seat`: `Orchestrator: only speed changes, turn is never cut.`<br>`usage`: `Account limit reached or unreadable; not switched.`<br>*(other 10 keys kept as-is)* | Detailed audit lines stay inside Details |

---

## 11. Closed Header Controls & Mobile Entry Row (Unchanged Surface)

These keys belong to the closed `SeatTickSwitch` («Перемикач»), `SeatTickChip`, and `MobileSeatTickRow` outside the Variant 3 popover body. They stay unchanged to preserve settled switch behaviour (`docs/design/seat-tick-slider.md`) and browser tests, with one optional anglicism cleanup noted below:

- **Kept unchanged:**
  - `seatTick.rowLabel`, `seatTick.chipAria`, `seatTick.line`, `seatTick.summary`
  - `seatTick.chip.loading`, `seatTick.chip.unreadable`, `seatTick.chip.off`, `seatTick.chip.hourly`
  - `seatTick.offSince`, `seatTick.line.lastCheck`, `seatTick.line.confirming`, `seatTick.line.stale`, `seatTick.line.staleNoCheck`, `seatTick.line.blocked`, `seatTick.line.unknown`
  - `seatTick.switch.aria`, `seatTick.switch.hint`, `seatTick.switch.min`, `seatTick.switch.hour`, `seatTick.switch.day`
  - `seatTick.switch.value.off`, `.fourHours`, `.hour`, `.tenMinutes`, `.default`, `.until`, `seatTick.switch.valueText`
  - `seatTick.switch.reason.off`, `seatTick.switch.reason.set`
  - `seatTick.autonomy.chip`, `seatTick.autonomy.chipUnlimited`
  - `seatTick.turbo.chipFree`, `seatTick.turbo.chipPaid`, `seatTick.turbo.chipUnlimited`
- **Optional anglicism cleanup (non-breaking):**
  - `seatTick.switch.value.custom`: UK `"{interval}, власний інтервал"` (replaces `"{interval}, не пресет"`), EN `"{interval}, custom"` (replaces `"{interval}, not a preset"`).

---

## 12. Legatus Seat Word Overrides (`src/lib/seatWords.ts`)

Every `seatTick.*` key in `SEAT_WORDS_WITH_FORMS` must stay in sync with its `legatus.form.<key>` counterpart in `uk.ts` and `en.ts`. Update these entries alongside the rewrites above:

| Key (`legatus.form.*`) | Ukrainian (`uk.ts`) | English (`en.ts`) |
| --- | --- | --- |
| `legatus.form.seatTick.head` | `Тікер · {project}` | `Seat tick · {project}` |
| `legatus.form.seatTick.sheetTitle` | `Тікер · {project}` | `Seat tick · {project}` |
| `legatus.form.seatTick.rowLabel` | `Тікер Легата` | `Seat tick` |
| `legatus.form.seatTick.wakesHead` | `Пробудження Легата` | `Legatus wakes` |
| `legatus.form.seatTick.status.checksOff` | `У цьому Delegatus перевірки вимкнено — Легат не прокидатиметься.` | `Checks are off in this Delegatus — Legatus will not wake.` |
| `legatus.form.seatTick.sentence.staleChecksOff` | `У цьому Delegatus перевірки вимкнено — Легат не прокидатиметься.` | `Checks are off in this Delegatus — Legatus will not wake.` |
| `legatus.form.seatTick.autonomy.about` | `Легат сам веде й шукає роботу; заборони діють як раніше.` | `Legatus leads and finds work on its own; forbidden rules still apply.` |
| `legatus.form.seatTick.autonomy.wakesToo` | `Увімкне також пробудження Легата.` | `Also turns Legatus wakes on.` |
| `legatus.form.seatTick.autoRotate.about` | `Замінює Легата з передачею справ у першу паузу за порогом контексту або часом.` | `Replaces Legatus with a handoff when idle, at the context or time limit.` |
| `legatus.form.seatTick.autoRotate.lastFailed` | `Спроба о {time} не вдалася — Легат працює далі. Наступна після {next}.` | `Attempt at {time} failed — current Legatus continues. Next try after {next}.` |
| `legatus.form.seatTick.autoRotate.windowUnknown` | `Для моделі Легата контекстне вікно невідоме — авторотація не спрацює.` | `Legatus’s model context window is unknown — auto-rotation will not trigger.` |
| `legatus.form.seatTick.instruction.notesHead` | `Нотатки` | `Notes` |
| `legatus.form.seatTick.instruction.notesChangedError` | `Нотатки змінилися, поки меню було відкрите. Перегляньте їх і збережіть ще раз.` | `Notes changed while the menu was open. Check them and save again.` |
| `legatus.form.seatTick.promptHead` | `Нотатка монітора ({chars}\u00A0симв., лише читання)` | `Monitor note ({chars}\u00A0chars, read-only)` |
| `legatus.form.seatTick.switch.aria` | `Активність тікера Легата` | `Seat tick activity` |
| `legatus.form.seatTick.switch.reason.off` | `Вимкнено повзунком активності в шапці Легата. Лишається вимкненим, доки оператор не пересуне повзунок.` | `Turned off with the activity slider in the Legatus header. Stays off until the operator moves the slider back.` |
| `legatus.form.seatTick.turbo.dialog.next` | `Які наступні етапи ліній пришвидшити, вирішить Легат.` | `Legatus decides which upcoming pipeline stages to speed up.` |

*(Note: `seatTick.instruction.notesHead`, `seatTick.instruction.notesChangedError`, and `seatTick.promptHead` no longer mention the orchestrator/Legatus noun explicitly, so their Legatus forms match the base strings cleanly while preserving `SEAT_WORDS_WITH_FORMS` parity tests.)*

---

## Dropped, Merged & Relocated Strings

Every current string that is removed or moved off the root screen is accounted for here so zero facts are lost:

| Existing Key | Action | Where Its Information Now Lives |
| --- | --- | --- |
| `seatTick.maintenance.about` | **Dropped** | Its agent identity (`{engine} ({runtime})`) was duplicating `AgentPicker` directly beneath it; its task/lane cleanup description is now in the single concise hint `seatTick.maintenance.aboutNoAgent` on the Board Maintenance sub-page. |
| `seatTick.maintenance.clause` | **Dropped** | «At most once per interval» is already conveyed by the `Кожні, год` / `Every, hours` field; «pauses while wakes are off» is stated once in `seatTick.maintenance.aboutNoAgent` and shown dynamically via `seatTick.maintenance.pausedWakesOff` when paused. |
| `seatTick.enabledLabel` | **Dropped (unused legacy)** | Already unreferenced in `src/`; replaced on sub-pages by `seatTick.toggle.enable` (`Увімкнути` / `Enable`) with section-specific `aria-label` (`seatTick.enableAria` / `disableAria`). |
| `seatTick.row.lastWake` | **Dropped (unused legacy)** | Already unreferenced in `src/`; last wake is shown in Status via `seatTick.status.lastWake`. |
| `seatTick.row.nextWake` | **Dropped (unused legacy)** | Already unreferenced in `src/`; next wake is shown on the Status root row (`seatTick.status.rootNext`) and Status sub-page (`seatTick.status.nextWake`). |
| `seatTick.autonomy.about` | **Relocated & shortened** | Moved off the root screen into the Full Autonomy sub-page hint. |
| `seatTick.turbo.aboutHead` / `.about` / `.onFree*` / `.onPaid*` / `.onTail` / `.disabled*` | **Relocated & shortened** | Moved off the root screen into the Turbo sub-page; root shows only a 1-line value (`вимкнено`, `до 15:00`, `до 15:00 · кредити`, `перемикаю 2/5`, `недоступно`). |
| `seatTick.reasonHint*` (4 keys) | **Relocated & shortened** | Moved off the root screen into the Wakes sub-page under the Instructions textarea. |
| `seatTick.autoRotate.about` | **Relocated & shortened** | Moved off the root screen into the Auto-Rotation sub-page; root shows `раз на 24 год` (`rootEveryHours`) + the 1-line threshold/compaction hint (`rootHint` / `rootHintCompaction`). |
| `seatTick.release.about` | **Relocated & shortened** | Moved off the root screen into the Releases sub-page. |
| Duplicate top-level Maintenance status block | **Deduplicated** | Root shows maintenance health dot + concise summary (`2 чекають`, `помилка`, `триває`, `кожні 3 год`, `вимкнено`) on the `Обслуговування` row; full run readout and clickable links live on the Board Maintenance and Status sub-pages. |

---

## Implementation Notes for the Build Stage

1. **Zero hardcoded UI strings:** Every root title, root value, back link, sub-page title, field label, hint, empty state, and error reads from `src/lib/i18n/uk.ts` and `src/lib/i18n/en.ts` using the keys above (through `useSeatLocale(project)` where seat/Legatus wording applies).
2. **Icons in provider/model pickers:** In `AgentPicker` (and any other provider/model picker added to the ticker), pair `EngineMark` (`src/components/EngineMark.tsx`) with every engine/provider option and the model glyph (`src/components/kanban/modelGlyph.ts` / `identityMarks.tsx`) with every model option.
3. **Tests asserting existing `seatTick.*` copy to update alongside the build:**
   - `src/components/orchestrator/SeatTickChip.dom.test.tsx` (asserts `legatus.form.seatTick.wakesHead` and panel structure)
   - `src/components/orchestrator/issue1681Evidence.browser.test.tsx` (asserts `seatTick.autoRotate.about`, `seatTick.autoRotate.thresholdLabel`, `seatTick.release.wait.*`, `seatTick.sheetTitle`, `seatTick.rowLabel`)
   - `src/components/orchestrator/seatTickView.test.ts` (asserts `seatTickReading` and `maintenanceReading` formatted strings)
   - `src/components/mobile/MobileSeatTickSheet.dom.test.tsx` (asserts mobile sheet layout and pinned Save across sub-pages)
   - `src/components/orchestrator/SeatTickTurbo.dom.test.tsx` (asserts Turbo captions and `TurboDialog`)
4. **Open PR check (2026-12-20):** No open PR reshapes `SeatTickBody.tsx`, `SeatTickTurbo.tsx`, `SeatTickChip.tsx`, `SeatTickSwitch.tsx`, `MobileSeatTickSheet.tsx`, or `seatTickView.ts`. Open PRs `#5318`, `#5319`, and `#5321` touch unrelated sections of `src/lib/i18n/{uk,en}.ts`.

---

## Deferred — Not Currently Justified

- **Header slider / snake animation lag:** Tracked in a separate performance lane; not touched here.
- **Backend auto-rotation threshold/time behaviour changes:** Already landed or tracked separately (`#5309`); this specification covers UI labels and copy only.
- **Replacing `SeatTickSwitch` («Перемикач»), `TurboSwitch` («Форсаж»), or `TurboDialog`:** Preserved as settled operator choices.
