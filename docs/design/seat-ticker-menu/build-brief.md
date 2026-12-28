# Seat ticker menu, variant 3 — build brief

## Originating requirement

- **Date:** 2026-12-20. **Source:** operator request in the project orchestrator chat (voice), and the operator's answer to the seat ticker prototype review form at 14:37 UTC the same day (four variants, commit `743f5efb70`, folder `docs/design/seat-ticker-menu/`).
- **Paraphrase:** the seat tick menu is too long, poorly organised and carries text that could be hidden. Its auto-rotation does not reflect the configured context limit. Rework the UI and UX. The operator chose **variant 3, «Список із переходом на підсторінку»**: the shortest root list, no toggles in rows, and every item opens its own sub-page with «← Назад» on desktop and phone. Auto-rotation is **one line in the form «раз на 24 год»** with a hint. The Gemini label writer rewrites every label before the build. Operator comment: wherever a model or provider is chosen, it must show its icon.
- **Pinned acceptance (summary):**
  1. The root is a list of up to nine rows: status, full autonomy, turbo, wakes, board maintenance, role-memory curator, auto-rotation, releases and details. Each row shows its value in one short line and has no inline control. Each row opens a sub-page with «← Назад». Every control and every fact available today stays reachable.
  2. Auto-rotation shows as one line, «раз на N год», using the real value, with a hint about the threshold and compaction. Editing happens on its sub-page.
  3. Every engine or model choice in the ticker shows its icon, drawn from the existing marks.
  4. All labels come from `captions.md`, in Ukrainian and English, through i18n keys.
  5. Unsaved changes and the single Save keep working across sub-pages. On the phone, Save stays pinned.
  6. The project's checks pass.
  7. Rendered evidence comes from the existing drivers only.

  Deferred by the specification: the header snake/slider lag and any change to rotation behaviour.

Inputs this brief rests on, all read on branch `pipeline/3-gemini-1ca81f5f` (head `664d9bdaf8`, based on main `8735ef51`):
- `git show 743f5efb70:docs/design/seat-ticker-menu/{README.md,ideas.md,menu.js,menu.css,menu.test.js}`
- `docs/design/seat-ticker-menu/captions.md` (the label specification, called *captions* below)
- `src/components/orchestrator/{SeatTickBody,SeatTickChip,SeatTickTurbo,SeatTickSwitch}.tsx`
- `src/components/orchestrator/{seatTickView,useMaintainerRole}.ts`
- `src/components/mobile/{MobileSeatTickSheet,MobileSheet}.tsx`
- `src/components/{EngineMark.tsx,kanban/modelGlyph.ts,kanban/StageGlyph.tsx,kanban/identityMarks.tsx}`
- `src/lib/i18n/{uk,en}.ts` and `src/lib/seatWords.ts`

### Where this brief departs from the prototype, and why

The prototype's variant 3 (`menu.js`, `variant === 3`) kept three things that the pinned specification overrides:
- Autonomy, Turbo and the wake switch stayed on the root with inline toggles.
- The status lived in a popover button above the list.
- A separate «Вказівки та нотатки» row existed.

The pinned specification (operator decision) wants nine rows with no inline toggles. So in this build:
- Status, Full autonomy, Turbo and Wakes are rows like the others.
- Instructions and notes live on the Wakes sub-page.
- `seatTick.nav.instructions` stays unused. Captions mark it optional, so the builder adds no key for it.

The prototype also gathered all `*.about` hints into a «guide» inside Details. Captions place each hint on its own sub-page instead, and captions govern the labels.

## 1. Structure

`SeatTickBody` gets a **page**: `"root" | SeatTickPageKey`, where `SeatTickPageKey = "status" | "autonomy" | "turbo" | "wakes" | "maintenance" | "curation" | "autoRotate" | "release" | "details"`.

- The page state lives in each **host**, beside `useSeatTickDraft`, and is passed down as `page` / `onPage` props:
  - `SeatTickPopover` in `SeatTickChip.tsx`.
  - `MobileSeatTickSheet`, because its back control sits in the sheet's own pinned slot, outside the body.
- Every host opens on `"root"`. Each opening of the popover or sheet starts at root, including an opening from a refused switch move or from a board notice card.
- The draft stays in `useSeatTickDraft`, unchanged. Navigation therefore never loses an edit, because sub-page fields unmount but the draft lives above them.
- The body renders exactly one page. Keep `data-seat-tick-body`, and add `data-seat-tick-page="<key|root>"`.
- The summary-only branch (`!record || record.view === "summary"`) is unchanged and shows no list.

### 1.1 Root list (both surfaces)

The root is a `<nav data-seat-tick-list aria-label={t("seatTick.nav.listAria")}>` containing one `<button type="button" data-seat-tick-open="<key>">` per row.

