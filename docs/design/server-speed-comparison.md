# Server work on generated state

## Unchanged main before porting

Revision `d6f4665a5a`, 00:17:06–00:18:02 UTC. The curation subcase was measured separately on the same main before adding its cache.

| Path | Wall ms | Read B | JS allocation B (est.) |
|---|---|---|---|
| #4300 | 684.744, 680.242, 702.589 | 185372643, 185372888, 185372833 | 363375616, 363738112, 363582464 |
| #4306 | 5.686, 7.212, 5.578 | 198, 315, 198 | 540672, 557056, 557056 |
| #4306 write | 21.899, 21.511, 14.662 | 152978, 152977, 152858 | 372736, 390144, 357376 |
| #4456 | 1.327, 1.288, 1.245 | 41120, 41120, 41120 | 1003520, 1003520, 1003520 |
| #4456 cold | 32.76, 36.923, 31.308 | 8593991, 8594104, 8593990 | 4792320, 4808704, 4759552 |
| #4766 | 3801.508, 3414.037, 3239.963 | 1211076702, 1211030706, 1211005726 | 1677059072, 1572377600, 1720504320 |
| #5106 | 227.35, 216.407, 223.459 | 2204886, 2204879, 2204992 | 27256832, 27241472, 27256832 |
| #5211 | 1369.982, 1127.047, 1102.512 | 2161658, 2152166, 2151798 | 519870464, 538972160, 579138560 |
| #5466 | 2890.342, 2882.375, 2905.825 | 717917682, 717917551, 717917813 | 4211712, 4212736, 4233216 |
| #4306 curation | 13.066, 8.5, 7.052 | 396, 278, 160 | 344064, 327680, 327680 |

The fixture used Bun 1.4.0 on the project test server, UTC on 29 December 2026.
Each remote job generated its own private seed with the same records, then each of three fresh processes
used an independent copy. The registry performance dataset at scale 0.25 with 9,000 conversations
produced 19,359 registry rows. The state database held 11,000 tasks, 6,500 completed lanes,
300 project settings and 1,001 former seat owners. Task times and import markers were prepared before timing.
Each run had its own home, XDG directories, state directory and temporary files. No live state was read.

A cell lists runs 1, 2 and 3. Wall time excludes setup. Read bytes are Linux process
`rchar` deltas including cached reads and the counter probe. The allocation estimate sums
positive JS heap increases from one collection's end to the next start, with forced collections
around each interval and concurrent collection disabled. The source is JavaScriptCore's integer
KiB GC log. Zero means no measurable increase at that granularity. This estimate excludes native
allocations and can miss reuse within heap blocks. For the board, counters sum the two HTTP server
processes and exclude helpers. All comparisons use the same instrumentation.

## Work and answers

| Proposal | Timed work and decision |
|---|---|
| #4300 | Look up the last configured conversation, the role fallback and a missing id. Use the existing caller root ordering and keyed conversation read. Avoid materializing all 9,000 conversations for each lookup. The configured id and path and both null answers matched. No change to registry row copying. |
| #4306 | Read one project 100 times. Main already reads one key. For 100 curation decisions, reuse the previous project's three scalars while the SQLite data version and reader remain unchanged. For one prompt edit, replace a 300-project document read with a bounded patch. Compared the settings, curation results and full document after the write. |
| #4456 | **Omitted.** Read and sort the seat panel project keys cold, then after a peer changes one archived lane's project. Main already applies row changes in `projectKeyIndexSnapshot`. The update read 41,120 B on each original run. The older proposal also fills its projection from scratch on first use. Both sides returned the same 300 keys, then the same 301 keys. A separate frozen-clock comparison ran both compact and verbose `seat_tick_settings` through the MCP service with fixture seat authority. The project keys and complete replies serialized identically in all six samples (6,305 characters). |
| #4766 | Adopt structured hosts with the real local runtime journal and stubbed launch and scheduling. Select hosted entries, outstanding work, open launches and reservations with related aliases and memberships. Yield after 16 steps or 8 ms. Keep main's journal replay and settlement logic. An additional comparison digested the eligible host keys and kinds at both adoption callbacks, plus recovered session identity, engine, status and turn. These agreed across all three runs. No claim about launching an external agent. |
| #5106 | Drain 1,001 seat revocations. Resume after the last committed key and validate the scanned prefix against the change log. Both sides produced 1,001 owner records in six calls. Each page processes at most 200 revocations, reading one extra key and row to detect a continuation. |
| #5211 | Replicate a task between two HTTP test installations, warm up with 60 calls and time 200 idle syncs. Skip unchanged grants, project reconstruction and already empty worker pages while validating the inputs at each boundary. Both boards kept the same shared task text and status. Allocation includes short-lived objects. Steady heap and per-side CPU are checked separately in `src/lib/links/boardSync.test.ts`. |
| #5466 | Run a scheduled backup pass 3,700 seconds after a local copy with a renewed outside success marker. Main copied 25,255,936 and 192,217,088 bytes. Both stores now report `not-due`. The outside job must publish verified snapshot times as specified in [the durability design](state-sqlite-migration.md). An absent or stale marker restores local refresh with time reserved for completion. |

