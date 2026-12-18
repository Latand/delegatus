# Memory profiles: learned rules in a git repository, shared by your machines, published only after cleaning

## Summary

1. A profile is your learned rules (role, project, machine) kept as a small git repository, one file per rule.
2. It is private by default and lives where you choose: this machine only, or a git repository you can push to.
3. Before every push Delegatus checks that strangers cannot read that repository, and stops if they can.
4. Each machine keeps its own rules; Delegatus commits its changes to the profile, pushes them and pulls the others'.
5. Two machines converge by joining one profile: the first join is a merge you review rule by rule, with Undo.
6. Later syncs apply clean changes by themselves; a real conflict waits for your choice.
7. v1 ships: create or join, git history with restore, file export and import, the reviewed merge, and the cleaner.
8. The private repository never becomes public; "make public" publishes a cleaned copy to a separate repository.
9. Publishing goes through the cleaner: it strips private details, fixes each rule's level, and waits for your yes on the diff.
10. Browsing, search and stars come later, built on a fixed repository pattern and the forge's own stars.

## Originating requirement

Operator, 2026-12-01, around 12:21 local time, in a chat with a friend that the
operator pasted to the project's seat (board task 32fcd0d8). The chat is private,
so this is a paraphrase in English:

- Let a learned-memory profile (role, project and machine rules) be handed to
  another person or another machine: export and import.
- Keep its change history in git; publicity is optional.
- A profile can be private or public, the owner chooses where it is stored,
  and the privacy can be switched back and forth.
- Public profiles follow a fixed pattern so that other people can browse,
  search and pull them in from a separate menu, with stars. A skills
  marketplace was named only as an analogy.
- Before publication a publisher agent cleans the profile carefully: no
  private information, and every rule at its right level. The operator's
  example: a Linux command written into the builder role belongs to the
  machine level, and the builder role keeps only what this project's build
  needs.
- The operator's machines hold different memory today, and the operator wants
  one. That needs a merge of existing and new memory, or a replace, with
  rollback.

Decisions taken for this design by the seat on 2026-12-01 and confirmed the
same day by the operator's answers to the decision form (all five
recommended options):

1. A profile lives in its own git repository, private by default; Delegatus
   pushes and pulls it.
2. Both machines use one shared profile; the first convergence is a merge
   with reviewable conflicts and rollback.
3. Version 1 is the private profile: export and import, git history, machine
   merge. The public catalog with stars and search is a later phase, designed
   here only far enough to stay unblocked.
4. The publisher agent removes private data, re-levels rules, shows a diff,
   and publishes only after an explicit yes from the owner.

The form's comment said the marketplace is only an analogy and asked for a
prototype, this design and a short summary of it. This document therefore
studies no existing marketplace product. The default answer to "should we
build this" is no unless the requirement demands it; it demands a private,
versioned, shareable profile and a safe path to publication, so the question
here is the smallest mechanism that carries those.

## Status and sources

