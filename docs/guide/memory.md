# Learned rules and shared memory

Delegatus keeps two kinds of memory for agents. Learned rules are short
instructions that the stages of a pipeline leave for the next agents. Shared
memory lets Claude and Codex agents look up what either engine learned. This
page covers both; [Core concepts](concepts.md#learned-rules) gives the short
definition.

## Learned rules

After a stage reports, its agent checks the reply for `lessonRequest` or
`lessonAction`. The agent answers once with `leave_lesson` and checks the
receipt. A short storage delay retries just the affected write. If the request
could not be saved, the same live attempt can recover it from its accepted
report while recording the answer. For `store_busy` with `retry-same-key`,
retry the answer with its original `clientRequestId`. Leave the report intact.

An explicit `none` is a valid answer even after a fix, for example
when a suitable check was skipped. A missing answer remains visible as such.

### What an agent can leave

- **Rewrite a rule** it was given, by its id, with sharper or more general
  text. The rule keeps its id and level, and the earlier text is kept as a
  version that can be restored. Only the curator can promote a role rule
  to every project or rewrite it there.
- **Leave one new rule**, when that rule would change what an agent does on a
  different task, at the narrowest level that holds: the agents of its role,
  every role in the project, or every project on the machine.
- **Leave none.** A rule that names a pull request, an issue, a commit or
  another id of one task is refused, and that detail belongs in the stage
  report.

By default, a new agent with memory receives all active rules for its role here, its
role across projects, this project and this machine. Public rules are
included only when enabled. A project orchestrator reads the current set at
each new engine start. A stage keeps its initial set across resumes and
account changes. A withdrawn rule can still leave that set. The next attempt
starts with a fresh set.

The date on a delivered rule uses YYYYMMDD, the day of the original
instruction. A star marks an operator instruction. A temporary exception
can suspend a standing rule until the exception expires. On resuming an
earlier attempt, check any replacement notice for updated instructions.

The installation owner can pause new temporary exceptions or switch new
launches to local BM25 without restarting. New exceptions are paused by
default. See [rollout settings and rollback](../verification/role-memory-rollout.md).

The search tool remains available. Reviewers, verifiers, issue reporters and
curators stay independent of automatic memory. Your own root conversations
and the optional role in a clean window keep their separate context policies.

A role can keep 20,000 characters of rules for this project and 30,000
across projects. The project and machine each have a target of 15,000.
The rules window shows the size near each target.

### When a known error occurs again

An agent can report which checks changed its behavior (`applied`), which
guidance was misleading (`misled`) and which known mistake it repeated
(`repeated`). Each id must belong to its delivery. A stage can explicitly
leave no new lesson and still provide this feedback.

Repeated mistakes bring the relevant check forward in later launches.
Checks used together on at least two different tasks can appear together.
Revisions keep their own feedback. The curator sees which earlier practice
has returned and can inspect whether a generalization lost a condition.

The [offline comparison](../../benchmarks/delegatus/memory-loss.md) measures
repeat rates on new opportunities under the same test conditions.

### Check for missing answers

Ask the designated project seat to read `seat_tick_settings` with
`lessonStats: true` by itself. This reads aggregate counts for its own
project. No settings change. A task with at least one unanswered request
on a passed or failed attempt counts once. The sample covers up to 512
recent requests for attempts started within seven days. The reply flags
a clipped sample. Unsettled, skipped and unassigned cases stay separate.
A missing answer can mean the tool response was cut short. It cannot
establish a violation of any individual rule.

On a fix following an independent failed review, Delegatus compares the
findings with checks whose exact wording both workers received. A close
match can appear beside the request and in the local curator's
`reviewCandidates`. Each reference points to a specific numbered finding.
The reviewer receives no learned text. A reference alone changes no rank.

### Manage the rules

- **Learned rules**, on the board's ⋯ menu, opens a memory profile of the
  project: a summary you refresh with **Summarize**, and the rules by group.
- **×** removes a rule.
- A curator merges, ranks and archives rules from the orchestrator's wakes.
  The window shows each rule's earlier texts with **Return**, and an **Undo**
  for a whole curator pass.

## One memory: Delegatus memory or the engines' own

Claude and Codex each keep a memory of their own, and Delegatus keeps learned
rules. The **Delegatus memory** row under **Settings** in the sidebar's ⋯ menu
chooses which one agents launched by Delegatus use. It is set for the whole
installation, so it shows on the overview too. Its line under the title says
where it stands:

- **Off, before any choice.** Agents get both: the engines' own memory and
  Delegatus rules. Turning the switch on starts the import below.
- **Importing.** The curator reads every Claude and Codex note and keeps it as
  a rule at the level its readers need, or drops it with a reason. The line
  counts files done, and parts left when a long file was split. The engines'
  memory stays on until the notes they load at start are all decided.
- **Waiting for earlier agents.** New agent starts use Delegatus rules only.
  Agents that started earlier keep their engine memory until they restart, and
  the notes they write meanwhile are imported too. The line says how many are
  left.
- **On.** Agents remember through Delegatus rules; Claude's and Codex's own
  memory is off for every agent Delegatus launches.
- **Off, after a choice.** Agents use Claude's and Codex's own memory, and
  Delegatus rules are paused; the rules window says so. Once an import has
  run, new engine notes are imported daily by default, and the line says when
  that last ran and how many notes were new.

When something holds the import's next step, the line says so after its
words: orchestrator wakes are off, the role memory curator is off, learned
rules are off, an automatic update is finishing, or a deployment is running.
The import resumes when that is cleared. If you undo an import pass in the
rules window, the line adds that the import was undone, or partly undone with
the number of rules that stay because a later edit touched them.

The switch moves as soon as you press it, and the change is saved in the
background. If the save is refused, the switch goes back and the line says so until the
next reading of the installation's state.
If an import stops, for example because a backup copy did not match its
source, the switch goes back to where it was and the line names the reason.
Delegatus only reads the engines' memory files: before the import it backs
them up privately, and it never edits them or your own engine settings, so
turning the switch off finds them as they were. Reviewers and other clean
stages read neither memory in any position. Notes that the import drops stay
searchable with `search_memory` and in the transcripts.

## Shared memory

Claude and Codex keep separate memories. `search_memory` lets an agent on
either engine query what both have learned, and find a learned rule from a
question or a few words. Each hit says which words matched and whether the match
is exact, strong or weak. When an agent starts with only part of its rules, its
rules block says how many were left out and on which subjects.

### Turn it on

With shared memory switched on for a project, each message you send to a
Claude or Codex agent also carries the memories selected as relevant to it.
While **Delegatus memory** is on, or waiting for earlier agents, nothing is
added this way, because those memories come from the engines' own stores; the
project's switch keeps its setting for the other positions.

Automatic memory hooks apply to agents launched by Delegatus. Your own Codex
sessions keep their existing hooks. Delegatus passes its Codex hook through
launch settings; it stores no access key in the generated program. Upgrade
cleanup removes earlier global Delegatus hooks and their trust settings while
preserving your personal entries.

- **Where.** The **Shared memory** page under **Settings** in the sidebar's ⋯
  menu. The Settings row names memory's state in a word: working, off, key
  needed or capped.
- **What it needs.** Selection needs an OpenRouter key, entered in
  **Settings → Keys**; without one, the memory page's **Open Keys** opens that
  page on the OpenRouter key. It sends redacted context to that provider and
  shares the Asks-you monthly cap.
- **What it shows.** The memory page shows the month's counts and says why
  memory is not added, with the action beside the reason.

### In a conversation

- Under a message that received memories, a chip such as **Memory · 3** opens
  to their titles, and each title opens that memory's file.
- When memory found nothing that fits, a quiet line says **Memory: nothing
  relevant**.