## Paired repeat on main

The shared runner load changed during development. Both revisions were dispatched together for each group. Admission can stagger their starts. Each job ran for 15–53 seconds after admission between 00:42:33 and 00:45:53 UTC. The final startup pair ran at 01:21:04–01:21:31 UTC after correcting the selection of hosts added during recovery. The repeat includes the curation subcase immediately before the project write.

| Path | Wall ms | Read B | JS allocation B (est.) |
|---|---|---|---|
| #4300 | 705.935, 686.862, 668.64 | 185372834, 185372850, 185372454 | 363591680, 363720704, 363773952 |
| #4306 | 8.066, 5.943, 5.519 | 315, 315, 198 | 557056, 557056, 557056 |
| #4306 curation | 5.662, 4.344, 4.974 | 160, 160, 278 | 344064, 327680, 327680 |
| #4306 write | 21.178, 17.808, 21.162 | 153058, 152941, 153059 | 356352, 373760, 372736 |
| #4456 | 1.713, 1.435, 1.235 | 41120, 41120, 41120 | 1003520, 1003520, 1003520 |
| #4456 cold | 30.732, 35.36, 30.842 | 8593989, 8594104, 8593989 | 4825088, 4808704, 4759552 |
| #4766 | 3823.393, 4010.458, 4014.105 | 1211044333, 1211046665, 1211072977 | 1566080000, 1790487552, 1776805888 |
| #5106 | 237.446, 257.158, 251.843 | 2205001, 2205252, 2205243 | 27207680, 27191296, 27207680 |
| #5211 | 2228.459, 1896.742, 1597.659 | 2191074, 2180209, 2169793 | 977500160, 566082560, 809564160 |
| #5466 | 2961.628, 3077.655, 3058.969 | 717918466, 717919899, 717919635 | 4236288, 4241408, 4245504 |

## Branch before review

Measured at `a04a455530` with startup renewed at `07b1b14fdc`. The post-review measurements below supersede these rows for #4766, #5211 and #5466. Each median is within the main median plus its three-run range or faster, against both the original and the paired main samples. The cold membership read varied within this margin. No speedup is claimed for it or for the already keyed general settings read.