Each row contains, in order:
- a tone dot (`SeatTickDot`, or the autonomy violet dot);
- the title (`data-seat-tick-row-title`);
- the value, right-aligned, `white-space: nowrap`, `data-seat-tick-row-value`;
- a `ChevronRight` icon (`aria-hidden`);
- an optional second line, the hint (`data-seat-tick-row-hint`), on the auto-rotation row only;
- when the section has unsaved edits, an accent dot plus an sr-only `t("seatTick.nav.unsaved")` (`data-seat-tick-row-unsaved`).

Rows hold **no interactive children**: no links and no switches inside the button.

Sizing:
- Desktop: rows are at least 30 px tall with a 1 px top border (`--rule` in the prototype CSS), text in `text-ui`.
- Phone: rows are at least 44 px tall (`min-h-11`), text in `text-body`.

Above the list:
- Desktop keeps the existing head line `seatTick.head` («Тікер · {project}»).
- The phone keeps the sheet title `seatTick.sheetTitle` and renders no head line in the body (as today).

Rows, values and tones. All strings use the captions keys. "Draft" means the value Save would store; "record" means the observed state.

| # | Row (`data-seat-tick-open`) | Title key | Value (first match wins) | Tone dot | Shown when |
|---|---|---|---|---|---|
| 1 | `status` | `seatTick.nav.status` | `unknown` → `seatTick.unknown`; `paused` → `seatTick.state.off`; `blocked` → `seatTick.status.rootBlocked`; `stale` → `seatTick.status.rootStale`; `confirming` → `seatTick.status.rootConfirming`; healthy with due next wake → bare `seatTick.nextWake.due`; healthy otherwise → `seatTick.status.rootNext {value: nextWakeValue}` | `reading.tone` | always |
| 2 | `autonomy` | `seatTick.autonomy.head` | draft off → `state.off`; draft on with a stored timed end → `autonomy.rootUntil {time}`; stored unlimited → `autonomy.rootUnlimited`; draft newly on → `autonomy.rootUntil` with the draft's end time, or `rootUnlimited` | violet `--tick-3` when on, muted when off | always |
| 3 | `turbo` | `seatTick.turbo.head` | `disabled` → `state.unavailable`; `switching` → `turbo.rootSwitching {done,total}`; on and paid with an end → `turbo.rootUntilPaid {time}`; on with an end → `turbo.rootUntil {time}`; on without an end → `turbo.rootUnlimited`; else → `state.off` | `TurboMark` tint when on, muted otherwise | always |
| 4 | `wakes` | `seatTick.wakesHead` | draft off → `state.off`; else `seatTickIntervalWord(draft interval or default)`, wrapped in `wakes.rootWithNotes {interval,count}` when kept seat notes > 0 | ok / muted | always |
| 5 | `maintenance` | `seatTick.nav.maintenance` | draft off → `state.off`; live run → `state.running`; last run failed → `state.failed`; `attentionCount > 0` → `maintenance.rootNeedYou {count}`; `waitingOn === "wakes-off"` → `state.paused`; else `everyHour {n: draft hours}` | `maintenanceView.tone`, or warn on needYou | `record.maintenance` |
| 6 | `curation` | `seatTick.nav.curation` | draft off → `state.off`; `live` → `state.running`; `lastRun.state === "failed"` or `runsError` → `state.failed`; `waitingOn` `wakes-off` / `memory-off` → `state.paused`; `no-rules` → `curation.rootNoRules`; else `everyHour {n: draft hours}` | warn / muted / ok | `record.curation` |
| 7 | `autoRotate` | `seatTick.nav.autoRotate` | draft off → `state.off`; draft hours > 0 → **`autoRotate.rootEveryHours {n: draft hours}`** («раз на 24 год»); hours 0 → `autoRotate.rootAtPercent {percent}` | warn when `lastAttempt` or `windowKnown === false`, else ok / muted | `record.autoRotate` |
| 8 | `release` | `seatTick.release.head` | draft off → `state.off`; mismatch → `release.rootMismatch`; `status.live` → `state.running`; `status.hold` and not cleared → `state.paused`; observation present → `release.rootSummaryAsk` or `rootSummaryAuto {count,target}`; else `release.rootAsk` or `rootAuto` | warn on mismatch, muted off, ok otherwise | `record.release?.available` |
| 9 | `details` | `seatTick.details` | `stateError` or `journalError` → `details.rootError`; else empty | warn on error, else no dot (keep the dot slot for alignment) | always |

Auto-rotation hint, the second line of row 7, shown only while the draft is on. First match wins:
1. `lastAttempt` → `autoRotate.rootHintFailed {time,next}`
2. `windowKnown === false` → `rootHintWindowUnknown`
3. `compaction` present → `rootHintCompaction {percent, compact, rotate}`
4. hours 0 → `rootHintPercentOnly`
5. otherwise → `rootHint {percent}`

`percent` is the draft threshold. `compact` and `rotate` are `Math.round(tokens / 1000)`, as in the current sub-panel.