Status: design, 2026-12-01. Read-only stage; this file is the only output.
Every `file:line` was read at `2afe4df23` (`main`, the pipeline's base), and
rechecked at the same commit between 12:40 and 12:50 UTC. The revision after
review (pinned conflicts, the `base` move, key mapping back on export, the
un-join, the forced review after Undo, the split of the merge slice) added
citations of `roleProblems.ts:14-31`, `roleTypes.ts:177-200` and
`src/lib/projects/aliases.ts`, read at the same commit.

Live state of this machine was read through a read-only SQLite connection
between 12:16 and 12:20 UTC on 2026-12-01. The queries returned counts only;
no rule text, rule id, project name or path was printed. The second machine
was not read (§13).

Earlier answers, searched first (`search_transcripts` scoped to this
repository, then unscoped; `search_memory`): the only conversation about this
idea is the seat's own capture of it and its decision form. The designs below
settled parts of the problem and are reused:

| Earlier design | What it settled | How this design uses it |
| --- | --- | --- |
| `docs/design/memory-profile.md` (built), §7 "Export: the shape for later" | The memory window is already called the memory profile; §7 fixed an export file shape, default levels (machine and roles on every project ticked; this project's roles and the project level unticked) and a privacy pass | The profile repository extends that window. §7.2 and §7.3 become the cleaner's defaults and first checks (§8). §7.4's "never leaves" list governs every copy for another person; the private profile, which stays with its owner, carries more (§4.4) |
| `docs/design/install-memory-transfer.md` (slices 1-2 built) | A whole-install bundle with dry run, folder-key remap, import record and atomic apply; role rules merged by id, a differing text stored as an earlier version | Folder-key mapping, dry run before apply and "stored as an earlier version" are reused. Its merge is two-way and never removes a rule, so machine sync needs a three-way merge of its own (§5) |
| `docs/design/swarm-role-memory.md` (slice 1 built) | Public rule text ships as a validated read-only pack with content-addressed ids; texts public by decision leave the private known-values set | The public profile format and the later "pull as read-only pack" follow it (§9) |
| `docs/design/memory-source-switch.md` | One memory per installation; engine memory is imported into Delegatus memory once and then turned off for agents | Profiles carry Delegatus rules only (§1.7) |
| `docs/design/team-memory-and-workspaces.md` §4 (design only) | Personal `member:` scopes; a read-only pack is the way rules would cross installations | Member scopes are never exported (§4.4) |
| `docs/design/linked-installs.md` | Pairing and board sync of shared projects; any stronger capability is a separate grant | Profiles add no peer capability in v1 (§3) |

## 1. What exists today

### 1.1 The rule store: levels, rows and ids

- One collection, `role_memory`, in `state.sqlite`
  (`src/lib/memory/roleStore.ts:38-50`, `:85`). Rows are rules (`r:`), scopes
  with their active list and history (`s:`) and lesson requests (`q:`). A rule
  row is never deleted: removal archives it (`roleStore.ts:43`).
- Levels are scope keys (`src/lib/memory/roleScopes.ts:3-6`, `:13-15`):
  `role:<project>:<role>` (a role in this project), `role:*:<role>` (a role in
  every project), `project:<project>`, `machine`, and `swarm:<role>` for the
  shipped public pack. A stage reads its role here, its role everywhere, the
  project and the machine (`roleStore.ts:153-155`).
- Rule ids are random, `r_` plus 16 hex digits (`roleStore.ts:238-244`). Two
  machines that learn the same lesson give it different ids.
- A rule holds its text (at most 300 code points) and a `why` line (at most
  160) (`src/lib/memory/roleTypes.ts:14-15`), privacy hints, a source with
  project, pipeline, stage, role and conversation (`roleTypes.ts:56-116`),
  and its state: active, merged or archived (`roleTypes.ts:37`).
- A scope's target size is 15 000 code points; lessons no curator has seen
  may exceed it until the next curation (`roleTypes.ts:10-11`).
- A project key moves when an origin is added or a rename is verified;
  rules keep their stored scope and every read resolves it through the
  project's aliases (`roleStore.ts:44-50`, `joinMovedScopes` at `:175`).

### 1.2 Who writes rules

- `leave_lesson` from a stage, a designated seat, the operator's own root
  conversation or a correction. All go through one transaction,
  `writeLessonAnswer` (`roleStore.ts:364`). The parser admits scope `role`,
  `project` or `machine`, an optional target role, and refuses a clean role
  (`src/lib/memory/roleStage.ts:101-131`). The operator's own conversation may
  write only project and machine rules (`roleStore.ts:358-362`).
- `assertGenericRule` refuses a rule that names a concrete file, a home path
  or a defect, and a machine rule that talks about "this project"
  (`src/lib/memory/roleProblems.ts:14-31`).
- The curator rewrites, merges, moves, splits, archives, restores and adopts
  imported candidates (`src/lib/memory/curation/apply.ts:24-37`). A move may
  only widen within reach: to the same scope, to `machine`, to the same
  project, or from a role here to the same role everywhere
  (`curation/apply.ts:85-88`, moves at `:205-209`). Its level rule says one
  role here belongs to `role:<project>:<role>`, one role anywhere to
  `role:*:<role>`, every role here to `project:<project>` and every role
  anywhere to `machine` (`src/lib/memory/curation/brief.ts:13`).
- Engine memory import adopts Claude Code and Codex notes through curator
  passes (`memory-source-switch.md` §4).

### 1.3 Versions, archive and rollback

- A rewrite keeps the previous text as an archived row with `versionOf` and
  adds its id to `versions` (`versionedRule`, `roleStore.ts:317-328`;
  fields at `roleTypes.ts:149-153`).
- The rules window can delete (archive), restore and revert a version
  (`deleteRule`, `restoreRule`, `revertRule` at `roleStore.ts:455`, `:473`,
  `:504`; route actions at `src/app/api/role-memory/route.ts:23-34`).
- Every scope change appends a history entry with who changed it
  (`agent`, `operator`, `succession`, `curator`, `transfer`), what was added,
  merged, archived, restored, rewritten, moved or split, and for curator
  passes the prior state (`roleTypes.ts:177-200`).
- A whole curator pass can be undone; the undo skips any rule a later writer
  changed (`revertCuratorPass`, `curation/apply.ts:407`). This is the model for
  undoing a whole profile sync (§5.6).

### 1.4 Rule text is private by contract

- Agents are told to keep rules on the machine and name them by id
  (`src/lib/memory/roleRender.ts:13-20`).
- Every stored rule and `why` is written to a known-values file that the
  publication privacy gate reads, for the controller's pushes and every
  agent's own (`roleStore.ts:1045-1075`). Texts of the shipped swarm pack are
  the one exemption (`roleStore.ts:893-901`, `src/lib/memory/swarmPack.ts:51-54`).
- `rulePrivacyHints` marks a rule whose text looks like a secret, an email
  and similar classes (`roleStore.ts:295-301`).

### 1.5 What crosses machines today, including the linked project

| Path | What moves | Source |
| --- | --- | --- |
| Linked installs (the operator's two machines share projects this way) | Board tasks of shared projects, both ways, by cursor deltas. The only grant scope is `board:sync` (`src/lib/links/protocol.ts:60`, `:133-140`). Task text passes the lesson privacy worker (`src/lib/taskPage.worker.ts:59`), which replaces stored rule text with `[learned rule]` (`withoutStoredLessonsIn`, `src/lib/memory/roleStore.ts:872`, `:1013`) | Built |
| Install transfer bundle | A whole install, role rules included, by file, through `delegatus export` / `import` (`bin/cli.mjs:1129`) and `src/app/api/transfer/*` | Built (slices 1-2); the linked-install path is not built |
| Swarm pack | Public rules shipped in releases; the pack is empty today (`src/lib/memory/swarmRules.json`) | Built |

No path keeps two machines' learned rules in step. The operator's two machines
therefore drift apart, which is the problem the requirement names.

### 1.6 This machine's store, measured

Read-only, 2026-12-01 12:16-12:20 UTC, counts only:

| Measure | Value |
| --- | ---: |
| Active rules (no earlier versions) | 596 |
| of which machine / role on every project / role in one project / project | 53 / 135 / 283 / 125 |
| Earlier-version rows kept by rewrites | 2 800 |
| Scope rows | 320 |
| Projects that wrote active rules | 22 |
| Active rules bound to a repository key (same on every machine) | 364, under 13 keys |
| Active rules bound to a folder key (path-derived) | 43, under 7 keys |
| Active rules under another key shape | 1 |
| Active rule text, `why` text | 154 572 and 71 221 characters |
| Active rules with a privacy hint | 0 |
| Rule rows changed in the last 7 days | 1 843 |
| New rules in the last 7 days | 186 |
| Curator passes claimed in the last 7 days | 134 |

Two consequences for the design. A commit per rule change would mean about 260
commits a day, so syncs batch changes (§5.1). And 43 rules are tied to folder
keys, which another machine resolves only if it has the same path; those need
the transfer's folder mapping (§4.5).

### 1.7 How Claude Code and Codex keep their memory

| | Claude Code | Codex |
| --- | --- | --- |
| Where | Instruction files (`CLAUDE.md`, `rules/*.md`) and one auto-memory directory per repository, `projects/<slug>/memory/`, with a `MEMORY.md` index and one topic file per fact (`src/lib/memory/sources.ts:56-79`; `agent-memory.md` §1.2) | `AGENTS.md` in the Codex home and a `memories/` folder with `MEMORY.md`, `memory_summary.md`, rollout summaries and skills (`sources.ts:81-86`; `agent-memory.md` §2.2) |
| Who writes | The model during a session; the slug comes from the repository path, so it is machine-local | A background pipeline; the folder is generated state and holds its own `.git` baseline (observed by name on this machine) |
| Unit | One fact per Markdown file with `name`, `description` and `metadata.type` frontmatter | One bullet in a task group |
| Turned off for Delegatus agents | `autoMemoryEnabled: false` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` when engine memory is off (`src/lib/agent/cli.ts:496-497`) | `features.memories=false` (`cli.ts:606`) |

What the profile must do so it does not fight them:

- **Live outside both homes.** The profile is a separate repository under
  Delegatus's state. Placing it inside `memories/` would collide with Codex's
  own `.git`; placing it inside a Claude memory directory would have Claude
  rewrite and index it.
- **Carry Delegatus rules only.** The memory source switch already makes
  Delegatus memory the one memory and imports engine notes into it
  (`src/lib/memory/source.ts:11`; `memory-source-switch.md`); the install
  transfer made the same choice (Q3). The engines stay the only writers of
  their stores.
- **Look familiar.** One rule per Markdown file with frontmatter is the shape
  a person already sees in Claude's memory, and it diffs and merges cleanly in
  git (§3).

### 1.8 Names already taken

- "Memory profile" is the window that summarises the rules
  (`memory-profile.md`; S7 layout in `docs/design/redesign-2026-11/s7-build-brief.md`).
  This design keeps the name: the window becomes the profile's home, and its
  summary is the profile's readable face.
- "Publisher" names the pipeline step that pushes a lane
  (`src/lib/pipelines/git.ts:2857`, `gateBudget.ts`). The publisher agent of
  the requirement is called the **cleaner** in code and «Очистити для
  поширення» / "Clean for sharing" in the interface.
- "Shared memory" names the cross-engine lookup (`swarm-role-memory.md` K8).

## 2. Constraints this design keeps

- **C1. The SQLite store stays the working memory.** Delivery, selection,
  the curator, privacy revisions and frozen blocks all read it. The profile is
  a projection of it and a way to move changes.
- **C2. A rule that leaves the machine leaves by the owner's act.** Agents
  cannot start a push of the profile or a publication.
- **C3. Private stays private.** No step turns the private repository public;
  every push to a remote that the forge reports as public is refused.
- **C4. No project key, repository name, path, host, account or `why` line
  reaches a copy made for another person.** (`memory-profile.md` §7.4;
  `swarm-role-memory.md` K5.)
- **C5. Every apply is reversible** at three sizes: one rule (versions and
  restore), one sync (Undo), the whole profile (restore to a commit).
- **C6. Work per sync scales with what changed.** Idle syncs read no scope.
  Git runs in a child process under a deadline, off the Viewer's main loop.
- **C7. Folder keys and project succession resolve through the existing
  aliases and the transfer's folder mapping.** No second naming scheme.
- **C8. Old releases ignore what they do not know.** New rows live in a new
  collection. Existing types gain one value each: `profile` for a scope
  history entry's `by` (`roleTypes.ts:185`), for a rule's left reason
  (`RuleLeftReason`, `roleTypes.ts:39`) and for a revision's `by`
  (`RuleRevision`, `roleTypes.ts:41-42`). No read path validates these
  values against a list; the view only branches on `curator` and `agent`
  (`src/lib/memory/roleViewSource.ts:432-433`). An older release therefore
  keeps loading such rows, and its version list shows an untranslated label
  for them (`src/components/roleMemory/LearnedRules.tsx:279`).

## 3. Storage and merge: options

Four ways to carry a profile in git, or without it:

**A. A repository of rule files, merged by Delegatus rule by rule
(recommended).** One Markdown file per active rule, in a directory per level.
Git stores the tree, the history and the transport. Delegatus never asks git
to merge text: it reads three trees (the last commit this machine agreed with,
its own projection, and the remote head) and merges by rule id (§5.2).

**B. A repository holding one bundle file.** Commit the install transfer's
bundle, or §7.1's single JSON, on each sync. It reuses export code, but every
change rewrites one large file, git diffs show nothing a person can read, two
machines' commits always conflict, and history per rule is lost.

**C. Live sync over the machines' link, without git.** A new peer scope such
as `memory:sync` would push rule deltas between linked installs, like board
sync. It reuses the link, but it keeps no history outside the two stores,
cannot hand a profile to another person, needs a new write capability on the
peer protocol, and contradicts decision 1.

**D. Git as the source of truth.** Agents and the curator would read and
write files. It would replace a store that carries transactions, privacy
revisions, the delivery ledger and frozen blocks, which C1 keeps.

| | A. Rule files, rule-level merge | B. One bundle file | C. Link sync | D. Git is the store |
| --- | --- | --- | --- | --- |
| History per rule, readable | Yes, `git log` per file | No | No | Yes |
| Two machines editing at once | Merged by id; only true conflicts reach a person | Every concurrent sync conflicts | Merged, no history | Text conflicts in files |
| Hand to another person | Clone, bundle file, or a cleaned copy | File only | No | Yes |
| Change to existing stores | One history `by` value, one new collection | Same | New peer scope and routes | Rewrite of the store |
| Rollback | Undo per sync, restore per commit | Restore whole file | None beyond rule versions | Git revert |
| Matches the confirmed decisions | Yes | Partly (history unusable) | No (1) | Yes, at the cost of C1 |

**Recommendation: A.** It is the only option that keeps the store (C1),
gives readable history, and lets two machines change rules at the same time
without text conflicts. The rule-level merge is a pure function over three
small maps (596 active rules here), so it is cheap to test case by case.

Within A, two layouts were weighed. One file per level with one line per rule
reads like `CLAUDE.md`, but two machines adding rules to the same level
always touch the same file end. One file per rule never collides on adds, and
a deleted file is a clean signal that the rule left. The design takes one
file per rule and gives people the readable view in the Delegatus window.

## 4. The profile repository

### 4.1 Layout

```
profile.json
machine/
  r_<id>.md
roles/<role>/all-projects/
  r_<id>.md
roles/<role>/projects/<project-key>/
  r_<id>.md
projects/<project-key>/
  r_<id>.md
```

- `<role>` is a shipped, memory-eligible role id (clean roles hold no rules).
- `<project-key>` is the durable key, `repo-<32 hex>` or `dir-<32 hex>`
  (`src/lib/transfer/projectKeys.ts:9`). Folder names never use display
  names, so a project rename moves nothing.
- Only active rules have files. A rule that leaves the active list (archived,
  merged, deleted) leaves the tree; git history keeps every earlier text.
- No other files. The readable view is the Delegatus window; a generated
  index would conflict on every change.

### 4.2 A rule file

```markdown
---
id: r_0123456789abcdef
why: Synthetic reason line for this example.
---
Synthetic example rule, one line of at most 300 characters.
```

- The level, role and project come from the path. Moving a rule to another
  level is a rename in git, and the rule keeps its id.
- Only fields that both machines agree on are stored. Timestamps, source,
  curation marks, hints and the order in the scope stay in each machine's
  store; git records when each file changed.
- The parser is strict: unknown keys, a multi-line rule, a rule over 300 code
  points or a `why` over 160 make the file invalid, and an invalid file
  blocks that sync with its path named.

### 4.3 `profile.json`

```json
{
  "format": "delegatus.memory-profile",
  "version": 2,
  "name": "Synthetic profile",
  "visibility": "private",
  "language": "uk",
  "projects": { "repo-0000…": { "name": "example-repo", "kind": "repo" } }
}
```

`version` 1 is `memory-profile.md` §7.1's single file, which was never built;
the repository format is version 2. `projects` maps keys to display names so
the window can label them; it exists only in private profiles.

### 4.4 What a private profile holds, and what it never holds

| Included | Never included |
| --- | --- |
| Active rules of the four local levels, with id, text and `why` | Swarm rules (`swarm:<role>`, shipped text) |
| Project keys and display names | Personal `member:` scopes, when they exist (`team-memory-and-workspaces.md` §4) |
| | Rules with a privacy hint, until the owner reads and ticks each one (`memory-profile.md` §7.3 item 1) |
| | Rules on this machine's exclusion list (§5.8) |
| | Sources, conversation, pipeline and stage ids, lesson requests, curator records, the delivery ledger, summaries |

The private profile keeps `why` lines and project keys because both machines
belong to the same owner and the curator needs the reasons. A copy for
another person goes through the cleaner (§8), which drops both.

### 4.5 Project keys across machines

- A repository key is a hash of the canonical origin remote
  (`src/lib/projects/identity.ts:163-173`), so the same clone on both machines
  has the same key. 364 of this machine's 596 active rules are bound to such
  keys.
- On apply, each incoming key is resolved through this machine's aliases
  (`canonicalProject`, `src/lib/projects/aliases.ts`), so a machine still
  holding an older key for the same repository files the rule under its
  current key. Export writes it back under the tree's key (§5.2.1).
- A folder key is a hash of the path. When the other machine has no folder
  at that path, the merge lists the key under "Waiting for a folder" with the
  transfer's mapping control (`install-memory-transfer.md` §2.3,
  `projectKeys.ts`). Until mapped, those rules stay in the profile untouched
  and are not applied here. A mapping is stored on this machine's binding,
  and export maps the local folder key back to the profile's key (§5.2.1),
  so the tree path never changes because of a mapping.

### 4.6 Where the repository lives and who writes it

- A **bare** repository at `statePath("profiles/<profile-id>.git")`, resolved
  by the existing state resolver, so tests and captures stay isolated and the
  ownership rules of `stateOwnership.ts` apply. Only the Viewer writes it.
- Delegatus builds trees with git plumbing (`hash-object`, `mktree`,
  `commit-tree`) and moves the branch with a compare-and-swap
  `update-ref <ref> <new> <old>`. No working files exist, so a crash leaves
  either the old or the new commit.
- Commits use the controller identity, a fixed name with a reserved
  no-reply address (`src/lib/git/controllerCommitIdentity.ts:4-12`). The
  commit message names the machine's install label, which stays inside the
  private repository.
- Fetch and push run through the same git executable and credentials as the
  pipeline publisher's push (`src/lib/pipelines/git.ts:2857`), in a child
  process with a 60-second deadline, and are recorded with their origin.

### 4.7 The binding on each machine

One row per install in a new collection, `memory_profile_sync`, in
`state.sqlite`:

```ts
interface ProfileBinding {
  profileId: string;
  name: string;
  storage: { kind: "local" } | { kind: "remote"; url: string; visibility: "private-verified" | "owner-confirmed" };
  base: string | null;            // last commit this store agrees with: the fetched head after apply, the pushed commit after push
  excluded: string[];             // rule ids never shared from or to this machine
  heldBack: string[];             // hinted rules the owner has not ticked
  folderMap: Record<string, string>;
  autoApply: boolean;             // false until this machine reviewed its first incoming change
  lastSync: { at: string; outcome: "synced" | "conflicts" | "failed"; detail?: string } | null;
}
```

Sync records (§5.6) and open conflicts live in the same collection, so an
apply commits rules, history and its record in one transaction, as the
install transfer's apply does (`install-memory-transfer.md` §4.7 step 5).
v1 binds one profile per install.

## 5. Sync: export, merge, apply

### 5.1 When a sync runs

- After a curator pass completes, after the rule store's revision has been
  quiet for 10 minutes, every 30 minutes for incoming changes, and on «Sync
  now». At most one sync runs at a time, and at most one starts per 10
  minutes unless the owner presses the button. With this machine's 7-day rate
  that is at most a few dozen commits a day.
- A sync first compares the store's collection revision with the one it last
  exported. Unchanged and no new remote head means it ends without reading a
  scope (C6). Otherwise it reads only scopes whose row revision moved.

### 5.2 The three-way merge

Inputs, all keyed by rule id:

- **Base**: the tree at `base`, the last commit this store agrees with
  (§5.4);
- **Here**: this machine's projection, the active rules of the exportable
  scopes, each written under the project key the tree already uses for it
  (§5.2.1);
- **Remote**: the tree at the fetched remote head (for a local-only profile,
  Remote = Base).

**Pinned ids.** Three kinds of id are pinned on this machine: ids on the
exclusion list, ids on the held-back list, and ids with an **open conflict**
(§5.5). For a pinned id the planner takes Here to be Remote's copy (absent
when Remote lacks it), so the row always ends as "keep the remote's copy in
the tree, change nothing in this store". The tree keeps the remote's copy and
the store keeps its own, so marking a rule never deletes it elsewhere, and a
waiting conflict never resolves itself on a later sync. Ids under a folder key
that is not mapped here are carried from Remote unchanged.

An open conflict stays pinned until the owner resolves it; only that choice
removes it from the conflict list (§5.5). While it waits, a later sync only
refreshes the two sides it shows: a new remote text, or a remote deletion,
replaces the remote side, and a new local text replaces the local side.

| Base | Here | Remote | Result in the tree | Change to this store |
| --- | --- | --- | --- | --- |
| absent | present | absent | add this machine's rule | none |
| absent | absent | present | add the remote's rule | add the rule (after the duplicate check, §5.3) |
| absent | present | present, same text and level | keep | none |
| absent | present | present, different | conflict | waits for a choice |
| X | X | Y | Y | rewrite as a new version, or move level |
| X | Y | X | Y | none |
| X | Y | Y | Y | none |
| X | Y | Z | conflict (text or level) | waits for a choice |
| X | absent | X | delete | none |
| X | X | absent | delete | archive here, reason `profile` |
| X | absent | Y | conflict (removed here, changed there) | waits for a choice |
| X | Y | absent | conflict (changed here, removed there) | waits for a choice |
| X | absent | absent | delete | none |

"Same" compares the text with the store's own duplicate test (`sameRule`,
`src/lib/memory/roleConsolidate.ts:34-36`), the `why` exactly, and the level
path. A difference in `why` alone never raises a conflict: the side that
changed it wins, and when both changed it the remote's wins, because the rule
text is unchanged.

#### 5.2.1 Project keys in the projection

The level path names a project key (§4.1), and a machine may file the same
project under another key: a folder mapped through `folderMap` (§4.5), or an
older repository key resolved through this machine's aliases on apply. If
the projection wrote the local key, every sync would show such a rule as a
level move, and the other machine would either move it back or stop receiving
its edits. So the projection maps keys back before the merge:

- For an id already in Base, Here keeps Base's project key whenever that key
  resolves on this machine, through `folderMap` or `canonicalProject`, to the
  key the rule is stored under here. Only a real level change alters the
  path.
- For a rule new to the tree, a local key that is the target of a
  `folderMap` entry is written as that entry's source key; any other key is
  written as stored.

Planner case: a rule under a mapped folder key, edited on this machine,
reaches the tree under the same path with the new text, and three idle syncs
in a row change nothing on either machine.

### 5.3 Duplicates and level conflicts

- **Same text, same level, different ids** (the same lesson learned on both
  machines): the id already in the tree wins; the local rule is merged into
  it with the existing duplicate merge (state `merged`, `mergedInto`), so the
  other machine never sees the second id.
- **Same text, different levels**: a level conflict. The review offers both
  levels and preselects nothing. The text says what each choice means in
  readers ("every builder in every project" against "every agent on every
  machine of this profile").
- **Near duplicates** with different words are left to the curator, whose
  duplicate check already merges them. After the first convergence, scopes
  can sit above their 15 000-point target until the next pass
  (`roleTypes.ts:10-11`); a start stays bounded by the existing block ceiling.

### 5.4 Apply into the store

- One transaction on `state.sqlite`: rule rows, scope rows, one history entry
  per touched scope with `by: "profile"` and the pass id of this sync, its
  `prior` snapshots and `created` ids (the shape curator passes write), and
  the sync record.
- New rules arrive in the never-curated segment of their scope, so the next
  curator pass reads them first; this is what the transfer does for machine
  rules (`src/lib/transfer/roleMemory.ts:11-23`). A rewrite of a rule that was
  curated here keeps its place.
- A rewrite goes through `versionedRule` (`roleStore.ts:317-328`), so this
  machine's earlier text stays as a version that «Повернути» restores.
- After commit, the known-values file is rewritten
  (`refreshLessonKnownValues`, `roleStore.ts:1053`), so the publication gate
  refuses every newly arrived text at once.
- A running attempt keeps its frozen block: moves, rewrites and archives keep
  the first start's content, and only an explicit withdrawal or the loss of
  the exact stored text changes it (`src/lib/memory/roleSelection.ts:88-90`).
- A curator pass that read a scope before the sync changed it is refused at
  commit and reads the scope again (`CURATE_STALE`,
  `curation/apply.ts:150`), as it already is when a lesson arrives
  mid-pass.
- The same transaction moves the binding's `base` to the fetched remote head
  whose changes it applied. From then on the store agrees with that head on
  every id except this machine's own unpushed changes and pinned ids (§5.2),
  which is exactly what Base must mean.
- Then the merged tree is committed with the remote head as its parent and
  pushed. A rejected push (the remote moved) fetches again and re-merges with
  Base = the previously fetched head, now `base`, so a rule the remote added
  and then deleted between the two fetches is archived here and stays out of
  the tree, and changes already applied raise no conflict. A successful push
  moves `base` to the pushed commit. A crash between apply and push leaves
  `base` at the fetched head, and the next sync starts from there.

### 5.5 Conflicts after the first merge

Clean changes apply on their own once this machine has reviewed one incoming
change (`autoApply`). A conflicting rule waits in the conflict list; every
other change in the same sync still applies. The waiting rule keeps this
machine's text locally and the remote's text in the tree until the owner
chooses, and its id is pinned (§5.2) for as long as it waits, so no later
sync on this machine or any other picks a side. The window's profile row
shows a dot with the count.

The owner's choice is the only thing that ends the wait, and it is applied
as a local change in one transaction with the conflict's removal from the
list:

- «Залишити цей»: the store keeps its text, the pin is lifted, and the next
  export writes this text over the remote's (Base = remote copy, Here = this
  text), so the other machines receive it as an ordinary change.
- «Взяти з {machine}»: the store is rewritten to the remote's text through
  `versionedRule`, so this machine's text stays a restorable version; the
  tree already holds it, and no other machine changes.
- «Залишити обидва»: the local text gets a new id and is exported as a new
  rule; the remote's id is added here.
- Removed on one side and changed on the other: «Залишити» keeps the rule on
  both sides, «Видалити» removes it on both.

Without that pin, the record of the conflict would be lost on the next sync:
after the push `base` holds the remote's text, so Base = remote, Here = local,
Remote = remote would read as a local edit and push this machine's text to
every other machine without a choice.

Both machines run their own curator over the same shared scopes (this
machine claimed 134 passes in 7 days, §1.6), so two curators rewriting one
rule between syncs would otherwise reach the owner as a steady stream of
text conflicts. After the first merge, a text conflict whose local side was
worded by this machine's curator (`wordingRevision.by: "curator"`,
`roleTypes.ts:152-153`) resolves to the remote's text, and this machine's
wording is stored as an earlier version that «Повернути» restores. The sync
record lists such rules under «Вирішено автоматично». A conflict whose local
side came from an agent's lesson, a correction or the owner's revert always
waits for the owner. The first convergence resolves nothing automatically
(decision 2).

### 5.6 Rollback

| Size | How | Reaches the other machines |
| --- | --- | --- |
| One rule | Existing version list and «Повернути» (`revertRule`), restore of an archived rule (`restoreRule`) | Yes, at the next sync, as a local change |
| One later sync | «Undo» on the sync record. It reverses that sync's history entries, skipping any rule a later writer changed, the way `revertCuratorPass` does (`curation/apply.ts:407`), and lists what it skipped | Yes: the undone state is pushed at once as its own commit, marked as an Undo, and every other machine reviews it (below) |
| The join | «Скасувати приєднання» on the join's record: the un-join described below | Only the join's own contribution is withdrawn from the tree; the other machines review it |
| The profile | «Restore to here» on a commit in the history list. Delegatus makes a new commit whose tree equals the chosen one and shows the merge review before applying it. History is never rewritten and nothing is force-pushed | Yes; the commit is marked as a restore, and every other machine reviews it |

Undo and restore reach the other machines because the requirement asks for
one memory. The confirmation says so in one sentence.

**Undoing the join is an un-join.** Reversing the join's history entries on
machine B and exporting the result would archive on B every rule that came
from A, export each as a deletion, and archive A's own pre-merge rules on A.
So the join's Undo does three things instead:

1. It reverses the join's history entries on B, which restores B's prior
   store exactly (B's own rules return from `merged` and from rewritten
   versions, A's rules leave), skipping and listing any rule a later writer
   changed.
2. It removes B's binding, so nothing from that reversal is ever exported:
   B never exports a deletion of a rule it received in the join.
3. It pushes one commit, marked as an Undo, that withdraws only what the join
   commit brought: the planner runs with Base = the join commit's tree,
   Here = its parent's tree (A's tree when B joined) and Remote = the current
   remote head. An id the join added and nobody changed since leaves the
   tree; an id the join changed (a conflict B resolved for its own text, a
   level B chose) returns to its parent's copy; an id changed after the join
   is kept and listed. This planner run raises no conflict.

On A, if A had not synced the join yet, its next sync changes nothing. If it
had, the review shows B's rules leaving and A's own texts and levels coming
back, so after it applies, A's active set equals its pre-join set. A rewrite
returns through `versionedRule`, so the joined wording stays a version.

**Undo and restore always open a review on the receiving machine.** Undo and
restore commits carry a trailer with the sync id they reverse. When any
commit between `base` and the fetched head carries one, that sync becomes a
review whatever `autoApply` says. The review lists first, with nothing
preselected, every rule that this machine wrote itself (an `added` entry here
whose `by` is not `profile`, `roleTypes.ts:177-200`) and that the incoming
change would archive. Each is a choice between «Вилучити» and «Залишити»;
keeping one re-exports it as this machine's change. Rewrites are listed with
the other changes, because each keeps this machine's text as a version. A
machine's own rules therefore leave its active memory after another machine's
Undo only by the owner's choice on that machine. In the un-join above, A's
own rules are only rewritten back, so its review has no such row.

### 5.7 Replace

"Replace this machine's rules with the profile" is the merge with every
conflict resolved for the profile and every local-only rule archived with
reason `profile`. It shows the same review and has the same Undo. The
operator named it as an alternative to merge; decision 2 makes merge the
recommended first convergence.

### 5.8 Rules that stay on one machine

Some machine rules describe one computer's hardware or software. In a shared
profile the machine level means "every agent on every machine of this
profile". Each rule row in the merge review and in the rules window gets
«Лише на цій машині» / "Only on this machine", which adds the id to this
machine's exclusion list: it is neither exported from here nor changed here by
incoming edits. No heuristic classifies rules; the owner decides per rule
while reviewing, and the cleaner (§8) handles levels for other people.

Marking a rule that is already in the profile keeps it in the tree, so it
stays active on every machine that already received it. The mark's
confirmation says so in one sentence and offers «Також прибрати з профілю»,
which exports the rule's deletion once (the other machines archive it with
reason `profile`) and then pins it here; this machine keeps it active.

### 5.9 Export and import as a file

- **Save profile to a file**: a `git bundle` of the profile repository with
  its history, written by the browser to the owner's disk. The screen says
  it holds `why` lines and every level and is meant for the owner's own
  machines; for another person the screen offers «Очистити для поширення».
- **Import from a file**: the bundle becomes a remote of a fresh binding and
  the join flow (§6) runs, dry run and review included. A machine without a
  shared remote can converge this way by carrying a file both ways.

## 6. First convergence of two machines (migration)

1. **Machine A: create the profile.** Its exportable active rules become the
   first commit (with a remote: pushed). Hinted rules are held back and listed.
2. **Machine B: join.** B fetches, computes the merge with an empty base, and
   opens the review: conflicts first, then rules added from A by level,
   duplicates merged automatically, folder keys waiting for a mapping. The
   owner resolves each conflict, may mark rules "Only on this machine", and
   applies. One sync record holds the Undo, which is the un-join of §5.6.
  B commits the union and pushes.
3. **Machine A: next sync.** A's first incoming change is shown as a review
   too (A has not reviewed one yet), usually with no conflicts because B
   resolved them. A applies; both machines now hold the same active set.
4. **From then on**, clean changes flow both ways (§5.5).

Notes for the operator's two machines:

- If one machine was set up from the other's install transfer bundle, many
  ids are shared; same id and same text count as equal, same id and different
  text as a text conflict.
- A machine whose memory source is the engines' own memory can join, and the
  panel says that rules are not delivered to agents until the switch is set
  to Delegatus memory (`roleTypes.ts:308-316`, `pausedBy`).
- Engine memory files on either machine are untouched. Notes added there
  after the switch reach the profile only through the existing engine import.

## 7. Storage choice and privacy

### 7.1 Where a profile is stored

| Choice | What Delegatus checks |
| --- | --- |
| This machine only (preselected) | Nothing leaves. History and file export work; no sync |
| A git remote the owner can push to (SSH or HTTPS) | The remote is empty or holds a `delegatus.memory-profile` repository, and it passes the visibility check below before the first push and before every push after that |

The visibility check has two parts, and either one stops pushing with
«Репозиторій публічний — синхронізацію зупинено»:

1. **Can a stranger read it?** Delegatus runs `git ls-remote` against the
   final transfer URL with every credential disabled (no credential
   helper, no prompt, no SSH key). Success means anyone can read the
   repository. Probe, fetch and push share one Git directory and transport
   environment for the entire sync, including TLS trust, proxy bypass and DNS
   search settings. The anonymous read removes credential variables and Git
   credential settings. The Git children share a temporary home so the anonymous
   read cannot pick up implicit HTTP credentials. Configured Git helpers run
   with their original credential home. The proxy
   must be a plain HTTP or HTTPS endpoint without embedded credentials.
   Other proxy settings, TLS failures and unrecognized transport errors stop
   sync with `visibility_unknown`.
   An access challenge, forbidden response or hidden repository proceeds
   to the second check.
2. **Does the forge say it is private?** For a GitHub remote, the
   authenticated repository read must answer `private: true`. For another
   host, where no such answer exists, the owner confirms once that they
   control who reads it; the confirmation is recorded with its time.

Before contacting the remote, Delegatus resolves Git's fetch and push URLs
and the wrapper's App rewrite. A rewrite to a different repository stops sync
with `remote_rewritten`. An SSH binding rewritten to the App's HTTPS URL uses
that URL for the visibility check, fetch and push. If the final URL still uses
SSH, sync stops with `visibility_unknown` before any network read or write.
Binding a forge alias or single-label host returns
`remote_host_alias` or `remote_host_requires_domain`. Previously saved
bindings report the same reason on sync and the owner can replace them.

Observed read-only on 2026-12-01 at 12:48 UTC from this machine's existing
GitHub credential: the authenticated repository read answered
`{"private": false, "visibility": "public"}` for a public repository and
`{"private": true, "visibility": "private"}` for a private one; the
credential-free `ls-remote` exited 0 for the public repository and 128 for
the private one and for a name that does not exist. A failed probe alone
proves nothing (the host may not serve HTTPS), which is why part 2 is still
required.

Choosing a remote is the owner's explicit act; the storage choice starts on
"This machine only". The owner creates the empty repository on the forge;
Delegatus does not create repositories in v1 (Deferred, §15).

### 7.2 Why "switch to public" never flips the private repository

The requirement asks that privacy can switch back and forth. Read literally,
as changing the visibility of the profile's own repository, that is unsafe:
the repository's history holds every earlier text and every `why` line, and a
visibility flip publishes all of it at once, including what a cleaning pass
would have removed. Copies and caches can keep it after a flip back.

So the switch works on a separate repository:

- **To public**: run the cleaner (§8) and publish its approved tree to a
  public repository whose history starts at that tree and only ever receives
  approved commits.
- **Back to private**: «Stop publishing». Delegatus stops updating the public
  repository and tells the owner that published copies may persist; deleting
  or archiving it is the owner's act on the forge.

The private repository is private in both states (C3).

### 7.3 Who may act

- Profile routes (create, join, sync now, resolve, undo, restore, export,
  import, clean, publish) use the owner gate of the keys page
  (`src/lib/keys/access.ts:34-49`): same origin, a Delegatus page, no agent
  spawn capability, and the owner on a team installation.
  `requireOperatorAuthority` alone is not enough, because it admits the MCP
  backend's service claim (`src/lib/agent/operatorAuthority.ts:147-149`).
- No MCP tool can push, publish or approve. An agent's answer on a form is
  never consent to publish.
- Background syncs act on the owner's earlier setup of the binding. A
  publication always needs a fresh approval of the exact tree (§8.6).

## 8. The cleaner (the publisher agent)

### 8.1 Input

The owner picks levels; defaults follow `memory-profile.md` §7.2: machine and
roles on every project ticked, roles in one project and the project level
unticked with the reason "these are about this repository". The owner picks a
target: a file to hand to a person, or a public repository. The source is
the current private profile tree.

### 8.2 Checks before the model

Each selected rule goes through `memory-profile.md` §7.3's pass: hinted
rules stay out; the publication gate's detectors with this machine's
known-value fingerprints; and a check that no project key, repository name,
remote or project display name of this install appears. A rule caught here is
listed with its reason and never reaches the model.

### 8.3 The model pass

A headless Claude Code run with no tools, MCP servers or custom hooks, the
way profile summaries run (`src/lib/memory/profileModel.ts:3`, `:31`). Rules
are passed as numbered data; the server owns the number-to-rule map. For each
rule it returns one disposition with a short reason:

- **keep**: the text already holds for any person and repository;
- **rewrite**: the same practice in general words, with names, paths, hosts,
  accounts, tool versions and project facts removed;
- **move**: to the level whose readers all act on it, using the curator's
  level rule (`curation/brief.ts:13`). In a public profile only two levels
  exist, machine and role on every project. The operator's example: a shell or
  OS command written under the builder role moves to machine; a builder rule
  that holds only for this repository's build is dropped from the copy and
  stays in the private profile;
- **drop**: project-specific, about one task, about a named person or their
  preferences, unclear, or a duplicate of another kept rule.

### 8.4 Checks on the model's output

The answer is untrusted. Each output rule must pass:

- the swarm pack's text validator (`src/lib/memory/swarmPack.ts:18-37`):
  one line, at most 300 code points, no static sensitive class, no email,
  role id shipped and memory-eligible; the language check accepts the
  profile's own `language`;
- no project key pattern (`projectKeys.ts:9`) and no home path
  (`roleProblems.ts:21`);
- `assertGenericRule(text, level)` with the rule's target level, `machine`
  or `role` (`roleProblems.ts:14-31`): it refuses a concrete file, a home
  path or a defect statement, and a machine rule that speaks of "this
  project", so a rule the model moved to the machine level is judged at that
  level;
- the publication gate, run on the written files in scratch with
  `--require-known-values --paths`, whose known values are this machine's
  fingerprints, supplemented by profile-specific checks on the serialized files.
  An unchanged source text is permitted only in its own rule body. A second
  copy elsewhere, a stored reason, a project key or an install's repository
  name (including a short one) is refused.

A refused rule is removed and listed. The gate runs again on what remains
until it passes or nothing remains.

### 8.5 The public copy's contents

`profile.json` with `visibility: "public"`, no `projects` map, a `license`
the owner picks, and the published month. Rule files under `machine/` and
`roles/<role>/all-projects/` only, with ids content-addressed from level and
text as swarm ids are (`swarmPack.ts:15`), and no `why`.

### 8.6 Diff and approval

The diff screen (§10.4) shows each rule's private text, its public text,
level before and after, and the disposition in words. The owner can drop any
row. «Опублікувати N правил» sends the hash of the exact tree shown; the
publish route recomputes it and refuses a mismatch with "the copy changed
since you reviewed it; clean again".

### 8.7 Output and updates

- **File**: a bundle of the public copy, written by the browser.
- **Public repository**: a URL different from the private profile's remote
  (the route compares canonical remotes and refuses the same one). The
  forge must confirm public visibility and repository
  identity at review and immediately before the push. GitHub uses its
  repository API. Other hosts must supply a GitLab-compatible project
  response with the matching namespace and HTTPS clone URL. Missing evidence
  stops publication. SSH-style inputs resolve to the verified HTTPS URL.
  Publication uses HTTPS write credentials and disables Git redirects. The
  commit uses the controller identity, a fixed message with no install label, machine name or project name, and
  author and committer dates in UTC (`+0000`), so the timestamp does not
  reveal the owner's time zone.
- **Update**: a later cleaning run is diffed against the last published tree,
  so the owner reviews only changes.

The owner page uses `/api/memory-profile/publication`. GET returns the
available licenses, default levels, current review and publication receipts.
POST with `action: "clean"` takes the license, a file or repository target
and optional levels (`machine`, `globalRole`, `projectRole`, `project`).
The response includes the review identifier, tree hash, manifest, row
dispositions and changes since publication to that target. POST with
`action: "drop"` takes the review identifier, hash and private row ids and
returns the updated review. POST with `action: "publish"` takes the review
identifier and hash from that response. Success returns the file bundle or
the repository commit and consumes the approval. A stale approval returns
HTTP 409 with `clean_again`. POST with `action: "stop"` discards the review
and records the stop. Earlier public copies remain accessible.

## 9. The public catalog: minimum contract (later phase)

Nothing here is built in v1. The contract keeps v1 from blocking it:

- **Pattern.** A public profile is a repository with `profile.json`
  (`format: "delegatus.memory-profile"`, `visibility: "public"`) at its root,
  the layout of §8.5, and the forge topic `delegatus-memory-profile`.
  Recommended name: `delegatus-memory-<slug>`. A fork is another profile.
- **Browse and search.** The forge's repository search by topic, sorted by
  stars, lists profiles; Delegatus reads `profile.json` and the rule files of
  a chosen repository for its rule browser with search.
- **Stars** are the forge's stars. No Delegatus-run server, store or account.
- **Pull.** Two ways, chosen when the catalog is designed: use as a read-only
  pack (a scope like `swarm:<role>`, synthetic rows, content-addressed ids,
  frozen re-render by id and hash, as `swarmPack.ts:42-49` and
  `frozenSwarmRule` do), or copy into one's own memory as uncurated lessons
  through the curator's import path. Either way, ids that name one text keep
  delivery measurement (`applied`/`misled`) working.
- **One parser.** The public format is a strict subset of the private one, so
  the same reader validates both.

## 10. Screens

The prototype stage draws these four screens inside the existing memory
window («Профіль пам’яті · {project}», levels on the left and rules on the
right per the S7 brief). Each opens as a page over the window's body: a back
row, one title, one explanation, then the content, with the primary action
pinned at the foot. Every screen exists in Ukrainian and English, light and
dark, at desktop and phone widths, with invented rules. Statuses use a small
dot with a short popover; each screen has one primary action.

### 10.1 Profile panel: storage and privacy

Where: a profile row in the window's header line, «Профіль: {name} · Приватний»
with a status dot; it opens the panel. Contents: name; storage (this machine
only, or the remote with its checked visibility); machines that synced, with
their last sync; «Синхронізувати» (primary; a profile kept on this machine has
no sync, so it reads «Записати зміни»); history (commit time, machine,
counts, «Відновити до цього»); the rules that stay on this machine, in a row
named «Не синхронізуються»; the automatic
apply switch; the public copy (not published, or published with its link,
last update, «Оновити», «Зупинити публікацію»).

| State | Defining visible text |
| --- | --- |
| No profile | «Профілю ще немає» with «Створити з цієї машини», «Приєднатися», «Імпортувати з файлу» |
| Choose storage | «Де зберігати профіль?» with «Ця машина» (selected) and «Git-репозиторій» with its address field |
| Checking the remote | «Перевіряю, чи сторонні не можуть читати репозиторій…» |
| Another host | «Цей сервер не повідомляє, хто читає репозиторій» with «Лише я керую доступом» to confirm |
| Creating | «Записую перший коміт…» with the rule count |
| Local only | «Зберігається на цій машині» and the commit count |
| Synced | «Синхронізовано {time}» |
| Syncing | «Синхронізую…» |
| Incoming changes to review | «Нові зміни з іншої машини: {n}» with «Переглянути» |
| Conflicts waiting | «Конфлікти: {n}» with «Вирішити» |
| Remote reported public | «Репозиторій публічний — синхронізацію зупинено» |
| Remote unreachable or refused | «Не вдалося з’єднатися з репозиторієм» with the git error class |
| Rules not delivered | «Правила зараз не надходять агентам: увімкнено пам’ять рушіїв» (or the kill switch) |
| Not the owner | «Профілем керує власник встановлення» (read-only) |

### 10.2 Export and import

Export: «Зберегти профіль у файл» with the note that the file holds reasons
and every level and is for the owner's own machines, and a link to «Очистити
для поширення». Import: from a file or a remote URL, then a dry-run summary
(new, same, duplicates merged, conflicts, waiting for a folder, held back;
zeros left out), whose «За рівнями» page shows one row per level with that
level's counts, and «Далі: перегляд».

| State | Defining visible text |
| --- | --- |
| Choose source | «Файл» / «Git-репозиторій» with its «Адреса репозиторію» field |
| Reading | «Читаю профіль…» |
| Invalid | «Це не профіль Delegatus» or the invalid file path |
| Newer format | «Потрібна новіша версія Delegatus» |
| Dry run | The six totals; «За рівнями» opens one row per level with its counts |
| Folder mapping | «Чекають на папку: {n}» with a folder picker per project, named by its display name; the folder key is not shown |
| Exported | «Файл збережено» with its size |

### 10.3 Machine merge review with rollback

Title: «Злиття з {machine}»; each section's count stands after its name.
Sections in order: conflicts (text conflicts side by side with «Залишити, як
на {this machine}» / «Взяти, як на {machine}» / «Залишити обидва», and under
«Інші варіанти» «Залишити, як на {this machine}, і не синхронізувати це
правило»; level conflicts as a radio choice between both levels in plain
readers; removed here and changed there, with «Залишити на обох машинах» /
«Видалити на обох машинах»), «Нові з {machine}» by level with a tick per rule
(an unticked rule reads «Не прийде на {this machine}», and the section's
value «Беруться: {n}» counts the rules this machine takes), duplicates merged
(collapsed), waiting for a folder. Replacing this machine's rules (§5.7) is
in the page's ⋯ menu: «Натомість замінити правила цієї машини».
Primary: «Застосувати злиття», enabled when every conflict has a choice.
The §5.8 mark reads «Не синхронізується» on the rule.

| State | Defining visible text |
| --- | --- |
| Computing | «Порівнюю правила…» |
| Nothing to merge | «Правила вже однакові» |
| Review | Section headings with counts |
| Applying | «Застосовую злиття…», «Замінюю правила цієї машини…» (§5.7) or «Застосовую скасування…» (incoming Undo) |
| Applied | «Злито: +{a}, змінено {c}, вибуло {r}» with «Скасувати синхронізацію», or «Скасувати приєднання» after a join |
| Undo done | «Злиття скасовано» |
| Join undone | «Приєднання скасовано: правила цієї машини відновлено» |
| Incoming Undo | «{machine} скасувала зміни», then «Записані на {this machine}» with «Залишити» / «Вилучити» for each rule, nothing preselected, and «Застосувати скасування» |
| Undo partial | «Скасовано, крім {n} правил, змінених пізніше» with their list |
| Stale | «Правила змінилися після перегляду» with «Порівняти знову» |
| Later sync record | «Вирішено автоматично: {n}» (curator wording replaced, §5.5), each with «Повернути формулювання {this machine}» |

### 10.4 Publisher diff and approval

Steps: choose levels and target; cleaning (checks, model, gate, each with its
dot); diff; publish. Each diff row: private text (shown only here), public
text, level before → after, disposition in words («Без змін», «Переписано»,
«Перенесено на рівень машини», «Вилучено: стосується лише цього проєкту»),
and the reason. Below: rules held back by checks, with reasons. Primary:
«Опублікувати {n} правил у {target}», where {target} is the repository's name
and the whole address stands beside the button.

| State | Defining visible text |
| --- | --- |
| Setup | Level checkboxes with defaults and the target choice |
| Cleaning | «Очищую правила…» with three rows, «Перевірки», «Агент» and «Гейт», each with its dot and state |
| Diff | The row list with counts per disposition |
| Nothing to publish | «Після очищення не лишилося правил» |
| Gate refused rows | «Відхилено перевіркою: {n}» with reasons |
| Target refused | «Це адреса приватного профілю» or «Репозиторій не публічний» |
| Stale | «Профіль змінився після очищення» with «Очистити знову» |
| Published | «Опубліковано {time}» with the link |
| Push failed | «Не вдалося опублікувати» with the git error class |
| Update | The diff against the last published copy, with «Опублікувати {n} змін у {target}» |

## 11. Relation to other work

- **Task 0b065623 (shared agent memory: research and design; postponed to
  2026-12-08, due 2026-12-10).** Read on the board: it studies how Claude
  Code and Codex keep memory and designs how Delegatus decides, for each
  prompt, which memories to add, uniting both engines' memory without
  contradicting how they work. Profiles change what the store holds and how
  it moves between machines; they add no selection rule and wait for nothing
  from it. Three touch points: after the first convergence a scope can
  exceed its target until curation, and the existing byte ceiling keeps each
  start bounded meanwhile; a rule changed by a sync under a running attempt
  keeps the frozen block's content; and delivery measurement (`applied`,
  `misled`) stays on each machine and is never written to a profile. Engine
  notes that task brings into the Delegatus store would reach a profile as
  ordinary rules. Profile rules are ordinary stored rows for that design.
- **Install transfer.** The bundle moves a whole install once; the profile
  keeps learned rules in step continuously. A future transfer may carry the
  profile binding; v1 does not.
- **Swarm.** Swarm rules stay shipped text and never enter a profile. A
  published profile could later feed the maintainers' pack pass as one more
  source.
- **Team memory.** Profiles are owner-only on a team install; personal scopes,
  once built, are never exported.

## 12. Validation of the confirmed decisions

| Decision | Verdict | Condition this design adds |
| --- | --- | --- |
| 1. Own git repository, private by default, pushed and pulled by Delegatus | Safe | Storage starts on "This machine only"; a remote passes the two-part visibility check before each push (§7.1); hinted rules held back; owner gate on every route; commits under the controller identity |
| 2. One shared profile; first convergence a reviewed merge with rollback | Safe | Machine rules for one computer need "Only on this machine" (§5.8); each machine reviews its first incoming change; a waiting conflict is pinned until the owner chooses (§5.2, §5.5); Undo reaches every machine, and every receiving machine reviews it; Undo of the join is an un-join that withdraws only the join's contribution (§5.6); after the first merge, conflicts made only by a curator resolve to the remote's text with the local wording kept as a version (§5.5) |
| 3. v1 private; catalog later | Safe | The public format is fixed now as a subset (§9) |
| 4. Cleaner with diff and explicit yes | Safe | Model output is rechecked by validators and the gate; approval binds to the tree hash; only the owner in a Delegatus page can approve |
| Requirement: switch privacy back and forth | **Unsafe if read as flipping the private repository's visibility** | Implemented as publish and stop publishing a separate public repository (§7.2) |
| Earlier design: `memory-profile.md` §7.4, "what never leaves the machine" | Narrowed by decisions 1 and 2 | §7.4 was written for a file handed to other people and still governs every such copy (§8). The owner's private profile does carry rule ids, `why` lines, project keys and earlier texts (in git history) to the remote the owner chose; one shared memory across machines cannot work without them |

## 13. What could not be confirmed

- **The second machine's store.** It was not read; no overlap between the two
  machines is measured here. The join's dry run measures it before any write,
  and nothing in the design depends on its size.
- **Git credentials for an arbitrary remote in each install kind.** The
  pipeline publisher already pushes from the Viewer's environment
  (`git.ts:2857`), but a profile remote on another host or account may need
  its own credential, and the authenticated forge read in §7.1 needs a GitHub
  credential the Viewer can use. S2 verifies both the Docker and the direct
  install.
- **Claude Code's own memory sync.** The binary names team and organisation
  memory sync (`agent-memory.md` §1.3). If it ships, it moves engine memory,
  which profiles leave alone.

Settled during this stage: the forge's visibility answer and the
credential-free probe (§7.1, observed 12:48 UTC), and the content and dates
of task 0b065623 (§11, read from the board).

## 14. Slices, with acceptance

Every slice runs its tests by explicit path with isolated HOME, XDG
directories, TMPDIR and `LLV_STATE_DIR`, uses no remote other than a local
bare repository or a port-0 fixture, and never touches live state. Rendered
evidence goes through the existing kanban board driver that already renders
this window (`memory-profile.md`, verification record).

**S1. The profile on one machine.** Format and parser, bare repository under
state, export of changed scopes, controller-identity commits, history list,
exclusion and held-back lists, owner-gated routes, panel states without a
remote, save to file.

- A round trip of a store shaped like §1.6 into the repository and back
  yields the same active ids, texts, `why` lines and levels.
- A hinted rule, a swarm rule and an excluded rule never appear in any tree.
- An idle sync reads no scope row (counted in the test).
- Every route refuses a request carrying an agent conversation, the MCP
  service claim, a cross-origin request and a team member who is not the owner.
- Commits carry the controller identity and nothing from the operator's git
  configuration.

The interface of S1 is `src/components/roleMemory/ProfilePages.tsx`, opened
from one row of the memory window and drawn as the prototype in
`prototypes/memory-profiles/`. Four things follow from having no remote yet:

- What a later slice brings stays in its place as a quiet row or a disabled
  button marked «Coming later»: a git repository, joining, importing, restoring
  to a commit, the public copy and the cleaner.
- «Stop syncing this rule» says what S1 does: the rule leaves the profile with
  the next recording, and earlier commits keep its text.
- «Add to the profile» on the held-back page records at once, so one press
  carries the ticked rules in.
- The panel offers «Record changes» only while there is something to record,
  and otherwise says when the last recording was.

The `memory profile kept on this machine` block of `kanbanBoard.browser.test.tsx`
renders every state at 390, 820 and 1440 in both languages and themes with the
readings of the prototype's VISUAL.md §5, then walks the pages over the real
routes and a real repository in an isolated state directory.

**S2. A remote.** Binding a remote, fetch and push in a child process under
a deadline, compare-and-swap ref updates, the two-part visibility check, sync
triggers, failure states.

- A fixture forge that reports the repository public stops the push before
  any byte is sent, and the panel shows the stopped state.
- A fixture remote that answers the credential-free `ls-remote` stops the
  push the same way, whatever the forge read says; a remote that refuses it
  still needs the forge answer or the owner's confirmation.
- An unreachable remote leaves the store and `base` unchanged.
- Two isolated installs pushing at once: one push is rejected, refetches,
  re-merges and lands; no commit is lost.
- A sync that hangs is stopped at its deadline and recorded.

**S3. Planner and apply.** The three-way planner with pinned ids and key
mapping, duplicates, level conflicts, apply in one transaction with `by:
"profile"` and the `base` move, sync records, the conflict queue and the
owner's resolution, curator-only conflict resolution.

- Each row of the §5.2 table is a test of the planner, and each pinned kind
  (excluded, held back, open conflict) is a test that the row keeps the
  remote's copy and changes nothing in the store.
- A conflict stays waiting across two later syncs with the remote's text
  unchanged in the tree; neither machine's store or tree changes in those
  syncs, and the owner's later choice is the only thing that changes either
  machine (each of the four choices of §5.5 is a case).
- After a rejected push, a rule the remote added and then deleted between the
  two fetches ends archived here and absent from the tree; a crash between
  apply and push followed by a sync gives the same tree.
- The §5.2.1 case: a rule under a mapped folder key and a rule under an older
  repository key keep their tree path across edits here and three idle syncs.
- After the first merge, a conflict whose local wording came from the
  curator resolves to the remote's text and keeps the local wording as a
  restorable version; the same conflict with an agent's wording waits; in
  the first merge both wait.
- The known-values file holds every arrived text after apply.
- A running attempt's frozen block is byte-identical after a sync rewrites a
  rule it holds.
- The suite also runs under the minimum macOS SQLite preload.
- Apply time for a store shaped like §1.6 is measured and reported.

**S4. Join and review.** The join with an empty base and its first review,
folder mapping in the review, "Only on this machine" with «Також прибрати з
профілю», each machine's first incoming review, import from a file.

- Two isolated installs with different stores converge (A creates, B joins,
  A syncs) to identical active sets; the same lesson learned on both sides
  ends as one rule.
- A rule marked "Only on this machine" after it was shared stays active on
  the other install; with «Також прибрати з профілю» it is archived there and
  stays active here.
- A join from a file bundle reaches the same active sets as a join through a
  remote.
- Rendered evidence of the review screen (§10.3).

**S5. Rollback.** Undo of a later sync, the un-join, restore to a commit,
replace, the Undo and restore trailer and the forced review on receiving
machines.

- Undo of a later sync restores the prior active set here exactly; a rule
  edited after the sync is skipped and listed; the other install opens a
  review even with `autoApply` on, and its own rules that the Undo would
  archive are listed first with nothing preselected.
- A creates, B joins, A syncs, B undoes the join, A syncs and applies its
  review (it opens even with A's `autoApply` on, and nothing on A changes
  before it is applied): A's active set equals its pre-join set, B's equals its pre-join
  set, and B has no binding. The same with B undoing before A syncs leaves A
  unchanged.
- Restore to a commit and replace show the review before any write, and their
  Undo restores the prior active set.

**S6. The cleaner and publication.** Level selection, pre-model checks, the
headless model pass, output validators, the gate on written files, the diff,
hash-bound approval, file and public-repository output, update diffs, stop
publishing.

- A model answer that plants a home path, an email, a project key, a
  repository name, another rule's text or a `why` line loses that row, and the
  row is listed with its reason; a control run with the same planted value in
  a second copy is refused by the gate.
- A rule the model moves to the machine level that still speaks of "this
  project" is refused with `LESSON_WRONG_LEVEL` and listed.
- Public commits carry the controller identity, no install label, machine or
  project name, and `+0000` dates.
- An approval whose hash differs from the current cleaned tree is refused.
- A target equal to the private remote is refused; a GitHub target the forge
  reports private is refused.
- No route or tool publishes without the owner's click.
- Rendered evidence of all four screens in both languages, both themes, at
  desktop and phone widths.

**Later phase: the catalog.** Topic search, list with stars, rule
browser with search, pull as a read-only pack or as a copy, per §9.

v1 is S1-S6: S1-S5 deliver the private profile of decision 3 (S3 and S4 the
merge, S5 its rollback), and S6 lets a cleaned copy be handed to someone or
published, which the screens list includes.

## 15. NOT in scope

- Prompt-time memory selection (task 0b065623).
- Claude Code and Codex memory files in profiles, or any write to them.
- The public catalog, its search, stars and pulling other people's profiles
  (contract only, §9).
- Changing the visibility of any repository, or deleting a repository.
- Any server run by Delegatus for profiles.
- Personal member scopes and company rules.
- Changes to the swarm pack.
- Live sync over linked installs.
- Choosing which machine's curator curates a shared scope; §5.5 resolves
  curator-only conflicts instead.

### Deferred — not currently justified

- **Creating the private repository on the forge for the owner.** One command
  away, but it needs forge write access the Viewer does not hold in every
  install kind; pasting the URL of an empty repository covers v1.
- **Profiles over the machines' link** for owners with no shared remote. The
  file bundle covers it.
- **Encrypting rule files on the remote.** The remote is private and the
  rules already reach model providers in prompts; no requirement asks for it.
- **Environment tags on public rules** (operating system, tools). Wait for the
  catalog.
- **Exempting published texts from the known-values file**, as swarm texts
  are. Without it an agent quoting a published rule is refused, which is safe.
- **A database backup before the first merge.** Undo and restore cover the
  merge; scheduled state backups remain the last resort.
- **More than one profile per install, and partial profiles** (one project
  only).
- **Generated readable index files in the repository.**