| Path | Wall ms | Read B | JS allocation B (est.) |
|---|---|---|---|
| #4300 | 1.112, 1.294, 1.115 | 28790, 28793, 28790 | 32768, 32768, 32768 |
| #4306 | 7.941, 5.711, 5.356 | 315, 315, 315 | 475136, 475136, 475136 |
| #4306 curation | 1.73, 1.508, 1.53 | 122, 122, 240 | 49152, 49152, 49152 |
| #4306 write | 1.649, 1.588, 1.749 | 33843, 33845, 33845 | 0, 0, 0 |
| #4456 | 1.6, 1.218, 1.21 | 41120, 41237, 41120 | 1003520, 1003520, 1003520 |
| #4456 cold | 34.941, 31.814, 48.846 | 8594104, 8593989, 8594219 | 4792320, 4792320, 4759552 |
| #4766 | 3463.891, 3610.128, 3510.802 | 1053409109, 1053427719, 1053412102 | 1518794752, 1643358208, 1621661696 |
| #5106 | 174.472, 190.833, 184.665 | 962843, 963083, 962970 | 13202432, 13201408, 13202432 |
| #5211 | 517.325, 423.341, 480.677 | 24755, 21647, 22623 | 287820800, 104474624, 172424192 |
| #5466 | 0.962, 1.01, 1.511 | 272, 401, 272 | 32768, 32768, 32768 |

## Startup variation and recovery

Two earlier pairs at the same pre-review code revision ran with longer wall times. The first pair used the same timing probe, the second recorded the additional identity digest described above. All rows show three runs. Compared to the first pre-port main sample, the 01:14 branch median exceeded its range. Main in that window slowed to 4,911 ms from 3,414 ms. Compare contemporaneous runs for the effect of selection. Each pair saved about 158 MB of reads and reduced median time.

| UTC start and revision | Wall ms | Read B | JS allocation B (est.) |
|---|---|---|---|
| 01:14:44 main | 4910.961, 5344.493, 4176.894 | 1211204716, 1211182916, 1211067484 | 1776571392, 1810029568, 1773720576 |
| 01:14:41 branch | 4248.674, 5076.706, 4083.542 | 1053492247, 1053524966, 1053492014 | 1663161344, 1602050048, 1662505984 |
| 01:15:35 main | 6464.449, 5244.094, 4874.25 | 1211228131, 1211216503, 1211205155 | 1940037632, 1810649088, 1765694464 |
| 01:15:33 branch | 5960.482, 4686.35, 4581.579 | 1053535654, 1053514730, 1053522858 | 1782993920, 1715011584, 1661002752 |

The archived-host fixture in `src/lib/runtime/startupHostCensus.replay.test.ts` also produced the same recovery digest, 22 membership rows, 21 runtime reads and eight appends on each revision. The additional validation has a cost on that fixture. Its entry payload reads went from 287 to 355.

## After the startup, sharing and backup repairs

On 29 December 2026 from 06:47:49 to 06:50:58 UTC, each affected path ran three times on
`d6f4665a5a` followed by three times on `cb8b1f8a18`. These jobs used the same generated
state size, runtime, test server and counters described above. The startup probe included
the eligible-host comparison. Compare each pair within this window because server load varies.

| Path and revision | Wall ms | Read B | JS allocation B (est.) |
|---|---|---|---|
| #4766 main | 3172.706, 3130.315, 3296.12 | 1210993805, 1210993166, 1211004992 | 1713027072, 1699181568, 1606335488 |
| #4766 revised | 2843.56, 2833.384, 2846.542 | 1053345655, 1053354384, 1053348244 | 1537195008, 1564260352, 1589299200 |
| #5211 main | 1158.521, 1097.706, 1121.229 | 2153158, 2151040, 2151945 | 530868224, 596147200, 545487872 |
| #5211 revised | 187.278, 195.8, 186.934 | 11742, 11986, 11793 | 124654592, 243438592, 133882880 |
| #5466 main | 2884.386, 2890.705, 2894.603 | 717917422, 717917553, 717917682 | 4226048, 4224000, 4228096 |
| #5466 revised | 0.873, 0.893, 0.866 | 331, 331, 331 | 32768, 32768, 32768 |

Both installations retained the same shared task and status. Eligible hosts and recovered
sessions matched across all six startup runs. The separate archived-host replay also returned
the same digest, 22 membership rows, 21 runtime reads and eight appends. Its entry payload reads
rose from 287 on main to 375 with the extra identity validation.

The backup probe renewed the external success marker. Both large stores skipped the scheduled
copy in all three revised runs. The staggered restart test in `src/lib/state/durability.test.ts`
also checks the fallback when the external job fails to renew and a receipts backup occupies
the worker just before the 43-minute threshold.