**Pure function.** Put the row derivation in `seatTickView.ts` as `seatTickRootRows(input, now, locale, t): SeatTickRootRow[]`, where `SeatTickRootRow = { key, title, value, tone, hint?: { text, warn }, dot?: "autonomy" | "turbo" }`.
- Its input: the answer record, the drafts (`draft`, `autonomy`, `maintenance`, `curation`, `autoRotate`, `release`), the `TurboControl` subset (`state`, `on`, `answer`), the `MaintenanceReading`, and the count of kept seat notes.
- Expose the next-wake value it needs by adding `next: string | null` to `SeatTickReading`: `nextWakeValue(...)` when the state is healthy, else null. Add an `isDue` flag (or return the due key) so row 1 can choose between the bare `seatTick.nextWake.due` and `status.rootNext`.
- The component maps rows to buttons and holds no wording rules of its own.

**Unsaved markers.** Add `dirtySections: ReadonlySet<SeatTickPageKey>` to `SeatTickDraftState`, computed inside `useSeatTickDraft` from what already exists:
- `wakes` ← any of `enabled`, `wakeIntervalMinutes`, `reason`, `clearUnknownInstructions`, `removeSeatNotes` or `untilMinutes` in `tickChange`
- `autonomy` ← `autonomyDirty`
- `maintenance` ← `maintenanceDirty || roleDirty`
- `curation` ← keys in `curationChange`
- `autoRotate` ← keys in `autoChange`
- `release` ← keys in `releaseChange`

Turbo saves at once and has no draft, so it never shows the marker. `dirty` stays as it is.

### 1.2 Sub-page frame

- **Desktop.** The popover's head line is replaced by a sticky top row (`sticky top-0 z-10 bg-card`, the same band treatment as the sticky Save). It holds:
  - `<button data-seat-tick-back aria-label={t("seatTick.nav.backAria")}>{t("seatTick.nav.back")}</button>` in accent text, `min-h-7`;
  - the sub-page title `<h3 data-seat-tick-page-title>`.

  The string already contains the arrow («← Назад»), so add no icon beside it.
- **Phone.** Use the precedent in `SettingsWindow.tsx` (`PhoneWindow`, its `pinned` back row and `onEscape`). `MobileSeatTickSheet` passes `pinned` = a full-width `min-h-11` row with the same back button and the sub-page title, and `onEscape = page !== "root" ? () => setPage("root") : undefined`. The sheet title stays `seatTick.sheetTitle`, and × still closes the whole sheet.
- **Sub-page titles:**
  - `status` → `nav.status`
  - `autonomy` → `autonomy.head`
  - `turbo` → `turbo.head`
  - `wakes` → `wakesHead`
  - `maintenance` → `maintenance.head` («Обслуговування дошки»)
  - `curation` → `curation.head`
  - `autoRotate` → `autoRotate.head`
  - `release` → `release.head`
  - `details` → `details`
- **Escape.** In `SeatTickPopover`, pass `useModalLayer({ onClose: page === "root" ? onClose : () => setPage("root") })`. The hook re-reads `onClose` (SettingsWindow does the same). Escape on a sub-page returns to root; Escape on root closes. An outside pointer and the link-opening paths still close the popover outright.
- **Focus.** Opening a sub-page focuses the back button. Going back focuses the row button that was opened (`[data-seat-tick-open=<key>]`). Reset the scroll position to the top on every page change: the popover's own scroller on desktop, `[data-mobile2-sheet-body]` on the phone.
- **Long text.** The instructions textarea autosize (`useLayoutEffect` keyed on `draft.reason`) must also run when the Wakes page mounts. Add `page` to the effect's dependencies, or use a callback ref. Otherwise a long stored instruction opens collapsed.
- **Self-navigation.** When `state.antigravityPending` or `state.runtimeError` becomes truthy after a Save, the host switches to `"maintenance"`. Those prompts render beside the picker, and Save is reachable from every page. This is one `useEffect` in the body that calls `onPage("maintenance")`.

### 1.3 Save and unsaved state

- **Desktop.** `actions` renders on **every** page (root included) as the sticky bottom band that exists today (`sticky bottom-0 … border-t`). It is placed after the page content, never inside a sub-page component. Remove the current placement before Details.
- **Phone.** No change: `footer={state.dirty || error ? <SeatTickActions …/> : null}` stays in `MobileSheet`'s footer on every page.
- **Errors.** A Save refusal shows next to Save, which is visible on every page. Turbo's own refusal stays under its switch on the Turbo page. Restore default (`seatTick.restore`) still saves at once from the Wakes page.
- **Cross-section side effects stay as today.** Turning wakes off turns the autonomy draft off; turning autonomy on turns the wakes draft on. Both rows then show the unsaved marker.

## 2. Sub-pages: what each holds

Every toggleable sub-page opens with one row: `t("seatTick.toggle.enable")` («Увімкнути») with the existing `Toggle`, which keeps its section-specific `aria-label` and its `data-seat-tick-*-enabled` attribute. All existing data attributes stay on the elements they mark today.

