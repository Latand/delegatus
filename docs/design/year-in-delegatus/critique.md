# Year in Delegatus · Build decision

**2026-12-20 · Operator chat, as captured in the pinned Year in Delegatus specification.** Give the operator a playful visual recap of the installation's year inside Delegatus. Gemini supplies the ideas and copy. Astra chooses and builds the story. The operator steps through full-screen facts on desktop or phone and leaves with a shareable card.

**Build direction 1, «Історія року» / Story Deck.** Open from the existing ⋯ menu. Tell the story of a fleet that can fit several agents' hours into a single day. Start with the size of the year, meet the engines, then come back to one extraordinary date and the peak number working together. Ten possible fact cards, one fact per screen, followed by one locally downloadable portrait. Omit unsupported beats and renumber before showing the first one.

## Why this direction

Judgment of the six sketches in [ideas.md](ideas.md#2-presentation-directions-6-distinct-concepts). Cost is relative implementation and verification work.

| Direction | Delight | Clarity | Dark Delegatus fit | Phone fit | Build cost and decision |
|---|---|---|---|---|---|
| 1 · Story Deck | High. The busiest date sets up the parallelism reveal. | High. One number and its visual proof. | High. Board surface, Activity marks and model glyphs. | High. Tap at your pace. Short decks still work. | Low. One frame and a few reusable chart shapes. **Choose.** |
| 2 · Fleet RPG Character Sheet | High. A collectible commander is memorable. | Low. Levels and radar axes need arbitrary scales. | Medium. The glyphs fit, the game statistics need another vocabulary. | Medium. Six axis labels compete with the headline. | High. Scoring, explanations and a second layout lose to direct facts. |
| 3 · Year River | High with a long history, low with a late start. | Medium. Gaps can look like inactivity. | High. Activity's time series fits. | Low. The year axis and annotations fight for width. | High. Alignment across sources and weeks adds work even on a sparse install. |
| 4 · Constellation Atlas | High. Best use of the celestial names. | Medium. Area is hard to compare and positions suggest relationships. | High. Native glyph colours on the board. | Low. Long labels collide around large stars. | High. Collision handling and motion across locales lose to a labelled bar. |
| 5 · Mission Flight Recorder | Medium. Dry humour, little surprise. | Medium. Several instruments ask for attention at once. | High. Mono figures, rules and dots are native. | Medium. A wide manifest wraps in Ukrainian. | Medium. Reconciliation tables need data absent on many attempts. Too dense for one fact per step. |
| 6 · Single Editorial Broadsheet | Medium. Attractive poster, everything revealed at once. | High for comparison on desktop. | High. Familiar card grid. | Low. A long feed replaces the required steps. | Medium. Grid plus separate export layout. Fails the stepped outcome even if polished. |

## Corrections that determine the build

- **WRONG-PREMISE · Counting rows as independent work** (ideas.md:51, 79). Two overlapping turns of one conversation inflate both total and peak. Two conversations that only touch at a boundary never ran together. Apply the conversation union in `src/lib/activity/agentSource.ts:70–101`. Require one active agent for both examples.
- **WRONG-PREMISE · Observing a person's absence** (ideas.md:56–59, 98–101). Run overnight with missing human coverage. Activity calls some of this time unclear (`src/lib/activity/method.ts:1111`). A transcript can say unknown surface while a phone entry was already pruned from the request ledger. Count recorded night time only. Neither sleep nor a phone percentage may appear.
- **WRONG-PREMISE · Double counting tokens** (ideas.md:132, 139). A cache write entirely at the one-hour tier appears in both write columns. Count it once in the total and in the denominator. The test must also leave output unchanged when its reasoning subset changes. See `src/lib/activity/tokenUsage.ts:1–10,80–86,102–106`.
- **OVER-BUILT · Reading every collection on a miss** (ideas.md:525–539, 548). Open a cold report with years of archived lanes. A collection revision identifies a change but cannot seek to the year's merges. Remove the snapshot fan-out and the multi-store cache key. The only history reads below are time-indexed turns and existing daily summaries. A cold read must work with all collection readers disabled.

## Evidence and disposition of every candidate

Checked the writers, readers and indexes on `f7a8e5700e` (product base `f91b29bb`, 2026-12-20 UTC). The ideas file is the only change from that base. Project and global conversation and memory searches for the two titles and “year wrapped”, repository history, design notes and issue search found this brief and the Gemini copy decision, no earlier competing design. This is a source audit. Actual coverage and values are decided at read time. No production query, render or timing claim.

Paths below are relative to `src/lib/`. **Keep** preserves a measurable headline. **Adapt** retains the named part in the deck. **Drop** excludes the fact from this release. The following reader references apply to every row bearing their letter.

| Key | Store and exact route to the evidence |
|---|---|
| T | `activity/records.sqlite`, `activity_turns`. `activity/transcriptExport.ts:272–290` observes work, `activity/ingest.ts:160,194–195,238–274` assigns the conversation and includes open turns, `activity/store.ts:463–478` extends the same start. Use the indexed T query below. |
| I | Same DB, `activity_inputs`. `activity/store.ts:236,536` seeks by host and input time. `activity/hostSources.ts:392–441` also joins separate sources and resolves authors. `activity/method.ts:395,895–932` (`humanEpisodes`, `activityReport`) builds engagement episodes and project supervision. |
| U | Same DB, `usage_summaries` by dimension. `activity/tokenStore.ts:180–195` (`addDay`) fans each increment into separate views. `key` is the group value. Only `price` fills the model, tier and engine columns. `activity/tokenUsage.ts:44–111` reads Claude and Codex. Use the U query below. |
| P | `state.sqlite`, `state_rows` collections `pipelines` and `pipelines_archive`. `pipelines/store.ts:970,1435` (`loadPipelinesForList`, `loadArchivedPipelinesForList`). Each P field below is a selector on decoded lanes from both collections. A = `runs[].attempts[]` in `pipelines/types.ts`. |
| B | `state.sqlite`, `tasks`, `tasks/store.ts:812` (`loadTasksForList`), `tasks/types.ts:195–233`. `state/taskListIndexes.ts:3–16` orders by status and update time. |
| D | `state.sqlite`, `decisions/schema.ts:149–175,241–277`. Range-seek `operator_decision_revisions r` on `r.answered_at` via `operator_decision_revisions_by_time`, join `operator_decisions d ON d.id=r.decision_id`. Question and answer have separate clocks. |

### The story in playback order

| Step · Gemini fact | Decision and calculation | Show when · visual |
|---|---|---|
| 1 · #1 Fleet time | **Adapt** T. Sum elapsed milliseconds after clipping and union per conversation. Parallel conversations add. I gives estimated engagement, so cut the personal multiplier. | At least one agent-hour. Monthly columns from the daily sums, through today. |
| 2 · #7 Streak | **Keep** T, agent variant. Longest consecutive run of local dates with positive union time. Keep the earliest equal run. | At least three days. Calendar strip highlighting the run and its endpoints. |
| 3 · #2 Night shift | **Adapt** T. Intersect the union with local 00:00 inclusive to 07:00 exclusive on each date. | At least one night agent-hour. Shade the night share of total recorded time in a ring. |
| 4 · #6 Marathon | **Adapt** T. Max elapsed span of a single clipped stored turn **before** union. Open turns end at last recorded work. P attempt length and continuous execution are separate concepts. | At least five minutes. Show its start and end on a time ruler, including dates for a midnight crossing. |
| 5 · #10 Engine derby | **Adapt** U `engine`. Compare each engine's `tokenTotal` with the sum for Claude and Codex. | Both positive. Two labelled `EngineMark`s and a proportional split. Omit a one-sided race. |
| 6 · #11 MVP | **Keep** U `model`. Sum requests per exact key. Divide the unique leader by **all** recorded requests including unknowns. | Positive denominator and a unique public catalogue winner. Still model glyph and a bar for its share. Never promote second place if the winner is unknown. |
| 7 · #12 Token ocean | **Adapt** U `all`. Sum `tokenTotal(countsFromRow(row))`. Output includes reasoning. Cut novel equivalents and claims of authorship. | Total positive. Monthly token bars, each split into input including cache and output. |
| 8 · #13 Déjà vu | **Keep** U `all`. Sum cache reads, divide by the sum of input + cache read + cache write. | Positive denominator and at least one cache read. Fill an arc by the fraction. |
| 9 · #4 Wildest day | **Adapt** T. Max daily agent time after splitting at local day boundaries. Earliest tie. | At least three active dates. Daily skyline with the winning date marked. A civil day can last 23 or 25 hours. |
| 10 · #5 All hands | **Keep** T. Max simultaneous distinct active conversations anywhere in the year. Earliest tie. | At least two. Monthly peak columns, highlight the peak and show its own timestamp. It can fall on a different day from step 9. |
| Finale · #36 Archetype | **Adapt** Derived from #2 / #1 using unrounded milliseconds. Award Gemini's Night Admiral only when both cards are present and night share is at least 35% (ideas.md:305–309). | Always finish a nonempty story. Show the measured reason beside the earned title. Otherwise use the year heading alone. No default personality. |

### Remaining candidates

| Fact | Verdict · what the records establish and why it loses |
|---|---|
| #3 Peak clocks | **Drop.** I `at` gives a recorded input mode. T `start` gives starts. Unattended duration by hour requires project episodes, attributable inputs and coverage across the year. A turn start cannot substitute for that partition. |
| #8 Pocket director | **Drop.** `activity/humanInput.ts:265–290` classifies transcript inputs as unknown or terminal. The phone and voice evidence in `activity/requestLedger.ts:38–40,136–166,260` expires after 90 days. I alone cannot supply the claimed denominator or numerator. |
| #9 Power weekday | **Drop.** Grouping T daily sums and I counts by local weekday is possible for observed days. Incomplete weeks and unread days cannot establish a day off. #4 has the stronger date. |
| #14 Deep thinker | **Drop.** U `all.reasoning` is an optional subset of output. Missing detail can read as zero. A recorded count is possible. An overall thinking share is misleading and repeats the token beat. |
| #15 Turbo | **Drop.** U `price` grouped by tier gives recorded fast requests. `activity/tokenStore.ts:226–230` allows tier fallback. P A.`runtimeSwitches` includes armed and cancelled changes (`pipelines/types.ts:395–411`). In-place does not prove a mid-turn cut. |
| #16 Published equivalent | **Drop.** U `price` feeds `activity/tokenPrices.ts:75–105` (`tokenCost`, `estimateCost`, including unpriced counts). A partial estimate is possible. It would need a price basis and exclusions beside an already full card. |
| #17 Plan workhorse | **Drop.** U `account` uses `activity/tokenUsage.ts:35` account keys. `state.sqlite` accounts via `accounts/claude.ts:listClaudeAccounts`, `accounts/codex.ts:listCodexAccounts` and `accounts/contracts.ts:5–16` describe current auth. A changed or removed plan cannot identify the tier at request time. |
| #18 Roles | **Drop.** T `role` allows recorded-role duration with a policy for changing roles. U `role` counts usage and requires the Legatus adjustment in `activity/tokenReport.ts:75` (`roleSummary`). Role attribution and a second leaderboard add little after #11. |
| #19 Landings | **Drop.** P `merge.state/by/method/mergedAt` includes outside merges and observation-time fallbacks (`forge/autoMerge.ts:1818,2050`). `forge/landedPullRequests.ts:19–42` handles duplicates and batches over `forge/cache.ts:readForgeCache`, traversing the whole cache. Neither provides an indexed annual auto-merge count. |
| #20 Done | **Drop.** B `doneAt` is current task state. P `taskFinishes[].at` plus `outcome=moved` proves a move (`pipelines/types.ts:1453`). An agent actor alone cannot prove it. Neither event clock has an annual seek here. |
| #21 Review fight | **Drop.** P A.`activatedBy.edge` needs source role and attempt resolution. Even a budget-spent handoff can carry fail (`pipelines/types.ts:196–205`). Full attempt traversal and false rounds. |
| #22 Never give up | **Drop.** P `state` and count of A measure attempts including ordinary steps. `history_started` can count starts in the year but misses earlier attempts on lanes completed this year. Completion alone cannot prove shipping. |
| #23 First try | **Drop.** P `runs[].attempts[].state/n/activatedBy` would require inspecting completed lanes, repeats and skipped stages. Zero fail edges alone allows retries. |
| #24 Red main | **Drop.** P `merge.recovery`, `forge/postMerge.ts:44–72,186–196`. Resolution can follow revert reconciliation. The elapsed time measures detection through bookkeeping. No resolution-time index. |
| #25 Findings | **Drop.** P A.`verdict.rankedFindings[].severity` (`pipelines/types.ts:172`) can tally reports after traversal. Repeated findings and post-merge audits cannot be counted as distinct prevented bugs. |
| #26 Repairs | **Drop.** P A.`commitRepair/publicationRepair` and lane-level `publicationProducerRepairs` (`pipelines/types.ts:741–800,1346`) are different evidence. Counting flags conflates requests, abandonments and successful repairs. No indexed event series. |
| #27 Scars | **Drop.** P A.`outOfMemory.at` and `providerRecoveries[].at/action/condition` (`pipelines/types.ts:539–544,630`) require traversal. A park or relaunch gives no evidence that a quota wait ended successfully. |
| #28 Cloud | **Drop.** P A.`executionRuntime` (`pipelines/types.ts:448`) distinguishes local, cloud and cloud-then-local when recorded. Provider names are separate. The indexed start projection omits runtime. |
| #29 Clock | **Drop.** P A.`accounting.time`, `pipelines/accounting.ts:22–65` (`splitAttemptTime`). Nullable components and unknown time need their own denominator. No indexed time breakdown. |
| #30 Agreement | **Drop.** D `revisionRowsSql` can count comparable manual revisions with known channel and non-null `chose_recommended`. Skips, rejections, automation and revised answers break the proposed interpretation as personal trust. |
| #31 Reflexes | **Drop.** D `decisionRowsSql` can fall back to answer time for missing creation time. A revision's time since the original question can include earlier answers. Channel counts work. Reliable first-response latency needs stronger evidence. |
| #32 Jury | **Drop.** B `prototypeReviews[].decision.chosen` requires task traversal. D `decisionItems` (`decisions/schema.ts:94–110`) allows an ordinary question named variants. Answers can select multiple names. No guaranteed single winning number. |
| #33 Lessons | **Drop.** `state.sqlite` `role_memory`, `memory/roleStore.ts:85–118,208–209` (`roleMemoryCollection`). Filter rule rows, exclude version snapshots, read `createdAt`. `memory/rolePanelSchema.ts:62–64` indexes changes by scope. Creation requires traversal and correction flags can propagate on merge. |
| #34 Updates | **Drop.** `self-update/history.jsonl`, `selfUpdate/history.ts:35,80–89` (`readHistory`, `appendHistory`) trims to 500 after 1,000. `deployments.json`, `selfUpdate/deployments.ts:9–14,51–68` reads the whole ledger. A build, apply and settlement can describe the same change. |
| #35 Home turf | **Drop.** T `project` needs alias folding. `state.sqlite` `project_catalog`, `scanner/projectCatalogStore.ts:116–178,498` (`decodeCatalogFile`, `readProjectCatalog`) gives current file size and optional parent thread. A whole catalogue cannot recover year-end sizes of deleted files. Exclude project names from export unconditionally. |

For P, see `state/sqliteStateStore.ts:671–684,779–833`, `state/historyProjection.ts:28–34,76–81,196–204` and `state/pipelineEvidenceIndex.ts:54`. The available lookups cover identity, start time and revision. Extracting other dates from every JSON payload would still scale with history.

Both unnumbered suggestions (ideas.md:312) also **drop**. `orchestrator/seatStore.ts:673` reads `orchestrator_seats` in `state.sqlite`. A lifetime epoch lacks a January baseline and `orchestrator/seatRecords.ts:17` caps history at 50. B `proactive` plus `doneAt` inherits #20's missing event index.

## Copy lock

Use `src/lib/i18n/uk.ts` and `src/lib/i18n/en.ts`, with the existing `useLocale` and plural objects. These are Gemini's headings and clauses from ideas.md:48–141, 305–309 and the direction 1 frames at 329–344. A line break separates display fields. Style the value inside the line as the hero. Never repeat it in a second headline. The right column records every substantive change.

| Screen | Українська | English | Truth edits |
|---|---|---|---|
| Menu and title | Рік із Delegatus | Year in Delegatus | Unchanged. Show the computed year alongside. |
| 1 · #1 | Флот<br>{hours} год роботи агентів | Fleet<br>{hours} agent-hours | Use the wireframe's fleet label and #4's unit. Remove the unsupported personal comparison. |
| 2 · #7 | Безперервна серія<br>{days} поспіль у роботі | Unstoppable streak<br>{days} in a row with Delegatus | Agent variant. The chart label is Агенти / Agents. `{days}` includes the inflected unit. |
| 3 · #2 | Нічна зміна<br>З 00:00 до 07:00 агенти відпрацювали {hours} год | The night shift<br>From 00:00 to 07:00, your agents logged {hours} agent-hours | Replace sleep and supervision with the measured window. |
| 4 · #6 | Марафонець року<br>Один хід агента · {duration} за записами | The marathon runner<br>One recorded agent turn spanned {duration} | Name the recorded span. Idle gaps within it are possible. |
| 5 · #10 | Дербі двигунів<br>Claude {claudePct}% проти Codex {codexPct}% | Engine derby<br>Claude {claudePct}% vs. Codex {codexPct}% | Unchanged. Label the measure Токени / Tokens. |
| 6 · #11 | Твоя головна модель року<br>{model} · {sharePct}% усіх запитів | Your ride-or-die model<br>{model} · {sharePct}% of all requests | English plural fixes the implied fraction of each request. The scope line below qualifies both. |
| 7 · #12 | Океан токенів<br>{totalCompact} оброблено | A token ocean<br>{totalCompact} processed | Keep the first clause. Cut “from scratch” and the conversion to books. |
| 8 · #13 | Чемпіон дежавю<br>{cachePct}% контексту агенти згадали з кешу | Déjà vu champion<br>{cachePct}% of input came straight from cache | Unchanged. The denominator is all recorded input tokens. |
| 9 · #4 | Найгарячіший день року<br>{date} · {agentHours} год роботи агентів за одну добу | Your wildest day<br>{date} · {agentHours} agent-hours packed into one day | Remove the fixed English day length. |
| 10 · #5 | Рекорд паралелізму<br>{agents} одночасно | All hands on deck<br>{agents} running at the exact same second | Ukrainian uses the shorter simultaneous wording from ideas.md:398 for all plurals. `{agents}` includes the unit. |
| Finale · heading | Рік із Delegatus · {year} | Year in Delegatus · {year} | Title from the brief. |
| Finale · earned lines only | Твій архетип року<br>Нічний адмірал<br>{nightPct}% часу агентів уночі · 00:00–07:00 | Your Year Archetype<br>Night Admiral<br>{nightPct}% of agent time at night · 00:00–07:00 | Gemini's title with the observed share in place of a claim about sleep. |
| Finale · action | Завантажити PNG | Download PNG | Direction 1. The button stays outside the image. |

Every screen, **including the PNG**, carries the year and a visible scope line. These qualifiers are needed because the installation can start midyear and sources can lag. Keep the date through which the snapshot was taken even when the last activity was earlier.

| Use | Українська | English |
|---|---|---|
| Scope | До {date} включно | Through {date} |
| Engine scope on every result | Локальні записи Claude й Codex | Local Claude and Codex records |
| Partial source, with warning dot | Дані неповні | Partial records |
| Summary tiles, in priority order | {hours} год роботи агентів · {agents} одночасно · {cachePct}% вхідних токенів із кешу · Топ-модель {model} | {hours} agent-hours · {agents} at once · {cachePct}% of input from cache · Top model {model} |
| Controls | Назад · Далі · Закрити | Back · Next · Close |
| Loading / no qualifying facts | Завантаження… / Ще нічого не пораховано | Loading… / Nothing counted yet |
| Read failure / action | Не вдалося завантажити звіт про активність. / Повторити | The activity report could not be loaded. / Retry |

Show engine scope once per result, including the PNG. The local ingest in `src/lib/activity/ingest.ts:194–195` accepts only these two engines. Their names describe the data source even when only one contributed. For the derby use the names already in its headline. On the portrait, take the first three eligible tiles. For fewer than three, fill from #7, #12, #4, #6, #10, #2 in order using the exact corresponding lines above. Skip missing facts, repetitions and #2 when the title already explains night time. Centre one or two tiles if necessary. Reuse the strip from #1, else #12, else the first surviving visual. The share card is the last step even in a one-fact story. No qualifying facts means the empty view with Close, without export. If records exist below the thresholds, use the literal qualification “Замало даних для підсумку” / “Too little data for a recap” in place of “Nothing counted yet”.

Reuse `headerMenu.back`, `onboarding.walk.next`, `common.close`, `common.loadingCap`, `activity.tokens.coverage.none`, `activity.failed`, `activity.retry`, `activity.fig.agents` and `activity.project.agents`. Use Ukrainian one/few/many/other forms for days (день / дні / днів / дня) and English day/days. Use “agent-hour” for a displayed value of one. Format dates, numbers and durations in the selected locale. Compare integers before rounding, show hours to one decimal where needed and choose enough precision to keep positive fractions visible. Round complementary shares together. Show a compact token count only with its localized magnitude and make the full number accessible. Never turn a near-full share into a claim of 100%.

## One read on open

**Contract.** File names without a directory in this section refer to `src/lib/activity/`. Add `GET /api/activity/year` in `src/app/api/activity/year/route.ts` backed by one `src/lib/activity/year.ts` aggregation. Current calendar year to date, including today. The server takes one clock sample and the zone from `readActivitySettings(statePath("activity"))` (`activity/settings.ts`, default `METHOD_DEFAULTS.tz`). No user-specified host, member, year or zone. Reject extra query parameters. Use `zonedDays(now,1,tz)` and `dateRangeDays` (`activity/method.ts:346–369`, `range.ts:17`) from January 1 to local today, at most 366 dates. Scope is local Claude and Codex activity recorded on this installation, including team work, excluding pulled hosts. This is the operator's installation-wide view.

**Access precedes cache lookup.** Register the exact route as `owner` in `src/lib/team/workspaceRoutes.ts`. Preserve the Viewer gate. Follow `src/app/api/activity/tokens/route.ts` for `rejectCrossOrigin`, dynamic Node runtime and no-store JSON. Require a human via `teamActor` / `isHumanActor` (`src/lib/team/actor.ts:79–95,135`), a solo operator or a live team owner (`src/lib/team/http.ts:requireOwner` in team mode), and reject a restricted `requestWorkspaceScope`. Recheck before sending an awaited result. Serve no data to an anonymous team request, ordinary member, agent or service. The page itself is a static shell until that checked read succeeds. No server rendering of the payload into a shared page cache.

**Snapshot.** Label the computation `activity.year.read` in `activity/operation.ts`. Use `ActivityStore.openReadOnly()` (`store.ts:313–330`, zero busy wait) and a single read transaction as in `tokenReport.ts:115–127`. Read `activity_meta`, `hostState(LOCAL_HOST_KEY)` and `usageMeta` inside it. Close cursors, end the transaction and close the handle in finally on success, busy, cancellation or failure. No ingest, index fallback, registry snapshot, transcript reads, account decoration, forge call, schema change, boot job, poll or tick. In particular, avoid invoking the complete dashboard readers, which can read unrelated catalogues and hosts.

**T · fleet.** Bind the start as epoch milliseconds. Use `activity_turns_time(host,"end",start)` (`store.ts:249–264`) in reverse order. For the current year, the upper edge is now. Clip all spans crossing now. Apply the remaining start check after the index read so even malformed future rows cost against the cap.

```sql
SELECT conversation, start, "end"
FROM activity_turns
WHERE host = '' AND "end" > ?
ORDER BY "end" DESC, start DESC
LIMIT ?
```

Clip to `[yearStart, now)`, discard empty spans, preserve the pre-union maximum for #6. Use the same semantics as `turnConversations` and `method.ts:223` without sorting an entire year on the Viewer loop. One streaming implementation follows.

1. Sweep backward in end order. Each interval contributes an arrival at its end and a departure at its start. Hold pending starts in a max-heap and reference counts by conversation. At equal timestamps process departures before arrivals. Measure only positive gaps between event times. Flush remaining starts after the last row.
2. On each gap the number of keys with positive counts is the concurrency. Its product with elapsed milliseconds supplies the fleet time. Split gaps at precomputed local midnights and 07:00 boundaries, recording daily totals, night totals, and monthly maxima. Resolve 07:00 in the configured zone, never by adding seven elapsed hours across a clock change. Compare the left endpoint of each gap for the earliest peak. Streak and busiest day now take a single pass over dates.
3. Keep only the totals, dates and chart series. No conversation digest leaves this computation. Working space is proportional to simultaneous raw turns plus the calendar. Cost for N indexed rows and C maximum overlapping rows is O(N log(C+1) + 366) after the seek.

**U · tokens.** Use the existing primary key `(host,zone,dimension,day,key)` on `usage_summaries` (`tokenStore.ts:32–36,81`). Bind one dimension at a time, `all`, `engine`, `model`. Date keys are inclusive through today. Use the writer's calendar-day attribution, including its hour bucketing. Never add different dimensions together.

```sql
SELECT day, key, requests, input, cache_read, cache_write, cache_write_1h, output, reasoning
FROM usage_summaries
WHERE host = '' AND zone = ? AND dimension = ? AND day BETWEEN ? AND ?
ORDER BY day, key
LIMIT ?
```

Use `countsFromRow`, `addTokens`, `tokenTotal` on each series. Require safe nonnegative counts, subset invariants, and reconciliation of engine totals and model request counts with `all` before using those comparisons. Count unknown model keys in the ranking. Only an exact, unambiguous, versioned catalogue match in `src/lib/agent/models.ts:71` (`ENGINE_MODELS`, Claude or Codex) can produce a display label. Resolve to a closed presentation enum and use its built-in label and still glyph. Skip aliases whose current label could assign a historical version. `modelDisplayName` and `modelGlyphName` can echo arbitrary input (`src/lib/agent/models.ts:247`, `src/components/kanban/modelGlyph.ts:65`). Never pass untrusted keys through those fallbacks.

**Coverage.** A completed ingest can still cover only part of the year. Inspect `activity_hosts.covered_from/covered_until/error` using the freshness rule in `hostSources.ts:287–312` and the writer in `ingest.ts:302–324`. Flag absent, late-starting, failed or stale coverage. For U inspect `usage_meta` as in `tokenReport.ts:281–289`. Daily retention is 760 days, while `commitUsage` skips imports older than 92 days (`tokenStore.ts:157,197–202,267–294`). Flag late or unknown counted-from time, pending or incomplete ingest, skipped or malformed input, branch omissions and rounded hour edges. During a zone rebuild, mismatch, expiry into this year or mixed-zone year (`zone_since` after January 1), omit U entirely. Otherwise query only the matching active zone. Treat the results as recorded buckets. Mark partial sources on their cards and carry the warning into the image. Leave unknown dates unfilled or hatched with `MarkPatterns` (`src/components/activity/marks.tsx`). A missing observation never stands for a day off.

**Limits and caching.** Proposed safety budgets for the builder to verify on isolated fixtures, with no speed claim. Per request allow 500,000 T rows, 16,384 pending intervals, 366 U all rows, 732 engine rows and 32,768 model rows. Read one extra row per limit as an overflow signal. U work is linear in those indexed slices. Iterate in batches of at most 512 events or rows, yield to the event loop between batches including heap draining, and enforce a single five-second monotonic deadline. Stop on disconnect. Keep one in-flight computation per Viewer process. A busy read or deadline gives a retryable failure, never an empty year. On a source cap discard that source's dependent cards and mark partial. If nothing usable remains after overflow, show read failure. Never report a truncated record as a maximum.

Use one process-owned `MeasuredCache` entry (pattern in `tokenReport.ts:59–66`), TTL 60 seconds, replacing the prior entry on key change. Key the numeric result by store identity, activity version, local host coverage, usage version and coverage, local year, date and zone. Expire on clock rollback. Keep its original as-of date. Share an identical pending read, release its slot on every exit and cache no errors. A later request reads fresh metadata before reuse. If a different key is already running, return busy. Release a shared read on cancellation only when the last waiting request leaves. No separate cache of labels, private data or images. The client fetches once on open and steps through that immutable response. Only explicit Retry issues another read.

**Plan check.** At 17:54 UTC on 2026-12-20, `sqlite3 -batch -bail :memory:` (3.45.1, empty schema from `store.ts:249–264` and `tokenStore.ts:32–36,81`) with `EXPLAIN QUERY PLAN` on the two selects above reported `SEARCH activity_turns USING INDEX activity_turns_time (host=? AND end>?)` and `SEARCH usage_summaries USING PRIMARY KEY (host=? AND zone=? AND dimension=? AND day>? AND day<?)`. Neither requested a temp sort. Repeat in the builder's Bun fixture with out-of-year history. Use `nextSqliteRows` from `src/lib/sqliteReadAttribution.ts:27` for measured batches.

## Entry, frame and export

- **⋯ → Довідка й навчання / Help and learning → Рік із Delegatus / Year in Delegatus** on both surfaces. Append `year` after the interface walk in `HEADER_ITEMS` and `HELP_ITEMS` in `src/components/headerMenu/headerMenuModel.ts`. Three presses. The phone sheet has no spare resting row (lines 50–61). Keep Activity, Team and Updates in place. In `HeaderMenu.tsx:134–180,224–260`, add the actual desktop link and mobile entry with `nav.leave("/year")` following `src/components/activity/menuEntry.tsx`. Filter both Help counts and rows by the resolved solo/owner view. Keep the menu unchanged while authority is unknown. Cover project and overview menus. No banner.
- **Page.** `src/app/year/page.tsx` hosts a single client story. One full-height grid, progress and Close above, one current card in a flexible middle track, Back and Next below. Respect safe areas and dynamic viewport height. Allow vertical overflow in the middle when zoomed. Use real buttons with at least 44 px tap targets, left/right arrow keys, Escape and a safe return to the board on direct entry. Taps suffice on phones. No autoplay. Announce position and headline on transition and keep focus visible. The page replaces the board, so no click-through or background focus.
- **Look.** Use `src/styles/tokens.css` surfaces `--surface-board` and `--surface-card`, `--border-default`, tabular `--font-mono` figures and the Activity `--mark-*` palette in both themes. Opaque fills, crisp inline SVG, no liquid glass. Keep all labels in flowing text. Pair status dots with visible words, following `src/components/activity/tokenParts.tsx:251` without fabricating a full token response. Use `src/components/EngineMark.tsx` and the still, unbadged glyph from `kanban/StageGlyph.tsx` only for known models. No animation required.
- **Boundary.** The server returns a fixed projection of calendar values, counts, durations, flags and a closed catalogue choice. No payload spread, raw key, arbitrary label, account, project, path, host, user text, internal identifier or exception detail. Engine and tier are the only permissible account descriptors. This deck needs no account lookups or chips. Keep the PNG narrower still. Build the 4:5 portrait preview and download from the same allowlisted localized tile values and chart geometry. Draw on a local canvas with resolved theme colours, wait for fonts, use PNG `toBlob` and revoke the temporary URL. Provide the same content as accessible text. Never capture the surrounding DOM, add metadata, upload data or use a remote renderer. If encoding fails keep the portrait on screen and offer Retry.

## Builder verification and acceptance

1. Seed an isolated Activity DB through real writers. Verify leap day, year boundaries, open turns, duplicated generations, disjoint and adjacent intervals, simultaneous starts, ties, DST in both directions, a missing month and a day with more agent-hours than wall hours. Compare T against a small reference union. Assert the night title on either side of the threshold. For U cover nested counters, unknown and tied winners, clock changes, zone rebuilds, zero denominators and missing dimensions. Check that empty, sparse, partial, busy, capped and failed reads have distinct honest outcomes.
2. Assert indexed plans, bounded iterator consumption, event-loop yields, deadline cleanup, cache hit, invalidation, concurrent opens and rollover. Exercise the real route with cold and warm cache, revoked sessions, member and agent requests, cross-origin requests and forged scope parameters. Inject private-looking runtime-generated values into source fields. Inspect the response, accessibility text, canvas draw strings, filename and exported pixels. Fixtures carry no identities. Opening the menu and stepping between cards must each trigger zero year reads.
3. Extend `src/components/headerMenu/headerMenuModel.test.ts:13–46` for the press budget and `HeaderMenu.dom.test.tsx:272–279,340–363` for Help order, counts, navigation and permissions. In `src/components/kanban/kanbanBoard.browser.test.tsx:14120–14139,14308,14407` include the entry in the menu checks and render the real deck. Extend `src/components/mobile/issue1671Evidence.browser.test.tsx` near the Help flow at 6282. Preserve the existing walk and back behaviour. No new driver. Capture the full sequence, sparse and failure states, and downloaded portrait in both languages and both themes. Use 360×640, 390×844, an intermediate 768×900 and desktop 1280×800. Check text ranges against neighbouring text, controls and screen edges, including scroll start, middle and end where applicable. Inspect images at native size, keyboard traversal, tap targets and contrast. Record the procedure and evidence for visual review.
4. Include `src/lib/team/workspaceRoutes.test.ts`, the new aggregation and route tests, and each touched test file separately in isolated state. Use the project's gate runner, browser cases last, publication typecheck and privacy gate. This stage changes design only. Runtime, rendered evidence and type verification belong to the implementation.

The resulting experience satisfies the request with a short, operator-paced story, observed local facts, bilingual copy and a private export. Its principal trade-off is coverage. A conversation-only installation can tell a year without any lane or forge history. An installation with no Activity evidence gets no invented story.

## Deferred — not currently justified

Keep the five losing formats and all dropped facts above available for reconsideration if the requirement or indexed evidence changes. Defer historical year selection and comparisons, remote federation, new rollups, project visibility switches, account badges, additional badges and scores, an Activity banner, timers, soundtrack, video or GIF, clipboard integration, alternate export aspect ratios and hosted share links. One downloadable PNG completes the requested sharing flow.