## Repeat after root, census, backup and feed corrections

On 29 December 2026 from 07:49:49 to 07:53:21 UTC, three pairs ran sequentially
on the same runner with the fixture and counters above. Main (`d6f4665a5a`) ran
first in pairs one and three. The revised code (`a509e4d5ab`) ran first in pair
two. Each job seeded once and gave each path group a fresh state copy.

| Path and revision | Wall ms | Read B | JS allocation B (est.) |
|---|---|---|---|
| #4300 main | 558.328, 557.547, 582.975 | 185371276, 185371281, 185371429 | 363608064, 363743232, 363747328 |
| #4300 revised | 1.078, 1.079, 1.114 | 37133, 37133, 37020 | 32768, 32768, 32768 |
| #4306 main | 5.472, 5.702, 5.401 | 315, 315, 198 | 557056, 557056, 557056 |
| #4306 revised | 4.854, 5.16, 4.948 | 315, 315, 198 | 475136, 475136, 458752 |
| #4306 curation main | 3.659, 3.741, 3.898 | 160, 160, 278 | 311296, 311296, 311296 |
| #4306 curation revised | 1.403, 1.427, 1.422 | 122, 122, 122 | 49152, 81920, 49152 |
| #4306 write main | 13.254, 13.103, 13.58 | 152817, 152817, 152818 | 372736, 372736, 372736 |
| #4306 write revised | 1.451, 1.501, 1.517 | 33840, 33839, 33840 | 0, 0, 0 |
| #4456 main | 0.987, 1.042, 1.089 | 41120, 41120, 41120 | 1003520, 1003520, 1003520 |
| #4456 revised | 1.031, 0.966, 1.047 | 41120, 41120, 41120 | 1003520, 1003520, 1003520 |
| #4456 cold main | 26.238, 26.151, 27.907 | 8593876, 8593991, 8593991 | 28403712, 4775936, 4792320 |
| #4456 cold revised | 25.745, 26.764, 26.615 | 8593876, 8593991, 8593991 | 4775936, 4759552, 4775936 |
| #4766 main | 2968.781, 3055.64, 3126.243 | 1210991257, 1210992586, 1210993092 | 1728763904, 1737154560, 1717302272 |
| #4766 revised | 2692.909, 2773.285, 2833.501 | 1053356745, 1053357636, 1053358527 | 1642317824, 1555484672, 1547382784 |
| #5106 main | 186.914, 187.364, 197.135 | 2204483, 2204365, 2204493 | 27110400, 27110400, 27110400 |
| #5106 revised | 146.369, 146.284, 148.773 | 962418, 962531, 962536 | 13136896, 13104128, 13104128 |
| #5211 main | 1052.035, 1222.316, 1163.106 | 2149304, 2156503, 2153592 | 599794688, 568933376, 532453376 |
| #5211 revised | 191.396, 190.302, 212.05 | 12216, 12271, 12828 | 135394304, 167514112, 167851008 |
| #5466 main | 2879.928, 2940.368, 2885.877 | 717916646, 717918336, 717917552 | 4211712, 4227072, 4229120 |
| #5466 revised | 0.914, 0.983, 0.891 | 341, 341, 341 | 32768, 32768, 32768 |

All revised medians stayed below the corresponding main median plus its range.
The omitted #4456 change still has identical update read counts. Root selection
now checks whether the chosen registry position is unique. The ordinary lookup
read about 37 KB. Duplicate positions use the full view.

The root answers, panel replies, settings, owner counts, eligible hosts, recovered
sessions and shared task agreed across the six jobs. In the 200-call board sample,
the highest average CPU time on either revised side was 1.18 ms per call. The
allocation column measures heap increases between collections. The separate
256 KiB retained-heap limit remains unconfirmed on both revisions.

The backup rows cover a renewed outside marker. With stale coverage and confirmed
damage, the restart cases in `src/lib/state/durability.test.ts` instead restore
the older copy and take a checked replacement on the first pass.