| Page | Contents, in order (existing pieces moved, not rewritten) |
|---|---|
| `status` | The current status block (`data-seat-tick-status`): the wake `StatusLine` (`status.wakes` headline + detail); `stateUnreadable` and `journalUnreadable` warnings; the release mismatch line (`data-seat-tick-release-reason-top`); `AutonomyStatus` when on; `TurboStatus` when on; the maintenance `StatusLine` with `Segments` (the «N чекають на вас ↗» and «Акаунти ↗» links). |
| `autonomy` | `AutonomyStatus` when active; the enable row + autonomy switch; hint `autonomy.about` (`data-seat-tick-autonomy-about`); duration `Select` (`data-seat-tick-autonomy-duration`) when the draft is on; `autonomy.wakesToo` under the same condition as today. Wrapper keeps `data-seat-tick-autonomy-section`. |
| `turbo` | `TurboStatus` when on; the enable row with `TurboSwitch` (wrapper keeps `data-turbo-row`); `TurboCaption` (keeps `data-turbo-about`). `TurboDialog` stays mounted by the body on every page, as now. |
| `wakes` | Enable row + wake switch; interval field + hint; Until select when off the defaults; instructions label, counter, textarea, over-limit split, hint (`reasonHint*` joined as today); seat notes list with remove/undo; Restore default. This is today's wake block, unchanged in logic. |
| `maintenance` | Enable row; hint `maintenance.aboutNoAgent` (keeps `data-seat-tick-maintenance-about`; `maintenance.about` and `.clause` are gone); interval field when on; **agent picker with icons (§3)**; `AntigravityConfirm`; runtime error; Last/Next rows with links; runs-unreadable warning; «Картка запуску ↗». |
| `curation` | Enable row; interval when on; running/last/next rows, counts, conversation links; read-timeout warning. Unchanged apart from removing the old section head. |
| `autoRotate` | Enable row; hint `autoRotate.about`; threshold field (`autoRotate.thresholdLabel`) and age field (`autoRotate.ageLabel` «Раз на, год») when on, with the new hint `autoRotate.ageHint` under the age field; the compaction line (`autoRotate.compaction`); the `compactionWarning` (below); last-failed and window-unknown warnings. |
| `release` | The wait-reason line (non-mismatch); enable row with `release.enableAria` / `disableAria`; hint `release.about`; ask checkbox; the two number fields; count / last / next; hold + Clear hold. |
| `details` | Today's Details content, rendered directly (no `<summary>`; the container keeps `data-seat-tick-details`). Order unchanged: Turbo switches, last delivery, board card, set-by lines, autonomy decisions, monitor note, last check, raw state and journal errors, the diagnostics link. |

**`autoRotate.compactionWarning`.** Show it only when the draft threshold is at or above the compaction point. Compute that as `percent >= Math.round(compactAtTokens / windowTokens * 100)` *only if* the answer carries the window. Today's answer carries `compactAtTokens` and `rotateAtTokens`, but no window and no ceiling percent. **Decision: do not render `compactionWarning` in this lane.** Leave the key out of `uk.ts` and `en.ts`, and list it under Deferred. The compaction line already states where rotation starts, which covers the operator's «синхронізація» complaint. Adding a field to the server answer is a contract change this lane does not need.

## 3. Model and provider icons

The source marks, no new icon set:
- **Engine (provider):** `EngineMark` (`src/components/EngineMark.tsx`), with `engine ∈ "claude" | "codex" | "antigravity"`. Its name comes from `engineWord(engine)` (`src/components/kanban/identityMarks.tsx`, which reads `engineBadgeFor`). This replaces the hardcoded `ENGINE_NAME` table in `SeatTickBody.tsx`.
- **Model:** the model glyph that `modelGlyphKind(engine, model)` (`src/components/kanban/modelGlyph.ts`) resolves and `StageGlyph.tsx` draws. Its `GlyphDrawing` is private and `StageGlyph` carries stage state (badges, waiting dimming). So add one small stateless export to `src/components/kanban/StageGlyph.tsx`:

  ```tsx
  export function ModelMark({ engine, model, size = 14 }: { engine: string; model: string; size?: 14 | 16 })
  ```

  It renders `<span className="mglyph g-<kind>[ g-cell]" data-glyph={kind} data-glyph-engine={engine} aria-hidden style={{"--glyph-size": size+"px"}}><GlyphDrawing kind={kind}/></span>`, with no state attribute, badge or motion. When `modelGlyphKind` returns null, it falls back to `<EngineMark engine={engine} size={size} />`. Every model option therefore shows an icon. `modelGlyph.css` is already global (`src/app/globals.css`).

**Why the picker changes shape.** The maintainer picker (`AgentPicker` in `SeatTickBody.tsx`) uses the native `Select`. A native `<option>` cannot draw an icon, and a portalled custom menu would trip `SeatTickPopover`'s outside-pointer close and the modal layer's Tab trap. So the picker becomes in-flow controls on the Maintenance sub-page:
- **Рушій** (`seatTick.maintenance.engineAria`, visible label): `<div role="radiogroup" data-seat-tick-agent-engine aria-label=…>` with one `role="radio"` button per `maintainer.choices` entry (`data-seat-tick-agent-engine-option={engine}`). Each button holds `EngineMark` (14 px desktop, 16 px phone) and `engineWord(engine)`. The face is a segmented row: the `EngineRadioGroup` look in `src/components/draft/AgentLaunchControls.tsx`, with the mark added. Heights are `h-7` on desktop and `min-h-11` on the phone. A click calls `state.setRuntime(runtimeForEngine(...))`.
- **Модель** (`seatTick.maintenance.modelAria`, visible label): `<div role="radiogroup" data-seat-tick-agent-model>` with one row per `offeredModels(choices, engine, current)` (`data-seat-tick-agent-model-option={id}`). Each row holds `ModelMark` + `model.label`, with a `CheckGlyph`-style tick or `aria-checked` styling on the current one. Rows are `min-h-7` on desktop and `min-h-11` on the phone. A click calls `runtimeForModel(...)`. Arrow keys move between radios. Plain buttons with `role="radio"` and roving `tabIndex` are enough; no library.
- **Зусилля** (`seatTick.maintenance.effortAria`): stays a native `Select` (`data-seat-tick-agent-effort`). Effort is neither a model nor a provider.
- `useMaintainerRole.ts` is unchanged (`offeredModels`, `runtimeForEngine` and `runtimeForModel` stay the logic).

**Other engine or model pickers in the ticker: none.** The Turbo dialog's account rows and the Details «Turbo switches» lines name a Codex model *in text*. They are readouts, not choices, so they stay text (see Deferred).

## 4. Parity table: every control and fact on current main, and where it lands

| Today (current `SeatTickBody` and siblings) | New place |
|---|---|
| Head «Тікер оркестратора · {project}» (desktop) | Root head line (`seatTick.head`, rewritten); on sub-pages replaced by «← Назад» + title |
| Sheet title (phone) | Unchanged slot, `seatTick.sheetTitle` rewritten |
| Wake status headline + detail (last/next or blocker or stale clause) | Status sub-page; the next wake or the state also on root row 1 |
| State-store / journal unreadable warnings | Status sub-page; root row 9 shows «помилка читання»; raw text in Details |
| Release version-mismatch line (top) | Status sub-page; root row 8 «різні версії» |
| Autonomy status line (until / left / since) | Status sub-page + Autonomy sub-page top; root row 2 «до 18:00» |
| Turbo status line (until / switching / ending / failed count) | Status sub-page + Turbo sub-page top; root row 3 |
| Maintenance status line + «N чекають на вас ↗» + «Акаунти ↗» + next | Status sub-page; Last-row links on the Maintenance sub-page; root row 5 «2 чекають» |
| Full autonomy switch, about, duration select, wakes-too hint | Autonomy sub-page |
| Turbo switch («Форсаж»), caption (off/free/paid/disabled), error | Turbo sub-page |
| Turbo confirmation dialog (credits, accounts, duration) | Unchanged, opened from the Turbo sub-page |
| Wakes switch | Wakes sub-page |
| Interval field + hint (below check cadence / checks off) | Wakes sub-page |
| Until select (keep / no end / 1 h / 4 h / 24 h / 7 d) | Wakes sub-page |
| Instructions textarea, counter ≥450, over-limit badge and split, hint | Wakes sub-page |
| Seat notes list (author, date, chars, remove / undo, removed tag) | Wakes sub-page; the count also in root row 4 «· 2 нот.» |
| Restore default (instant save) | Wakes sub-page («Скинути розклад») |
| Maintenance switch, interval | Maintenance sub-page |
| Maintenance about («{engine} ({runtime})…») and clause | Dropped as duplicates; the agent is visible in the picker, the rest in `aboutNoAgent` |
| Maintainer engine / model / effort selects | Maintenance sub-page, engine and model with icons (§3) |
| Antigravity confirmation, runtime refusal | Maintenance sub-page (auto-navigated after Save, §1.2) |
| Agent catalogue unreadable warning | Maintenance sub-page |
| Maintenance Last row (+ links), Next row, runs-unreadable, «Картка запуску ↗» | Maintenance sub-page |
| Curator switch, interval, running/starting row, last + counts + failure, conversation links, next, read timeout | Curation sub-page; root row 6 |
| Auto-rotation switch, about, threshold %, age hours, compaction line, last-failed, window-unknown | Auto-rotation sub-page; root row 7 value «раз на N год» + one hint line |
| Releases wait reason, switch, about, ask, min changes, min gap, count, last, next, hold + Clear hold | Releases sub-page; root row 8 |
| One Save + refusal | Every page (sticky on desktop, footer on phone) |
| Details `<details>`: turbo switches, last delivery, board card, set-by ×3, autonomy decisions, monitor note, last check, raw errors, diagnostics link | Details sub-page (always open there) |
| Escape / outside pointer close; focus returns to the chip | Escape steps back on a sub-page, closes on root; the rest unchanged |
| Closed switch, chip, phone row (`SeatTickSwitch`, `SeatTickChip` face, `MobileSeatTickRow`) | Unchanged (captions §11) |

**Entry points**, all of which land on root; closing returns where each does today:
- the seat header switch (`IncumbentHeader`), in the dock and in the kanban seat header;
- the Legatus grid chip (`OrchestratorGrid`);
- the Legatus settings row (`SeatSettings`, `face="button"`);
- the board tick notice card (`KanbanCard` → `requestSeatTickPanel`);
- a refused switch move (`onRefused`, which lands on root with the refusal beside Save);
- on the phone: the seat sheet's tick row (`MobileOrchestratorSheet`) and the phone task screen's notice path (`MobileTaskScreen` line 1081).

## 5. i18n key plan (`src/lib/i18n/en.ts` and `uk.ts` together; `uk` is typed `Record<keyof typeof en, Message>`)

- **Add (NEW in captions):**
  - `seatTick.nav.{back,backAria,listAria,unsaved,status,maintenance,curation,autoRotate}`
  - `seatTick.toggle.enable`
  - `seatTick.state.{on,off,paused,running,failed,unavailable}`
  - `seatTick.status.{rootNext,rootConfirming,rootBlocked,rootStale}`
  - `seatTick.autonomy.{rootUntil,rootUnlimited}`
  - `seatTick.turbo.{rootSwitching,rootUntil,rootUntilPaid,rootUnlimited}`
  - `seatTick.wakes.rootWithNotes`
  - `seatTick.maintenance.rootNeedYou` (plural: uk one/few/many/other, en one/other)
  - `seatTick.curation.rootNoRules`
  - `seatTick.autoRotate.{rootEveryHours,rootAtPercent,rootHint,rootHintCompaction,rootHintPercentOnly,rootHintWindowUnknown,rootHintFailed,ageHint}`
  - `seatTick.release.{rootMismatch,rootSummaryAsk,rootSummaryAuto,rootAsk,rootAuto,enableAria,disableAria}`
  - `seatTick.details.rootError`

  Not added: `seatTick.nav.instructions` (no split row) and `seatTick.autoRotate.compactionWarning` (deferred, §2). Note that `seatTick.state.on` has no consumer in the rows above. Add it only if a row uses it; otherwise leave it out, so no unused key ships.
- **Rewrite in place:** every key captions mark *Rewritten*, with the exact uk and en strings from captions §1–§10. That includes the optional `seatTick.switch.value.custom` cleanup from §11. Take it: it is one string, and the switch's tests read it through `translate`.
- **Legatus forms:** update the 17 `legatus.form.seatTick.*` entries in captions §12. `SEAT_WORDS_WITH_FORMS` in `src/lib/seatWords.ts` keeps its list. No new key names the orchestrator, so none joins the list. Every component string goes through `useSeatLocale(project)` (the root rows included), so Legatus's seat reads «Легат».
- **Remove:** `seatTick.enabledLabel`, `seatTick.row.lastWake`, `seatTick.row.nextWake`, `seatTick.maintenance.about` and `seatTick.maintenance.clause`. A repository search (`grep -rn` over `src scripts docs`) finds them only in `uk.ts`, `en.ts`, `SeatTickBody.tsx` and `captions.md`.
- **No hardcoded strings.** «← Назад» comes from `nav.back`. Engine names come from `engineWord` and model names from the catalogue `label`. The chevron and the dots are icons.
- **Open pull requests that touch these files:**
  - #5163 adds `seatTick.reason.operatorRequest` and a `REASONS` entry in `seatTickView.ts`.
  - #5106 adds `seatTick.status.sourceGapNote` and `sourceGapHolds` in `seatTickView.ts`.

  Neither reshapes the panel. Whichever lands second takes the other's lines. Their strings sit on the Status sub-page and in Details, unchanged. Many other open pull requests append unrelated keys to `uk.ts` and `en.ts` (for example #5318, #5319 and #5321); those conflicts are textual only.

## 6. Tests

Run each file in its own `bun test <file>` through `scripts/gate-slot.sh`, with `HOME`, `XDG_CONFIG_HOME`, `TMPDIR` and `LLV_STATE_DIR` isolated and `LLV_VIEWER_CONTROL_URL` pointing at a closed port. Never batch a `*.dom.test.tsx` with a non-DOM file.

**Existing files that must change** (they assert today's layout, copy or select controls):
- `src/components/orchestrator/SeatTickChip.dom.test.tsx`
  - Add a helper that clicks `[data-seat-tick-open=<key>]` before reaching section fields.
  - Tests that read the status block first now open Status.
  - Rewrite «maintenance: turned off… the agent line, the clause» to assert `aboutNoAgent` and no clause.
  - Change the agent-picker tests (lines ~1056–1273) from `<select>` change events to radio clicks.
  - Update the per-locale auto-rotation copy tests (~1402) and the Legatus seat test (~1918) to the new strings.
  - «nothing outside Details carries an id» iterates root plus every non-Details page.
  - «Escape and an outside pointer close» gains a sub-page step.
- `src/components/mobile/MobileSeatTickSheet.dom.test.tsx`: the maintenance and auto-rotation tests navigate first; Save in the footer is asserted on a sub-page.
- `src/components/orchestrator/SeatTickTurbo.dom.test.tsx`: «sits on its own row in the Full autonomy section, above the wakes» becomes «on the Turbo sub-page»; the Ukrainian caption strings change.
- `src/components/orchestrator/seatTickView.test.ts`: formatted strings whose keys were rewritten.
- Gated browser drivers that reach panel internals:
  - `src/components/kanban/kanbanBoard.browser.test.tsx`, these blocks:
    - «seat tick instructions…» (~27688)
    - «standing instructions fit the panel…» (~27982)
    - «the notice card… opens the panel» (~28178)
    - «worktree recovery from the board maintenance panel» (~41099)
    - the Legatus-holder surfaces block (~43053, which waits for `[data-seat-tick-status]`)
    - «full autonomy» (~45438)
    - «turbo mode «Форсаж»» (~45646)
    - «role memory curator in the seat tick panel» (~46624, which asserts «Працює з»; that becomes «з {time}» under the «Триває» label)
    - «seat tick summary arrives before panel details» (~53627)
  - `src/components/orchestrator/issue1681Evidence.browser.test.tsx` and its fixture.
  - `src/components/mobile/issue1671Evidence.browser.test.tsx` (~8580 waits for `[data-mobile2-sheet="tick"] [data-seat-tick-status]`; wait for `[data-seat-tick-list]` instead).

  Each gets a navigation step, and each string assertion is updated.
- `docs/prototypes/turbo-mode/scene.js` mimics old markup. It is a historical prototype: leave it and do not label it current.
- **Dependent, expected unchanged; run them:**
  - `src/components/orchestrator/SeatTickSwitch.dom.test.tsx`
  - `src/components/orchestrator/useMaintainerRole.test.ts`
  - `src/lib/seatWords.test.ts`
  - `src/lib/i18n/i18n.test.ts`
  - `src/components/kanban/StageGlyph.dom.test.tsx`
  - `src/components/EngineMark.dom.test.tsx`
  - `src/components/kanban/modelGlyph.test.ts`

**New focused tests** (cases in the files above, no new files except where noted):
- `seatTickView.test.ts`, `seatTickRootRows`:
  - the row count and order against a record with every block, and the count without release, maintenance, curation and auto-rotation;
  - each row's value for every branch in the §1.1 table (uk and en). This includes «раз на 24 год» from `maxAgeHours: 24`, «раз на 168 год», and the hours-0 case `rootAtPercent`;
  - the hint precedence (failed > window unknown > compaction > percent-only > standard);
  - the uk plural of `rootNeedYou` (1, 2, 5, 21);
  - drafts override stored values.
- `SeatTickChip.dom.test.tsx`:
  - root shows N rows with no `role="switch"` or `input` inside `[data-seat-tick-list]`;
  - open → back → open keeps a typed draft, and Save stays rendered on every page;
  - the unsaved marker appears only on edited rows;
  - Escape steps back, then closes; focus moves to Back and returns to the row;
  - a Save that raises `antigravityPending` from root lands on Maintenance with the confirmation;
  - the textarea grows when Wakes opens with a 400-character stored instruction;
  - engine radios equal `launchChoices` engines, each containing `[data-engine-mark=<engine>]`; model radios equal `offeredModels` for the current engine, each containing `[data-glyph]` or `[data-engine-mark]`; clicking a model radio and Save writes the maintainer row once.
- `MobileSeatTickSheet.dom.test.tsx`: the pinned back row exists only on sub-pages and returns to root; × on a sub-page closes the sheet; the footer Save is present on a sub-page after an edit there and on root after an edit elsewhere.
- `StageGlyph.dom.test.tsx`: `ModelMark` draws `data-glyph` for opus, gpt-6.3-astra and gemini-4-neon, carries no state or badge, and falls back to `EngineMark` for an unknown model.

Typecheck: `bun scripts/local-gate.ts check-step types` on the clean committed head (it covers drivers and fixtures outside the import graph). Privacy: `bun scripts/privacy-publication-gate.ts --require-known-values --check-commits --base origin/main`.

## 7. Representative render set for the visual critic

**Driver:** the kanban board driver, `src/components/kanban/kanbanBoard.browser.test.tsx`, with one new `describe("seat ticker menu: list with sub-pages", …)` over `?scenario=seat-head&tick=driver` (the scenario that the prototype case at `743f5efb70:docs/design/seat-ticker-menu/menu.test.js` and the curator block already use). It is gated by `LLV_KANBAN_BROWSER_TEST=1` plus `CHROME_BIN`. Run it in isolated state (private `HOME`, `TMPDIR`, `LLV_STATE_DIR`, closed-port control URL, short Chrome `TMPDIR`) through `scripts/gate-slot.sh`. Do not add a new driver file.

**Fixture:** port the prototype's `responses()`, with these values:
- autonomy on until a time; Turbo on;
- wakes every 10 min with 2 seat notes;
- maintenance on every 3 h, last run succeeded with `attentionCount: 2`;
- curation every 6 h;
- auto-rotation on, threshold 77, **`maxAgeHours: 24`**, with `compaction` present;
- release available with a mismatch and 12/30, ask on;
- `/api/roles` `launchChoices` for claude (`opus`, `claude-sonnet-5-5`, `claude-haiku-5-5`, `claude-fable-5-2`), codex (`gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-luna`) and antigravity (`gemini-4-neon`, `gemini-4-argon`, `gemini-3.8-flash`), with the maintainer on `claude`/`opus`/`high`.

**Frames:** `$LLV_EVIDENCE_DIR/seat-ticker-menu/<surface>-<width>-<lang>-<theme>-<state>.png`, plus `readings.json`, for en and uk × light and dark:

| State | Surface / widths | What it must show |
|---|---|---|
| `root` | desktop 1440×900 and 1000×700 (popover 320 px) | 9 rows, each value on one line, the «раз на 24 год» row with its compaction hint whole, no Save, no vertical scroll in the popover |
| `maintenance` | desktop 1440, 1000 | «← Назад» + «Обслуговування дошки»; engine radios with Claude, Codex and Antigravity marks; the Claude model list with each glyph; effort select; Last/Next with «2 чекають на вас ↗» |
| `auto-rotate` | desktop 1440, 1000 | enable row, hint, threshold 77, «Раз на, год» 24 with its 0-hint, the compaction line |
| `root` | phone 390×844 | the same 9 rows at 44 px, all on the first screen, the sheet title |
| `subpage` | phone 390×844 | the Maintenance sub-page after switching the engine to Codex: the pinned «← Назад» row, Codex model glyphs, the footer Save pinned |
| `unsaved` | desktop 1440 and phone 390 | root after editing the maintenance model and the auto-rotation hours: the unsaved dots on exactly those two rows, one filled Save button (sticky on desktop, footer on phone) |

**Assertions the block makes** (they fail the run):
- the row count equals the expected list;
- `[data-seat-tick-list]` contains no switch or input;
- the back text is exactly «← Назад» / «← Back»;
- the engine and model option counts equal the fixture's offered lists, and each option holds a mark or glyph;
- the root has no vertical scroll at both desktop heights and on the phone's first screen;
- no horizontal overflow on any page;
- measured with text ranges: no row, label or hint intersects the sticky Save band or the sticky or pinned back row, and no value wraps to a second line at 320 px;
- exactly one filled button in the `unsaved` state and none at rest;
- no page errors and no «undefined» in the panel text.

## 8. Docs to touch in the same build

`docs/guide/orchestrator.md` (§«The tick panel» and the Auto-rotation paragraph): say that the panel opens as a list with one row per section, each opening its page, and that auto-rotation reads «every N h». Update the comment block at the top of `SeatTickBody.tsx` to the new structure.

## 9. What main added to the panel after this brief

Main moved on while the first pull request waited. Everything it added keeps
working and has a place in the menu:

| Added on main | New place |
|---|---|
| The operator's orders in force: words, date, reach, term, «Strike out», «Show N more» (`docs/design/operator-decisions-table.md` §3.9) | A tenth row, `orders`, between Wakes and Board maintenance, and its own page. The row's value is how many orders Save would leave; a list that cannot be read says «read error». No row while there are no orders |
| Striking orders out waits for the panel's Save | The same single Save, on every page; the `orders` row carries the unsaved mark. When Save ends the last order, the page returns to the list |
| A sent wake nobody confirmed is named nowhere and promises no next wake | The Status row shows the schedule alone («every 10 min») in that state, and the Status page the last wake. `seatTick.blocker.unconfirmed` is gone |
| The wake reason `seat-wakes` | The Status page, with the other reasons |

The orders page reuses main's strings and adds no key.

## Deferred — not currently justified

- `seatTick.autoRotate.compactionWarning` («compaction will run before rotation»). Its comparison needs a window or ceiling percent that the settings answer does not carry, and adding one is a server contract change. The existing compaction line already states where rotation starts.
- `seatTick.nav.instructions`, a separate «Вказівки й нотатки» row. The pinned nine-row list keeps them on Wakes.
- Icons beside the Codex model names in the Turbo dialog account rows and in Details «Turbo switches». These are readouts, not choices.
- Landing on a specific sub-page from the board notice card, and auto-jumping to the section a tick-change refusal concerns. The refusal stays beside the always-visible Save, and the unsaved dots show where edits are.
- The header snake and slider lag, and rotation behaviour changes. Both are separate tasks under the pinned specification.
