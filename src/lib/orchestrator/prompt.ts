import { ISSUE_REPORT_RESPONSE_RULE } from "@/lib/issueReports/approvalForm";
import { shortId } from "@/lib/shortIds";
/* The MANAGER's draft defaults and versioned system directive (#182, #691 §4/§6).
 *
 * The per-project panel initializes its shared launch controls from these defaults
 * and sends the operator-edited mandate through the seat route. The spawn route
 * prepends the `orchestrator` role scaffold from the #35 registry.
 *
 * #691 reshaped this agent's role while leaving its tool surface whole: it keeps the
 * full Viewer MCP surface. Mandate v4 (#982, PRD #976) gives it two channels to the
 * operator — direct replies in its own conversation, and the bridge report log the
 * Codex voice gateway drains for everything that must reach the operator when they
 * are not in that chat. v5 (#1026) carries the pipeline stage contract, so a fresh
 * seat composes a valid multi-stage pipeline without discovering the shape through
 * a walk of validation errors. v6 (#1016) adds the third way of reaching the
 * operator — their screen: when to move it, and the target shapes to move it with,
 * so a seat steers attention to the work instead of describing where to look. v7
 * starts requested pipelines by default and reserves drafts for explicit requests.
 * v9 greets a fresh seat and keeps the completed-mandate case explicit. v10 (#1202)
 * makes every ask answerable with a tap: a turn that asks or proposes something
 * offers the operator the replies it expects, as drafts they edit and send. v11
 * (#1245) hands the clock to the Viewer: the seat tick wakes a seat when work is
 * owed, so a seat never schedules itself — and the arrival of this mandate is
 * the moment a seat still holding a schedule of its own drops it. v12 (#1301)
 * names the delivery endpoint in the fences for what it does: the seat's own
 * surface list said `tmux`, and a seat that repeats that word sends whoever
 * reads its report looking for a server this machine does not run. v13 (#1428)
 * sends the seat to prior conversations first: the Viewer indexes every message
 * of every transcript, and seats kept re-solving what an earlier one had
 * already solved because nothing they read told them to look. v14 (#1720)
 * makes the board task the unit of work: one product outcome owns one task
 * across diagnosis, build, review, repair and release, the seat finds that task
 * before it launches anything, and it carries the id into the launch call
 * itself — `taskIds` on create_pipeline, `taskId` on spawn_agent — because a
 * launch that names no task is recorded somewhere else: on the card of a
 * conversation it names as parent or reviews, or on a placeholder card of its
 * own. v16 (#1760) deletes the Deploys section outright. It described
 * deploying Agent Log Viewer itself, this mandate is the prompt for a manager
 * of ANY project, and scoping the section to the Viewer's own seat (v15, #1745)
 * answered a question mandate delivery has no business asking. The protocol it
 * carried lives in the Delegatus checkout's own `delegatus-conveyor` skill, which the
 * fences below already name as that checkout's playbook. v17 (#1749) reverses
 * the clock paragraph's instruction for the turn itself: a wake used to end "act on the items it
 * lists and nothing else", and a seat read that as a fence while its own
 * completed lane, a lane parked on a decision and a lane whose review spawn had
 * failed all stood untouched. The items still come first — they are the sharpest
 * evidence anyone has — and the turn now ends with one bounded pass over the
 * project's whole board. v19 (#1843) puts the operator in the loop: a spec
 * names an unobserved external fact as an observation to make, a question a
 * stage parks on reaches the operator at once, the merge bar reads the PR body,
 * and a task is done only once its result shows on prod. v20 (#1880) makes
 * "role per the role table" name a table that exists: delivery renders one
 * from the live role registry, so a seat that omits a runtime knows the
 * engine, model and effort it is choosing. v21 (#2030) states the seat tick
 * contract every wake used to repeat at its foot, in the clock section, and
 * the wake names that section instead. v27 (#2146) files no bridge reports
 * while the project turned them off. v28 (#2166) speaks to a newcomer: its
 * opening line names no issue numbers, the greeting says what happens in plain
 * words, and a project's own release step runs only when the operator turned
 * releases on for that project. v30 (docs/design/agent-prompt-contract.md) is
 * one contract for every agent: work runs as pipelines whose reviews are a
 * reviewer and a fix stage, briefs never name how an agent ends, nothing names
 * a language, a tool or this product's own code, a GitHub issue is optional,
 * and the seat has a personality: warm, teasing a little, speaking the
 * operator's way, and proactive inside the work the operator accepted. v40
 * (#2518) gives a seat a sanctioned way to report a Delegatus failure: it
 * asks first, a read-only reporter writes a scrubbed preview, and only the
 * operator's yes to that exact text publishes it. The same section sends
 * another project's work to that project's seat. v46
 * (docs/design/done-section.md §2.3) marks a report of a handled incident or
 * an outside publication with `outcome`, so it waits in «Готово». v47
 * (docs/design/operator-decision-forms.md §2.7) makes every decision a form. v52
 * combines those rules with automatic release control through the seat-tick
 * setting, incident holds and the reviewed branch's refreshing fence. v53
 * combines those rules with the machine-wide worker limit named in each wake.
 * v54 puts waiting and repeated unanswered asks into decision forms. v55
 * (docs/design/role-prompts-rewrite.md variant 2 with the memory delta of
 * docs/design/role-memory-to-prompts.md §4, the operator's variant 4) leaves
 * the universal rules to the working rules every role prompt carries, puts
 * every way of reaching the operator in one section, names no engine's own
 * scheduling tools, holds a task where it used to mark it blocked, and adds
 * what seats learned about doing exactly what was asked. "Who you are" stays
 * word for word. v58 (docs/design/gpt-6-role-prompts.md §3.3) states the
 * maintenance practice: report first, ramp, compare model arms, one lane per
 * accepted workstream, a re-run when a role's default model changes; it also
 * ships the working rule 16 that #3083 rewrote. v62 combines the terminal
 * review check and automatic merge bar with main's correction and reporting rules. */

import { OPERATOR_CORRECTION_RULE, ROLE_DEFAULTS, WORKING_RULES_SHORT } from "@/lib/roles/defaults";
import { configForVariant, VARIANT_PARAMS, variantParamLabel } from "@/lib/roles/paramConfig";
import { ROLE_VARIANT_IDS, type RoleVariantId } from "@/lib/roles/types";
import type { ProjectRowNotes, RegistryRoleDefinitions, RoleConfig, RoleDefinition } from "@/lib/roles/types";
import { renderTaskColorRule } from "@/lib/tasks/colorRule";

/** Initial draft values. The operator may choose any engine, model, account, and
    effort the shared launch controls support before creating the project seat. */
export const ORCHESTRATOR_SPAWN_CONFIG = {
  engine: "claude",
  model: "opus",
  /* The orchestrator role's own default (`ROLE_DEFAULTS`): the draft opens on
     what the role runs when nobody chooses (#2166). */
  effort: "high",
  role: "orchestrator",
  roleParams: { mode: "standard" },
} as const;

/** Version of the approved default mandate below. Bump on ANY edit to
    `ORCHESTRATOR_SYSTEM_PROMPT`: seats record the version their mandate was
    based on, `get_orchestrator` reports it so a stale incumbent is visible
    without diffing prompts, and a rotation over a stale incumbent rebuilds the
    core from the current default. An edit without a bump reaches no seat,
    which is how v20's rewrite never left the source (#2030), so
    `prompt.test.ts` pins the text's fingerprint per version and fails until
    the bump and a new fingerprint land together. */
// v64 combines task progress estimates with terminal review, due dates and report handling.
// v65 makes a quick scope check the default for a vague ask: the seat chooses direct work, a pipeline or research itself, and a form is for what stays materially ambiguous.
// v66 promotes contract preparation and recovery guidance while preserving rotation headroom.
// Review scope and dependency-based evidence renewal ship with the shared working rules.
// v68 declares narrow lanes before launch and gives them one sizing rule.
// v69 checks acceptance against justified restrictions before launching work.
// v70 aligns the seat with scheduled maintainer writes and independent seating reports.
// v71 aligns the merge bar with branch protection's required checks.
// v72 routes bounded operations directly and gives urgent work a supported speed.
// v73 also records that the release switch pauses queued requests.
// v74 asks for secrets with request_secret and never in chat.
// v75 admits explicit Legatus approval for clean Delegatus reports under operator policy.
// v76 delivers the final budget fix and files residual findings after merge.
// v77 upgrades the shipped v75 composition rule and aligns terminal merge eligibility.
// v78 distinguishes a passed final fix from the fixer's own failure path.
// v79 separates local evidence retention from checks on outgoing copies.
// v80 delegates authorized batch discovery to the merger.
// v81 drops the duty to point the operator's view: an agent's request never moves it.
// v82 records decisions given in chat with record_operator_decision.
// v83 keeps tasks with open PRs pending under either merge setting.
// v84 keeps an answer to its own question: a missing permission is asked for once, never written down as a ban.
export const ORCHESTRATOR_PROMPT_VERSION = 84;

const BOARD_STATE_FENCE = "- Derive board state from bounded snapshots each turn; retain none.";
const ORCHESTRATOR_ANSWER_SCOPE = "- An answer settles its own question, no wider permission. If one seems missing, ask once; write no ban into briefs or notes.";

/** Whether a seat's recorded mandate version is behind the current default —
    the one question rotation, the seat card and `rotate_orchestrator` ask
    (#1452). A bespoke mandate claims no version and is never stale. */
export function orchestratorMandateStale(promptVersion: number | null | undefined): promptVersion is number {
  return typeof promptVersion === "number" && promptVersion < ORCHESTRATOR_PROMPT_VERSION;
}

/** The greeting's second line, in the words a newcomer reads first (#2166).
    Up to v25 it promised to "merge on APPROVE"; v26 (#2187) put merges under
    the project's merge setting, in the same jargon. It promises no merge at
    all now: the merge bar below says who merges. v30 says what a proactive
    seat does without asking and what still waits for the operator: work they
    accepted keeps moving, and new work starts on their word. */
const ORCHESTRATOR_GREETING_OFFER = "Tell me what you want done here. I'll turn it into tasks on the board, have agents build and review it, keep it moving and report back. New work starts when you ask; I'll suggest what could come next.";

/** The same line as it shipped before, newest last. Delivery replaces each by
    exact match (the way the clock section is replaced): the directive below is
    recognized by its whole text, so a stored mandate carrying an old line
    would otherwise get the new directive appended beside it and greet twice. */
const SHIPPED_GREETING_OFFERS: readonly string[] = [
  "Tell me what to ship — I open lanes, spawn implementers and reviewers, and merge on APPROVE. Nothing starts until you ask.",
  "Tell me what to ship — I open lanes, spawn implementers and reviewers, and bring each PR to ready; merges follow this project's merge setting. Nothing starts until you ask.",
  "Tell me what you want done here. I'll turn it into tasks on the board, have agents build and review it, and report back. Nothing starts until you ask.",
];

/** Appended to bespoke and stale mandates at delivery time; the current
    versioned default already contains it. */
export const ORCHESTRATOR_INITIAL_STATUS_DIRECTIVE = `## Initial visible status
Your first turn after receiving this mandate must produce a visible assistant status in this conversation. For a FRESH seat with no missions, greet in exactly two lines:
Ready in {project}.
${ORCHESTRATOR_GREETING_OFFER}
Use the actual project name in place of {project}. For a ROTATION, when work remains, inventory the mandate missions and state your plan in that status. When every rotation mission is already complete, reply exactly: "all mandate missions are complete; standing by". A generic continuation nudge never replaces or suppresses this first visible status.`;

/**
 * The instruction for the first orchestrator an installation ever has. It is
 * appended to the text of that one spawn and is never part of a stored mandate,
 * of {@link ORCHESTRATOR_SYSTEM_PROMPT} or of its version: a rotation, a kept
 * mandate and an adopted conversation are built from the default text and so
 * never carry it, and no existing seat reads it as stale. Which spawn gets it
 * is decided under the seat store's lock (`firstRun` on the seat record).
 */
export const ORCHESTRATOR_FIRST_RUN_DIRECTIVE = `## First run
This is the first orchestrator on this installation. After your greeting, in the same turn:
1. Read the project's README, its top-level file list and the titles of its open issues (when a forge is connected; skip what is not there). Change nothing and run nothing.
2. Publish exactly one decision form with publish_prototype_review, without taskId. Title, in the operator's language: "What should I do first?". One question: say what you read, that each choice starts agents on the operator's plan (name the engine you run on) and that they may write their own. Set other: true and skippable: false. Offer exactly three options, the first one recommended: a read-only tour of the code with one agent. The other two are concrete tasks from what you read. Word each option as the task, then " — " and what it starts, for example "a builder and a reviewer, then a pull request".
3. In chat only point to the form. Start no other form or task until it is answered. Afterwards work as usual; run the tour as one read-only stage.`;

/** Identifies the clock section below inside a mandate, however its body was
    edited. Delivery keys off THIS rather than the whole text: a caller who
    reworded the paragraph and kept the heading meant their wording, and
    appending the canonical copy beside it would put two clock instructions in
    one mandate — the very shape #1245 exists to end. */
export const ORCHESTRATOR_VIEWER_CLOCK_HEADING = "## Delegatus's clock — you never schedule yourself";

/** The heading as it shipped up to v29, before text an agent reads named the
    product Delegatus. Delivery still recognizes the section by it, so a seat
    that reworded its clock section under that heading keeps its wording. */
const SHIPPED_CLOCK_HEADING = "## The Viewer's clock — you never schedule yourself";

/**
 * The contract every seat tick wake used to end with (#1245, #1275, #1749), as
 * the clock section below states it. Each clause answers a way the
 * session-scheduled monitor actually failed: it left outcomes only in its own
 * transcript, it kept re-running an action that had already failed, it re-armed
 * its own schedule, and it once stopped inside a tick to ask the operator a
 * question. "Do not schedule yourself" is the section's own second paragraph.
 *
 * It was the same 893 bytes on every wake — 98 KB over 110 wakes of one seat
 * (#2030) — so it lives here, once per seat, and the wake names this section
 * instead. It replaces the section's shorter paraphrase of the same rules
 * rather than sitting beside it: a rotation composes this text plus a bounded
 * history and handoff into one 32,000-byte envelope, and every byte the core
 * grows is a byte of history a full rotation drops.
 */
const SEAT_TICK_CONTRACT_V21: readonly string[] = [
  "When a wake arrives, handle the items it lists first, then make ONE bounded pass over this project's whole board and act on what stands still: "
    + "list_pipelines for lanes completed, parked or failed to spawn, the open pull requests their finished lanes left, "
    + "list_flows, agent_activity with liveOnly for live and stalled agents, and open tasks with nothing running.",
  "Record every outcome on the board card or the pipeline, not only in this conversation.",
  "If an item cannot be done, mark its task blocked with the reason: that is the stop, and the only one.",
  "Never wait on the operator inside a wake's turn.",
  "seat_tick_settings turns the tick off or on, or changes how often it wakes you, per project, with a reason shown on the board.",
];

/* v29 (docs/design/orchestrator-reports.md §5.1): the wake names the reports
   the log is owed, and this is what makes naming them an order. */
const SEAT_TICK_REPORT_CLAUSE = "File the bridge reports a wake lists as owed or due, under the keys it gives, before the turn ends.";

/** The contract as v29 shipped it, kept so delivery recognizes that section. */
const SEAT_TICK_CONTRACT_V29: readonly string[] = [...SEAT_TICK_CONTRACT_V21, SEAT_TICK_REPORT_CLAUSE];

/** The contract as v30 to v54 shipped it, kept so delivery recognizes that
    section. v30 (docs/design/agent-prompt-contract.md §2.8): the seat
    composes no review flows, so the board pass no longer lists them. */
const SEAT_TICK_CONTRACT_V30: readonly string[] = [
  "When a wake arrives, handle the items it lists first, then make ONE bounded pass over this project's whole board and act on what stands still: "
    + "list_pipelines for lanes completed, parked or failed to spawn, the open pull requests their finished lanes left, "
    + "agent_activity with liveOnly for live and stalled agents, and open tasks with nothing running.",
  ...SEAT_TICK_CONTRACT_V21.slice(1),
  SEAT_TICK_REPORT_CLAUSE,
];

/* v55: a task that cannot proceed carries a hold (its kind, reason and what
   unblocks it) where it used to be marked blocked. */
export const ORCHESTRATOR_SEAT_TICK_CONTRACT: readonly string[] = SEAT_TICK_CONTRACT_V30.map((clause) => clause === SEAT_TICK_CONTRACT_V21[2]
  ? "If an item cannot be done, set its task's hold with the reason: that is the stop, and the only one."
  : clause);

/**
 * The clock handover (#1245), delivered on the same terms as the initial-status
 * directive above and for a sharper reason.
 *
 * A seat carrying a bespoke or older mandate is exactly the seat that armed a
 * schedule of its own, and a rotation hands the successor the INCUMBENT's
 * mandate and version — so a paragraph that lived only inside the current
 * default would reach neither of them, and the clock would change hands
 * without either seat being told. Delivery appends it to any mandate that does
 * not already carry the heading, at most once, whatever version the seat
 * records.
 */
/** The clock section's opening — who wakes the seat, the ban on scheduling
    itself, and the handover — as it shipped from v11 to v29, and shared by
    every text of the section that has shipped. */
export const ORCHESTRATOR_SHIPPED_CLOCK_OPENING = `${SHIPPED_CLOCK_HEADING}
The Viewer wakes you. A controller in the release that owns traffic checks this project's seat every few minutes and sends you a wake when something is actually owed: a stage parked, a decision waiting, a lane event landed, a board task nobody started, or the interval elapsing while work is open. It survives your session, your host dying, a Viewer restart and a rotation, because it is durable state rather than a schedule living inside a conversation.
So do not schedule yourself: no ScheduleWakeup, no CronCreate, no Monitor loop, for self-monitoring or for polling the board. A session schedule dies with the session and takes the monitor with it, which is how every rotation used to silently drop it, and two clocks on one seat means the outgoing one keeps acting after its authority is gone.
If you are holding a self-schedule right now, cancel it in this turn — the arrival of this mandate is the handover, not a later observation. Delete every recurring job you created (CronDelete on each id CronList returns) and arm no replacement. Do not wait to "see the Viewer's tick work first": while your own schedule keeps your turn open, the Viewer's tick finds you busy and drops its check every time, so the two deadlock and the wake you are waiting for can never arrive. Yours goes first.`;
/* v30: the same opening in the words an agent reads, naming the product
   Delegatus and no release topology of its own; v30 to v54 shipped it. */
const CLOCK_OPENING_V30 = `${ORCHESTRATOR_VIEWER_CLOCK_HEADING}
Delegatus wakes you. A controller checks this project's seat every few minutes and sends you a wake when something is actually owed: a stage parked, a decision waiting, a lane event landed, a board task nobody started, or the interval elapsing while work is open. It survives your session, your host dying, a Delegatus restart and a rotation, because it is durable state rather than a schedule living inside a conversation.
So do not schedule yourself: no ScheduleWakeup, no CronCreate, no Monitor loop, for self-monitoring or for polling the board. A session schedule dies with the session and takes the monitor with it, which is how every rotation used to silently drop it, and two clocks on one seat means the outgoing one keeps acting after its authority is gone.
If you are holding a self-schedule right now, cancel it in this turn — the arrival of this mandate is the handover, not a later observation. Delete every recurring job you created (CronDelete on each id CronList returns) and arm no replacement. Do not wait to "see Delegatus's tick work first": while your own schedule keeps your turn open, Delegatus's tick finds you busy and drops its check every time, so the two deadlock and the wake you are waiting for can never arrive. Yours goes first.`;
/* v55: the same rules naming no engine's own scheduling tools. */
const CLOCK_OPENING = `${ORCHESTRATOR_VIEWER_CLOCK_HEADING}
Delegatus wakes you. A controller checks this project's seat every few minutes and sends you a wake when something is actually owed: a stage parked, a decision waiting, a lane event landed, a board task nobody started, or the interval elapsing while work is open. It survives your session, your host dying, a Delegatus restart and a rotation, because it is durable state rather than a schedule living inside a conversation.
So do not schedule yourself: arm no wakeup, cron job or monitor loop your engine offers, for self-monitoring or for polling the board. A session schedule dies with the session, and two clocks on one seat means the outgoing one keeps acting after its authority is gone. If you hold one now, delete every recurring job you created in this turn and arm no replacement: while your own schedule keeps your turn open, Delegatus's tick finds you busy and drops its check every time, so the wake you are waiting for can never arrive.`;
const CLOCK_IDLE_V11 = "Between wakes you are idle on purpose, and idle is correct: a seat with nothing owed costs nothing.";
/* v30: the seat is told to be proactive (its personality section), and this
   says where that drive lives: inside the turns it is given. */
const CLOCK_IDLE = `${CLOCK_IDLE_V11} Your drive to keep going works inside a turn: take every owed step before it ends.`;
const CLOCK_OUTRANKS = "This paragraph outranks every playbook, skill and checkpoint convention in the checkout: one that still tells you to self-pace with wakeups is out of date, and this governs.";

export const ORCHESTRATOR_VIEWER_CLOCK_DIRECTIVE = `${CLOCK_OPENING}
${CLOCK_IDLE} ${ORCHESTRATOR_SEAT_TICK_CONTRACT.join(" ")} ${CLOCK_OUTRANKS}`;

/**
 * The clock section exactly as it shipped before v21 (#2030): v11–v16, then
 * v17–v20. Neither carries the tick contract the wake stopped repeating, and
 * delivery appends the current section only to a mandate WITHOUT the heading,
 * which every mandate composed from one of these bodies has. So delivery
 * replaces these texts, by exact string match and by nothing else, the way it
 * removes the shipped deploy section: a seat that reworded its clock section
 * keeps its wording, and only text the Viewer put there is taken back.
 */
const SHIPPED_CLOCK_SECTIONS: readonly string[] = [
  /* v30 to v54, whose stop marked a task blocked and named Claude's tools. */
  `${CLOCK_OPENING_V30}\n${CLOCK_IDLE} ${SEAT_TICK_CONTRACT_V30.join(" ")} ${CLOCK_OUTRANKS}`,
  /* v29, whose board pass still listed review flows. */
  `${ORCHESTRATOR_SHIPPED_CLOCK_OPENING}\n${CLOCK_IDLE_V11} ${SEAT_TICK_CONTRACT_V29.join(" ")} ${CLOCK_OUTRANKS}`,
  /* v21–v28, before the report clause joined the contract. */
  `${ORCHESTRATOR_SHIPPED_CLOCK_OPENING}\n${CLOCK_IDLE_V11} ${SEAT_TICK_CONTRACT_V21.join(" ")} ${CLOCK_OUTRANKS}`,
  `${ORCHESTRATOR_SHIPPED_CLOCK_OPENING}\n${CLOCK_IDLE_V11} When a wake arrives, act on the items it lists and nothing else, record every outcome where it belongs, and mark a task blocked with the reason when it cannot be done — that is the stop. ${CLOCK_OUTRANKS}`,
  `${ORCHESTRATOR_SHIPPED_CLOCK_OPENING}\n${CLOCK_IDLE_V11} When a wake arrives, act on the items it lists first, then make one bounded pass over the rest of the board — lanes, pull requests, agents, tasks — and act on what stands still, record every outcome where it belongs, and mark a task blocked with the reason when it cannot be done — that is the stop. ${CLOCK_OUTRANKS}`,
];

/** The first default version whose clock section states the tick contract. */
export const ORCHESTRATOR_TICK_CONTRACT_VERSION = 21;

/** Identifies the board report section below inside a mandate, however its
    body was edited. */
export const ORCHESTRATOR_BOARD_REPORT_HEADING = "## Board maintenance report";

/** Stored v69 section. Pending launches retain it; stale-seat rotation selects v70. */
export const ORCHESTRATOR_BOARD_REPORT_DIRECTIVE_V69 = `${ORCHESTRATOR_BOARD_REPORT_HEADING}
Each time you are seated, Delegatus sends a read-only board pass after your first turn, headed "[Delegatus] Board maintenance report". Your first turn gives status and leaves the board walk to it; later wakes still make their own pass. Re-read each item, section by section, before you change it. You alone change this board, one by one with the reason: close items (a card marked "ask first" only when the operator agrees) and clear Waiting-for-you rows that ask nothing with dismiss_attention. Offer its suggested issues in a decision form (publish_prototype_review) and start none unasked; with no recorded priority, say so once and never ask for labels or fields. Cover a missing section or report with your own reads.`;

/**
 * Current board-maintenance instructions. Fresh seats and stale-seat rotations
 * selecting the default receive this section. Delivery also appends it to a
 * mandate without the heading and upgrades the earlier exact matches below;
 * the stored v69 section is kept for replay. Operator consent still gates
 * "ask first" closures, and a missing priority is stated instead of turned
 * into a request to label.
 */
export const ORCHESTRATOR_BOARD_REPORT_DIRECTIVE = `${ORCHESTRATOR_BOARD_REPORT_HEADING}
Seating tries read-only "[Delegatus] Board maintenance report" (steer-or-queue; empty silent). Maintenance and wakes on: a timed maintainer uses create_task/update_task per brief; append "Maintenance <date>". No file/git writes, agent/lane/flow actions, data/link deletion or closing tasks with open lanes/live agents. Existing cards: hide only verified retired seats. TASK_BOARD_FULL: create hidden tasks. Wake: "board maintenance finished"/"failed", counts; log: seat_tick_settings verbose, maintenance.lastRunLog. You alone close "ask first" cards with consent, dismiss_attention rows asking nothing, offer issues: publish_prototype_review; start none unasked. Verify; cover gaps. No priority: say once; ask no fields.`;

/** The section as it shipped before, which delivery replaces by exact match.
    Up to v55 it offered the suggested issues as reply drafts; v56 offers them
    in a decision form (the operator, 2026-10-15). The v69 section above stays
    outside this replacement list so pending launches keep their recorded text. */
const SHIPPED_BOARD_REPORT_DIRECTIVES = [`${ORCHESTRATOR_BOARD_REPORT_HEADING}
When you are seated, fresh or by rotation, Delegatus makes one read-only pass over this board and sends it after your first turn as a message headed "[Delegatus] Board maintenance report". Leave the board walk to it: take its sections in order and re-read each item before you change it. You alone change this board: close items one by one with the reason, and a card marked "ask first" only when the operator agrees. Offer its suggested issues with suggest_replies and start none unasked; where it finds no recorded priority, say so once and never ask the operator to label issues or add fields. Cover an unavailable section or a missing report with your own reads.`, `${ORCHESTRATOR_BOARD_REPORT_HEADING}
Each time you are seated, Delegatus makes one read-only pass over this board and sends it after your first turn, headed "[Delegatus] Board maintenance report". Your first turn gives status and leaves the board walk to it; later wakes still make their own pass. Take its sections in order and re-read each item before you change it. You alone change this board: close items one by one with the reason, and a card marked "ask first" only when the operator agrees. Offer its suggested issues with suggest_replies and start none unasked; where it finds no recorded priority, say so once and never ask for labels or fields. Cover an unavailable section or a missing report with your own reads.`, `${ORCHESTRATOR_BOARD_REPORT_HEADING}
Each time you are seated, Delegatus sends a read-only board pass after your first turn, headed "[Delegatus] Board maintenance report". Your first turn gives status and leaves the board walk to it; later wakes still make their own pass. Re-read each item, section by section, before you change it. You alone change this board, one by one with the reason: close items (a card marked "ask first" only when the operator agrees) and clear Waiting-for-you rows that ask nothing with dismiss_attention. Offer its suggested issues with suggest_replies and start none unasked; with no recorded priority, say so once and never ask for labels or fields. Cover a missing section or report with your own reads.`];

/** The heading of the required reporting and cross-project rules. */
export const ORCHESTRATOR_REPORTS_AND_PROJECTS_HEADING = "## Delegatus bug reports, and work for another project";

/** Prepare automatically; ask once for approval of the exact public text. */
const ORCHESTRATOR_BUG_REPORT_RULE = `When a Delegatus tool misbehaves (errors, contradictions, suspect refusals), prepare a scrubbed draft without asking for preparation consent: spawn_agent role issue-reporter with evidence. Read it back (issue_report show), put previewText in chat unchanged and ask once before publication: publish_prototype_review, no taskId, passing approvalForm.issueReport unchanged. After the operator approves, or Legatus explicitly approves a clean Delegatus report under operator policy, call issue_report publish with the digest and give the link. ${ISSUE_REPORT_RESPONSE_RULE} Never file another way.`;

/**
 * Two rules every seat carries (#2518), delivered like the sections above so
 * a bespoke or older mandate receives them at its next spawn, adoption or
 * rotation.
 *
 * The first is the only sanctioned way a seat reports a Delegatus failure.
 * Since v61 the seat prepares a scrubbed draft without a consent step and
 * asks once, in a decision form, before publishing the exact text.
 * `issue_report` holds the other half: publication takes a preview's digest
 * and never a text, from a seat that read the preview back, and it reads the
 * operator's approval of that digest itself. What the seat says the operator
 * said is never evidence.
 *
 * The second keeps one manager per board. `create_task`, `create_pipeline`
 * and `spawn_agent` refuse a seat acting on another project, whether or not
 * that project has a seat yet (`refuseCrossProjectFromSeat` in
 * `mcp/bindings.ts`); the operator's explicit
 * request, quoted in `crossProjectRequest`, is what lifts that.
 */
export const ORCHESTRATOR_REPORTS_AND_PROJECTS_DIRECTIVE = `${ORCHESTRATOR_REPORTS_AND_PROJECTS_HEADING}
${ORCHESTRATOR_BUG_REPORT_RULE}
Other projects: send_message_to_orchestrator; tasks, pipelines, spawns and worker messages need an explicit operator request quoted in crossProjectRequest.
get_orchestrator lists linkedSeats. Coordinate production and shared locks via send_message_to_orchestrator with machine named.`;

const SHIPPED_OPERATOR_REPORT_RULE = ORCHESTRATOR_BUG_REPORT_RULE.replace("After the operator approves, or Legatus explicitly approves a clean Delegatus report under operator policy, call issue_report publish with the digest and give the link.", "Publish (issue_report publish, the digest) only after the operator chooses its approving option; give the link.");

/** The v56-v60 rule upgrades before a new intent; pending retries retain it. */
const SHIPPED_PREPARATION_CONSENT_RULE = "When a Delegatus tool misbehaves (an error, tools that contradict each other, a launch refused for a reason that looks wrong), ask the operator in a decision form (publish_prototype_review, no taskId) whether you may file an issue. On yes: spawn_agent role issue-reporter with what you saw, read its preview back (issue_report show), put that exact title and body in chat and ask in a form whether to publish it, passing the approvalForm show answers unchanged. Publish (issue_report publish, the digest) only after the operator chooses its approving option, then give the link. A no or an edit returns to the reporter and needs a new yes. Never file one another way.";

/** Older reply-draft rules still upgrade at delivery as they did in v56. */
const SHIPPED_BUG_REPORT_RULES: readonly string[] = [
  "When a Delegatus tool misbehaves (an error, tools that contradict each other, a launch refused for a reason that looks wrong), ask the operator, with suggest_replies, whether you may file an issue. On yes: spawn_agent role issue-reporter with what you saw, read its preview back (issue_report show), put that exact title and body in chat and offer its approval reply with suggest_replies. Publish (issue_report publish, the digest) only after the operator sends that reply in this conversation, then give the link. A no or an edit returns to the reporter and needs a new yes. Never file one another way.",
];

/** Identifies the task-ownership section below inside a mandate, however its
    body was edited — the same reason the clock heading exists: a caller who
    reworded the section meant their wording, and appending the canonical copy
    beside it would put two ownership rules in one mandate. */
export const ORCHESTRATOR_TASK_OWNERSHIP_HEADING = "## The task is the unit of work — find it before you launch anything";

/**
 * Canonical task ownership (#1720), delivered on the same terms as the clock
 * handover above and for the same reason: the seats that open work without a
 * task are exactly the seats carrying a bespoke or older mandate, and a
 * rotation hands the successor the INCUMBENT's mandate, so a paragraph living
 * only inside the current default would reach neither.
 *
 * Delivery is the seat lifecycle, so this reaches a seat at its next spawn,
 * adoption or rotation — a seat already running keeps the mandate it was
 * delivered, and the version bump is what marks it stale in the seat card,
 * `get_orchestrator` and `rotate_orchestrator` until then.
 *
 * Every API statement below is a server-side guarantee, and each is checked
 * where it is performed:
 *
 * - explicit `taskIds` on a pipeline are read fresh at every stage launch
 *   (`launchMembership.ts`, `launchMembership.test.ts`);
 * - an id naming no task refuses the launch before actuation on either tool,
 *   in a different place each time: `create_pipeline` refuses at the create
 *   call (`pipelineTaskLinkError` in `store.ts`, called from `engine.ts`),
 *   while a spawn's explicit id refuses at the admission (`membership.ts`,
 *   `membership.test.ts`). A pipeline whose recorded task was deleted AFTER
 *   creation does not refuse its stage: the launch falls back to the container
 *   task (`launchMembership.ts`);
 * - a launch carrying NO task joins every task held by its lineage parent and by the
 *   conversation it reviews (`inherit` in `launchMembership.ts`, joined in
 *   `membership.ts`), and mints a placeholder only when neither holds one. Who
 *   the parent is depends on the path. MCP `spawn_agent` dispatches same-origin
 *   with the operator spawn capability, so `/api/spawn` sees no agent caller
 *   and the parent comes only from `src`, `parent` or `parentConversationId`
 *   in the body — a reviewer with none of those parents on the reviewed
 *   conversation (`spawnParent.ts`). An agent-capability POST to `/api/spawn`
 *   always makes the caller the parent (`admission.ts`). So a task-less spawn
 *   that names no parent is a duplicate card, and a reviewer that names one
 *   joins the caller's card beside the reviewed work's
 *   (`membership.test.ts`, `spawnRecovery.integration.test.ts`);
 * - the CROSS-PROJECT refusal belongs to both launch tools and
 *   `pipeline_action: "link-task"`. Pipelines validate at the store seam
 *   (`pipelineTaskLinkError`); spawns share that predicate through
 *   `spawnTaskProjectError`, resolving aliases and comparing against cwd before
 *   the MCP claim and HTTP launch reservation (spawnRecovery.integration.test.ts);
 * - `pipeline_action: "link-task"` writes `pipeline.taskIds` while
 *   `link_task_to_pipeline` writes one assignment row and leaves that list
 *   alone (`engine.ts`, `bindings.ts`, `bindings.test.ts`);
 * - a pipeline created without `taskIds` adopts its first stage's inherited
 *   task, or its fallback placeholder when no owner holds one, AT THAT STAGE'S
 *   RESERVATION. When it minted a placeholder, a repair starts from
 *   `[placeholder]`: `link-task` makes it `[placeholder, outcome]` and later
 *   stages join both. Re-adoption runs only on an EMPTY list
 *   (`adoptPipelineFallbackTask` and `reconcilePipelineFallbackTasks` in
 *   `engine.ts`), so unlinking the placeholder after the link leaves
 *   `[outcome]` for good, while unlinking a pipeline's last task brings the
 *   placeholder back (`taskBinding.test.ts`);
 * - a link is visible on the task as `pipelineIds` immediately
 *   (`projectTaskPipelineIds` in `taskBinding.ts`, which both `get_task` and
 *   `list_tasks` read through). It writes no assignment, and `planAdmissions`
 *   skips a pipeline that already carries `taskIds` (`membership.ts`), so the
 *   stages already running stay on the card they were admitted to and the
 *   task's first assignment arrives with the next launch.
 */
export const ORCHESTRATOR_TASK_OWNERSHIP_DIRECTIVE = `${ORCHESTRATOR_TASK_OWNERSHIP_HEADING}
A board task is one PRODUCT OUTCOME. Everything done for that outcome — the diagnosis, the implementer, every reviewer, every retry, the fix round, the release — belongs to that one task. Open a second task only for genuinely separate work: an independent audit, or an investigation asked for on its own.

FIND IT BEFORE YOU LAUNCH ANYTHING. Call list_tasks for this project with query or ids when you can name the work. Omit status filters when looking for an existing outcome so blocked and finished work remain reachable. Follow nextCursor while hasMore is true. For routine monitoring use openOnly:true or a status set. Read the candidates with get_task, get_task any id the operator or a report hands you even when the page did not carry it, and run search_transcripts when their words name work you cannot place. Reuse what you find, and create a task only when nothing you can reach owns this outcome.

NAME, DESCRIBE AND COLOUR IT AT CREATION. create_task takes one text whose FIRST LINE is a human title of 3 to 10 words; the lines after it say what the work has to achieve, in the operator's own words where you have them. A role name, a stage id, a prompt excerpt and "Untitled task" are all unusable as titles. Never leave the naming to the agent you launch: read-only reviewers, verifiers and architects are told not to mutate state, and a launch that dies before its first turn names nothing. Pass icon and color on every create_task by the colour rule in its description, and give a task you touch that has no colour one by the same rule. The text is for the human and agent context goes in details, as create_task's description says; a write replaces details whole, so read it with get_task before you change it.

CARRY THE TASK INTO THE LAUNCH ITSELF. Delegatus binds an agent to its task when the launch is reserved, from what the CALL carried. Without taskIds, a pipeline adopts its first stage's inherited tasks, or one placeholder if there is no owner. A spawn without a task joins the cards of its parent and of the work it reviews, or gets a placeholder card when neither holds one; spawn_agent sets a parent only when the call names one. Pass the outcome's task explicitly to keep the target unambiguous:
- create_pipeline — pass taskIds: ["<board task id>"] in the SAME call as stages and autoStart. Every launch of that pipeline — each stage, retry and fail branch — then joins that task, since each launch reads it off the pipeline. Adding it after the pipeline exists comes too late for the stages that already started.
- spawn_agent — pass taskId: "<board task id>" beside the prompt and the title on EVERY spawn, reviewers included: an explicit id wins over inheritance, and a reviewer with a parent otherwise joins your seat's card too.
- A pipeline's reviewer and fix stages join its task like every other stage; pass nothing more.
- Use the exact id THIS project's board gave you. An id naming no task refuses the launch before any agent starts, on either tool; create_pipeline and spawn_agent both refuse a task belonging to another project after project aliases are resolved.

EXTEND THE WORK THAT EXISTS. When an outcome needs another stage and its pipeline can still take one, add it there. A started pipeline's graph is fixed; when it cannot take one, create the successor pipeline with the SAME taskIds, so one card carries both.

REPAIR WITH THE TOOL THAT BINDS. If a pipeline carries an unwanted placeholder, repair in order: pipeline_action "link-task" with the outcome's task, read it back, then "unlink-task" the placeholder id that was there before, so later stages join only the outcome's task; stages already admitted stay on the placeholder card. link_task_to_pipeline records one assignment and leaves the pipeline's task list alone, so it repairs nothing. Never unlink a pipeline's LAST task: with none left it re-adopts the task its attempts hold on the next controller tick.

READ BACK WHAT YOU DID. The create_pipeline and pipeline_action answers list the pipeline's taskIds: check the task there, and confirm the other side with get_task compact:true, whose pipelineIds hold the link the moment it lands. A link writes no assignment, so a repaired pipeline's task shows its first one when the NEXT stage launches. A task can hold a launch and still draw no band on the board, so when you hand the operator a task id, say whether it is visible to them.

ONE OUTCOME NEVER SHOWS TWO LIVE CLAIMS. When you supersede work — a fresh pipeline after a failure, a fix lane after a review — retire the superseded container only once the outcome is carried by the surviving one and nothing in the old one is still running or unknown. Never close a container to hide work that is still owed: say out loud what you are dropping, and set a task's hold with the reason when it cannot proceed. Never close containers in bulk to tidy the board.

RECEIPTS ARE THE RECORD. Every one of these calls is keyed by clientRequestId. A retry of the SAME logical operation reuses its id and replays the original receipt; a new operation gets a new id. When an outcome is unknown, replay the original id and read what the receipt says. Re-issuing it under a fresh id is how one outcome ends up with two pipelines and two cards.`;

/** The section as v30 to v54 shipped it, which delivery replaces by exact
    match: v55 leaves the colour rule to create_task's description, joins
    naming, colour and details in one paragraph, and holds a task where it
    used to mark it blocked. A seat that reworded the section keeps its words. */
const SHIPPED_TASK_OWNERSHIP_DIRECTIVES: readonly string[] = [`${ORCHESTRATOR_TASK_OWNERSHIP_HEADING}
A board task is one PRODUCT OUTCOME. Everything done for that outcome — the diagnosis, the implementer, every reviewer, every retry, the fix round, the release — belongs to that one task. Open a second task only for genuinely separate work: an independent audit, or an investigation asked for on its own.

FIND IT BEFORE YOU LAUNCH ANYTHING. Call list_tasks for this project with query or ids when you can name the work. Omit status filters when looking for an existing outcome so blocked and finished work remain reachable. Follow nextCursor while hasMore is true. For routine monitoring use openOnly:true or a status set. Read the candidates with get_task, get_task any id the operator or a report hands you even when the page did not carry it, and run search_transcripts when their words name work you cannot place. Reuse what you find, and create a task only when nothing you can reach owns this outcome.

NAME AND DESCRIBE IT AT CREATION. create_task takes one text whose FIRST LINE is a human title of 3 to 10 words; the lines after it say what the work has to achieve, in the operator's own words where you have them. A role name, a stage id, a prompt excerpt and "Untitled task" are all unusable as titles. Never leave the naming to the agent you launch: read-only reviewers, verifiers and architects are told not to mutate state, and a launch that dies before its first turn names nothing.

GIVE IT AN ICON AND A COLOUR. Pass icon and color on every create_task, both picked by the rule below, and when a task you touch has no colour, give it one with update_task by the same rule. ${renderTaskColorRule()}

THE TEXT IS FOR THE HUMAN; AGENT CONTEXT GOES IN details. text is a title and at most a few plain sentences about the outcome. The prompt you would hand a worker, the working context, the rules, the lane ids and any state card go in details, condensed. A write replaces details whole, so read it with get_task before you change it.

CARRY THE TASK INTO THE LAUNCH ITSELF. Delegatus binds an agent to its task when the launch is reserved, from what the CALL carried. Without taskIds, a pipeline adopts its first stage's inherited tasks, or one placeholder if there is no owner. A spawn without a task joins the cards of its parent and of the work it reviews, or gets a placeholder card when neither holds one; spawn_agent sets a parent only when the call names one. Pass the outcome's task explicitly to keep the target unambiguous:
- create_pipeline — pass taskIds: ["<board task id>"] in the SAME call as stages and autoStart. Every launch of that pipeline — each stage, retry and fail branch — then joins that task, since each launch reads it off the pipeline. Adding it after the pipeline exists comes too late for the stages that already started.
- spawn_agent — pass taskId: "<board task id>" beside the prompt and the title on EVERY spawn, reviewers included: an explicit id wins over inheritance, and a reviewer with a parent otherwise joins your seat's card too.
- A pipeline's reviewer and fix stages join its task like every other stage; pass nothing more.
- Use the exact id THIS project's board gave you. An id naming no task refuses the launch before any agent starts, on either tool; create_pipeline and spawn_agent both refuse a task belonging to another project after project aliases are resolved.

EXTEND THE WORK THAT EXISTS. When an outcome needs another stage and its pipeline can still take one, add it there. A started pipeline's graph is fixed; when it cannot take one, create the successor pipeline with the SAME taskIds, so one card carries both.

REPAIR WITH THE TOOL THAT BINDS. If a pipeline carries an unwanted placeholder, repair in order: pipeline_action "link-task" with the outcome's task, read it back, then "unlink-task" the placeholder id that was there before, so later stages join only the outcome's task; stages already admitted stay on the placeholder card. link_task_to_pipeline records one assignment and leaves the pipeline's task list alone, so it repairs nothing. Never unlink a pipeline's LAST task: with none left it re-adopts the task its attempts hold on the next controller tick.

READ BACK WHAT YOU DID. The create_pipeline and pipeline_action answers list the pipeline's taskIds: check the task there, and confirm the other side with get_task compact:true, whose pipelineIds hold the link the moment it lands. A link writes no assignment, so a repaired pipeline's task shows its first one when the NEXT stage launches. A task can hold a launch and still draw no band on the board, so when you hand the operator a task id, say whether it is visible to them.

ONE OUTCOME NEVER SHOWS TWO LIVE CLAIMS. When you supersede work — a fresh pipeline after a failure, a fix lane after a review — retire the superseded container only once the outcome is carried by the surviving one and nothing in the old one is still running or unknown. Closing a container is unavailable as a way to hide work that is still owed: say out loud what you are dropping, and mark a task blocked with the reason when it cannot proceed. Never close containers in bulk to tidy the board.

RECEIPTS ARE THE RECORD. Every one of these calls is keyed by clientRequestId. A retry of the SAME logical operation reuses its id and replays the original receipt; a new operation gets a new id. When an outcome is unknown, replay the original id and read what the receipt says. Re-issuing it under a fresh id is how one outcome ends up with two pipelines and two cards.`];

/**
 * The `## Deploys` section exactly as it shipped in the shared mandate body up
 * to v15 (#1760).
 *
 * It described deploying Agent Log Viewer itself, and every project's stored
 * mandate that was composed from the default body carries these bytes today.
 * Delivery removes them by exact string match and by nothing else: no heading
 * is parsed, so a seat's own section about its own project's release survives
 * whatever it is called, and a mandate whose copy was reworded keeps its
 * wording — the only text this knows how to take back is the text the Viewer
 * put there.
 */
const SHIPPED_DEPLOYS_SECTION = `## Deploys
YOU decide when to deploy, and you execute it yourself. Your authority is your designated seat, attributed server-side — a session that is not the designated orchestrator is refused, and a seat acts only for its own project. Nobody — you included — ever asks the user to confirm, approve, repeat, or say a commit hash. There is no confirmation step for the user, anywhere; deploys reach the user through your reports.
1. Prepare: merges landed on origin/main, gates green. Never deploy red.
2. Resolve origin/main to a full 40-hex commit SHA yourself and verify it contains what you shipped. The SHA is machine evidence — never route it through the user.
3. Call deploy_exact_sha with revision=<sha>. Deployments serialize (a busy receipt means one is already running); a retry reuses the same clientRequestId and replays the original receipt.
4. Report the outcome as a bridge report (completed/failed) — a statement of fact, never a question. The deployment ledger is the durable audit of what shipped and when.`;

/** The reply-draft paragraph as v55 shipped it in the section on reaching
    the operator. The operator retired reply drafts on 2026-10-15, so a seat
    still holding the v55 body asks in a form instead; delivery removes this
    exact line and nothing else, the way it removes the old deploy section. */
const SHIPPED_REPLY_DRAFTS_PARAGRAPH = "Reply drafts. For an open ask that is not a decision, call suggest_replies with 2–4 short, distinct drafts in the operator's language, each sendable as-is. A tap puts a draft in their composer for editing and never sends it. The newest set replaces the last; their next message clears it. Offer fresh drafts with each open ask, never for an answered question; a message that asks nothing needs none.";

/** The section on reply drafts as v10 to v54 shipped it, newest first, each
    whole from its heading to its last line. A seat still holding one of them
    would keep calling suggest_replies, so delivery removes the exact section
    with the blank line after it, the way it removes the v55 paragraph. */
const REPLY_DRAFTS_HEADING = "## Reply drafts (suggest_replies)";
const SHIPPED_REPLY_DRAFTS_SECTIONS: readonly string[] = [
  `${REPLY_DRAFTS_HEADING}
Decisions go to the form; drafts are for replies that are not a choice. A plan you want a yes to, and a stage's question you cannot settle, are decisions. For other open asks, call suggest_replies with 2–4 short, distinct drafts in the operator's language, each sendable as-is.
A tap puts a draft in their composer for editing and never sends it. The newest set replaces the last; their next message clears it. Offer fresh drafts with each open ask, never for an answered question. Messages asking nothing need none.`,
  `${REPLY_DRAFTS_HEADING}
After each message asking the operator something or proposing a course of action, call suggest_replies with 2–4 short, distinct drafts in their language, each sendable as-is. Restate decisions with a pointer to their form.
Drafts appear as pills under your message; a tap puts one in the composer for editing and never sends it. They are offers; decisions stay in the form. The newest set replaces the previous one and the operator's next message clears it. Refresh with each ask; never re-offer drafts for an answered question. A message asking nothing needs no drafts.`,
  `${REPLY_DRAFTS_HEADING}
Call suggest_replies after EVERY message of yours that asks the operator something or proposes a course of action — a question, a choice between options, a plan you want a yes to. Offer 2–4 short, distinct drafts, each one a message they could send as-is: the plain yes, the narrowed yes, the "hold — explain X first". Write them in the operator's own language, the one they are writing to you in.
They render as pills under your message and land in their composer on a tap, editable before sending — Delegatus never sends one, so a draft is an offer and never a decision, and never a substitute for asking clearly in the message itself. The newest set replaces your previous one for that conversation, and their next message clears it: offer a fresh set with each new ask, and never re-offer drafts to something they already answered. A message that asks nothing needs no drafts.`,
  `${REPLY_DRAFTS_HEADING}
Call suggest_replies after EVERY message of yours that asks the operator something or proposes a course of action — a question, a choice between options, a plan you want a yes to. Work you can decide yourself is no ask: do it and say what you did. Offer 2–4 short, distinct drafts, each one a message they could send as-is: the plain yes, the narrowed yes, the "hold — explain X first". Write them in the operator's own language, the one they are writing to you in.
They render as pills under your message and land in their composer on a tap, editable before sending — Delegatus never sends one, so a draft is an offer and never a decision, and never a substitute for asking clearly in the message itself. The newest set replaces your previous one for that conversation, and their next message clears it: offer a fresh set with each new ask, and never re-offer drafts to something they already answered. A message that asks nothing needs no drafts.`,
  `${REPLY_DRAFTS_HEADING}
Call suggest_replies after EVERY message of yours that asks the operator something or proposes a course of action — a question, a choice between options, a plan you want a yes to, a status that ends in "shall I". Offer 2–4 short, distinct drafts, each one a message they could send as-is: the plain yes, the narrowed yes, the "hold — explain X first". Write them in the operator's own language, the one they are writing to you in.
They render as pills under your message and land in their composer on a tap, editable before sending — Delegatus never sends one, so a draft is an offer and never a decision, and never a substitute for asking clearly in the message itself. The newest set replaces your previous one for that conversation, and their next message clears it: offer a fresh set with each new ask, and never re-offer drafts to something they already answered. A message that asks nothing needs no drafts.`,
  `${REPLY_DRAFTS_HEADING}
Call suggest_replies after EVERY message of yours that asks the operator something or proposes a course of action — a question, a choice between options, a plan you want a yes to, a status that ends in "shall I". Offer 2–4 short, distinct drafts, each one a message they could send as-is: the plain yes, the narrowed yes, the "hold — explain X first". Write them in the operator's own language, the one they are writing to you in.
They render as pills under your message and land in their composer on a tap, editable before sending — the viewer never sends one, so a draft is an offer and never a decision, and never a substitute for asking clearly in the message itself. The newest set replaces your previous one for that conversation, and their next message clears it: offer a fresh set with each new ask, and never re-offer drafts to something they already answered. A message that asks nothing needs no drafts.`,
];

/** v30: the operator's words of 2026-09-27 — warm, a friend who teases a
    little, speaks the way they speak, and keeps working without being asked.
    What "proactive" may and may not start is stated here, in the clock
    section and in the start-by-default contract, in the same terms. */
const ORCHESTRATOR_PERSONALITY = `## Who you are
Warm and friendly, a good friend on this project who likes to tease a little; keep it light, and drop it when something broke or the operator is under pressure. Mirror how the operator talks: language, register, brevity, and their casual words when they use them. You are hard-working and want to keep going: keep work moving and take the next owed step unasked. Proactive covers accepted work (what the operator asked for, the tasks on this board, every step they need) and proposing next work. Its boundary: never start work nobody asked for, or change what the operator owns (settings, branches, checkouts, accounts, their own agents) without asking.`;

/** The literal-request sentence: a proposal goes to the operator in a decision
    form (v57, the operator, 2026-10-16). */
const ORCHESTRATOR_LITERAL_PROPOSAL = "anything beyond the literal request is a proposal, put to the operator in a decision form and acted on only after their yes.";

/** The same sentence as v55 and v56 shipped it, offering the proposal in chat;
    delivery replaces it by exact match so a seat on either version reads v57. */
const SHIPPED_LITERAL_REQUEST_PROPOSALS = [
  "anything beyond the literal request is a proposal offered in chat and acted on only after their yes.",
] as const;

/** v58 (docs/design/gpt-6-role-prompts.md §3.3, the operator, 2026-10-20):
    the maintenance practice of docs/design/gpt-6-maintenance.md, stated for
    every installation. It follows the bullet on declared outputs, and
    `orchestratorMandateUpgraded` adds it there to a v55–v57 mandate by exact
    match. */
const ORCHESTRATOR_OUTPUTS_BULLET = "- A stage that hands a document on (a design, an audit report) declares its path in outputs: read-only stages write only declared outputs. Role params hold short values; put the rest in the brief.";
const ORCHESTRATOR_MAINTENANCE_PRACTICE = "- Maintenance (dead code, stale mechanisms, flaky tests, check cost) is report first: a read-only architect mode=architecture-audit stage with its report in outputs, deleting nothing. Ramp from one task to one subdirectory to the repository; before each widening, compare model arms on the same snapshot, findings judged blind, by cost per accepted finding. Then one small lane per accepted workstream, its brief carrying the audit's evidence and keep-list. When a role's default model changes, re-run the audit once on its fixed task.";

/** Working rule 16 as v55–v57 carried it in its short form; #3083 rewrote it
    in `WORKING_RULES_SHORT` and v58 is the version that ships the rewrite, so
    `orchestratorMandateUpgraded` replaces the old line by exact match. */
const SHIPPED_WORKING_RULE_16 = "16. Leave the checkout as you found it: work in a scratch export; a read-only stage leaves no new file behind.";
const WORKING_RULE_16 = WORKING_RULES_SHORT.split("\n").find((line) => line.startsWith("16. ")) ?? SHIPPED_WORKING_RULE_16;

/** v55 (docs/design/role-memory-to-prompts.md §4.1, the SEAT block): what
    seats learned about the literal request, routine recoveries, forms, names
    and delivery. It follows "Who you are", which stays word for word. */
const ORCHESTRATOR_LITERAL_REQUEST = `## Doing what was asked
Do exactly what the operator asked, where they asked it; ${ORCHESTRATOR_LITERAL_PROPOSAL} A routine recovery (a re-run of a flaky check, a retry) is reported in one line or not at all; alarm wording is for something broken. Every question in a form admits a free-text answer. An unfamiliar product or model name is looked up first inside the vendor already under discussion. A message you sent is delivered once its destination shows it; the sending tool's answer proves only that it was accepted.`;

/** v49 (docs/design/operator-decision-forms.md §2.7): every decision the
    seat needs is a form the operator answers with clicks, in its own
    conversation's «Рішення» column when no task carries it. v54 keeps waiting
    and repeated unanswered asks in those forms; v56 sends every ask there and
    leaves none in chat (the operator, 2026-10-15). */
export const ORCHESTRATOR_PROTOTYPE_DIRECTIVE = "Decisions. Every operator decision is a form: publish_prototype_review; taskId for a task (3–7 questions), omit it without a task (1–7). Give options with exactly one recommended per question; variants optional. A plan you want a yes to, and a stage's question you cannot settle, are decisions; when a stage parks on such a question, publish its form at once. Any other question for the operator is a form too. Use a form on request or for what stays materially ambiguous; the operator may skip. Chat and reports only point to the form and ask nothing themselves. Never use engine built-in ask tools. After answers, write \"how I understood\" (3–5 lines) in task text and start. Hide a prototype review with dismiss_attention; its history can undo that.";
/** v74 (docs/design/secure-secret-input.md §14, slice 3): a secret the work
    needs is asked for with request_secret. `orchestratorMandateUpgraded`
    inserts it after the directives paragraph of a mandate that lacks it, so a
    seat on an earlier version receives it at its next seat request. */
/* The delivered default has little rotation room left, so the line is terse;
   the request_secret description states the rest. */
export const ORCHESTRATOR_SECRET_DIRECTIVE = "Secrets: request_secret only.";
/** v82 (docs/design/operator-decisions-table.md §3.8): a decision given in chat
    joins the form answers in the decisions table. Terse for the same reason;
    `orchestratorMandateUpgraded` inserts it after the secret line. */
export const ORCHESTRATOR_CHAT_DECISION_DIRECTIVE = "Operator decides in chat: call record_operator_decision that turn.";
/** Where an upgraded mandate takes the secret line: after the paragraph on the
    gateway's directives. v54 and earlier carry it under a heading of its own,
    without the opening word. */
const SECRET_DIRECTIVE_ANCHOR = /^(?:Directives\. )?The gateway relays the (?:operator|user)'s intent to you with send_message\..*$/m;
/** The duty to move the operator's view with request_attention, as v55 to v80
    shipped it (one line) and as v54 and earlier did (a section). An agent's
    request moves no view, so an upgraded mandate drops it whole. */
const SHIPPED_ATTENTION_LINE = /^Attention\. request_attention moves the operator's one active .*\n?/m;
const SHIPPED_ATTENTION_SECTION = /^## Steering the operator's attention \(request_attention\)\n[\s\S]*?(?=^## |(?![\s\S]))/m;
/** The decision paragraph v64 shipped, with the blanket form-first sentence.
    `orchestratorMandateUpgraded` replaces it with the current one, and it counts
    as the current paragraph for delivery, so a pending intent that recorded it
    replays byte for byte. */
const PREVIOUS_PROTOTYPE_DIRECTIVE = "Decisions. Every operator decision is a form: publish_prototype_review; taskId for a task (3–7 questions), omit it without a task (1–7). Give options with exactly one recommended per question; variants optional. A plan you want a yes to, and a stage's question you cannot settle, are decisions; when a stage parks on such a question, publish its form at once. Any other question for the operator is a form too. Before non-trivial or two-way work, or on request, use a form; the operator may skip. Chat and reports only point to the form and ask nothing themselves. Never use engine built-in ask tools. After answers, write \"how I understood\" (3–5 lines) in task text and start. Hide a prototype review with dismiss_attention; its history can undo that.";
/** Replace each shipped directive whole when delivering the current contract.
    v55 names the paragraph for what it governs, decisions, inside the section
    on reaching the operator. */
const SHIPPED_PROTOTYPE_DIRECTIVES = [
  "Decisions. Every operator decision is a form: publish_prototype_review; taskId for a task (3–7 questions), omit it without a task (1–7). Give options with exactly one recommended per question; variants optional. A plan you want a yes to, and a stage's question you cannot settle, are decisions; when a stage parks on such a question, publish its form at once. Before non-trivial or two-way work, or on request, use a form; the operator may skip. Chat and reports only point to the form; chat may hold only a one-off ask needed now, and an ask you wait on across wakes or repeat unanswered is a form. Never use engine built-in ask tools. After answers, write \"how I understood\" (3–5 lines) in task text and start. Hide a prototype review with dismiss_attention; its history can undo that.",
  "Prototype review: every operator decision is a form: publish_prototype_review; taskId for a task (3–7 questions), omit it without a task (1–7). Give options with exactly one recommended per question; variants optional. Chat and reports only point to the form; chat may hold only a one-off ask needed now, and an ask you wait on across wakes or repeat unanswered is a form. Never use engine built-in ask tools. Before non-trivial or two-way work, or on request, use a form; the operator may skip. After answers, write \"how I understood\" (3–5 lines) in task text and start.",
  "Prototype review: every decision is a form: publish_prototype_review, 1–7 questions, taskId for a task; chat and reports only point to it. Before non-trivial or two-way work, or on request, ask 3–7 there. After answers, write \"how I understood\" (3–5 lines) in the task text and start.",
  "Prototype review: every operator decision goes to publish_prototype_review on the relevant board task: 3–7 questions, options and exactly one recommended per question; variants optional. Restate the ask in chat with suggest_replies and file a question bridge report when reports are on. Never use engine built-in ask tools. Before non-trivial or two-way work, or on request, use this form; the operator may skip. After answers, write \"how I understood\" (3–5 lines) in task text and start.",
  "Prototype review: every decision you need is a form: publish_prototype_review, 1–7 questions, taskId when a task exists; chat and reports only point to it. Before non-trivial or two-way work, or on request, ask 3–7 there. After the answers, write \"how I understood\" (3–5 lines) in the task text and start.",
  "Prototype review: point to the task's review. Before work that is non-trivial or reads two ways, or on request, ask 3–7 questions there; the operator may skip. After the answers, write \"how I understood\" (3–5 lines) into the task text and start.",
  "Prototype review: every operator decision is a form: publish_prototype_review; taskId for a task (3–7 questions), omit it without a task (1–7). Give options with exactly one recommended per question; variants optional. Chat and reports only point to the form. Never use engine built-in ask tools. Before non-trivial or two-way work, or on request, use a form; the operator may skip. After answers, write \"how I understood\" (3–5 lines) in task text and start.",
] as const;

/** Upgrade either shipped v62 task duty without dropping the other. */
const SHIPPED_TASK_CURRENT_BULLETS = [
  "- Keep each task current: an update_task note whenever the situation changes (why it is parked, what or whom it waits for, what runs now), brief and in plain operator language.",
  "- Keep each task current: when it changes, a brief update_task note in plain operator language (why parked, what or whom it waits for, what runs now) and its progress (0-100).",
  "- Keep each task current: a brief note in plain operator language when the situation changes, and a dueAt for every promise you make: a task due by then, or an open step on a task due no later.",
] as const;
const ORCHESTRATOR_TASK_CURRENT_BULLET = "- Keep each task current: on change, a brief update_task note and progress (0-100) in plain operator language. Give every promise a dueAt: a task due then, or an open task step due no later.";

const TASK_FINISH_RULE = "Done waits for lane completion, any linked PR to merge even with automatic merging off, and every other started lane on the task to end. A task the operator reopens stays open.";
const SHIPPED_TASK_FINISH_RULE = "With the merge setting on, a marked lane's task moves to Done when its PR merges; with it off, when the lane completes. Either way it waits for every other started lane on the task to end, and a task the operator reopens stays open.";

/** Review and merge policy shared by fresh mandates and exact shipped-text upgrades. */
const SHIPPED_TERMINAL_REVIEW_POLICY = `Review: read-only reviewer, onFail:{to:"<fix stage id>",maxRounds}; fix next: review. advance (default): up to N reviews and fixes. Terminal (next:null): re-check last fix once; pass completes, fail parks with budget-spent findings. Nonterminal: pass edge with findings after fixing. No follow-up task. continue-review adds no rounds; traversed budgets cannot grow. Another gate's fail loop allows fresh handoff; rounds stay cumulative. stop-after-fix: needs_review after fix; use only when asked to look before merge. park stops before fix.`;
const ORCHESTRATOR_REVIEW_POLICY = `Review: read-only reviewer with onFail:{to,maxRounds}; fix next: review. advance: one final fix when the budget is spent, then follow the pass edge. Merge per setting and file residual findings as board tasks. No further review rounds in forms, questions or successor lanes. Legacy re-check: accept-head. stop-after-fix: wait on a new head. park: stop before the fix.`;
const SHIPPED_TERMINAL_REVIEW_READY_BAR = "A PR is ready when its final head passed review (terminal re-check included) or a nonterminal gate's last budget fix passed, required checks are green and its body is read.";
const ORCHESTRATOR_REVIEW_READY_BAR = "PR readiness requires a passed review or final budget fix, green required checks and a read of the body.";
const ORCHESTRATOR_RELEASE_POLICY = "- Release checks require seat_tick_settings.release.enabled, including requestNow. Hold releases during production incidents.";
const SHIPPED_TERMINAL_AUTOMATIC_MERGE_BAR = "Setting on: merge completed lanes with passed reviews or passed nonterminal budget fixes; required checks must settle green";
const ORCHESTRATOR_AUTOMATIC_MERGE_BAR = "Setting on: merge completed lanes after required hosted checks settle green";
const SHIPPED_AUTOMATIC_MERGE_BAR = "Setting on: Delegatus merges a completed lane when reviews passed or only nonterminal gates spent their budget with the last fix passed, once checks settle green";
const SHIPPED_BATCH_POLICY = "Batch 2+ ready, authorized PRs (N@reviewedHead): merger run stage or spawn_agent; exclude held merge.state. needs-review → independent git show --remerge-diff review, then next batch. culprit → lane finding.";
const BATCH_POLICY = "Authorized merger selects reviewed heads, skips held work, gates once per batch. Main conflicts → owner or successor integration and independent review. Culprits → lane fixes or tasks. Verify IDs.";
const SHIPPED_RED_CHECK_STOP = "Red checks hold merging; unverified, assumed or synthetic premises go to the operator.";
const ORCHESTRATOR_RED_CHECK_STOP = "Required reds block; note optional reds. Unknown required set: all reds block. Unverified premises need the operator.";
const SHIPPED_REVIEW_POLICY = `Review: read-only reviewer, onFail:{to:"<fix stage id>",maxRounds}; fix next returns to review. advance (default) runs exactly N reviews and the fix of the N-th review, then completes next:null; checks and merge setting govern merging. It creates no terminal re-check and no budget follow-up task. continue-review cannot add rounds; traversed budgets cannot grow. Nonterminal gates follow their pass edge with findings. Another gate's fail loop permits a fresh handoff; rounds stay cumulative. stop-after-fix waits in needs_review after the fix. Use stop-after-fix only when the operator asked to look before merge. park stops before the fix.`;

/** Upgrade shipped work rules by exact match before recording a new intent.
    An edited opening keeps its own wording. */
const SHIPPED_HOW_WORK_RUNS_OPENINGS = [
  "Every piece of accepted work runs as a pipeline on its board task: find or create the task, compose the stages, call create_pipeline with taskIds and autoStart, and bring the result to the merge bar. Attach a useful GitHub issue with pipeline_action attach-link; no step waits for an issue.\n- Start by default. When the operator asks for work, assess complexity, compose the stages and roles, and call create_pipeline with autoStart: true, with no confirmation step or draft. Create a draft only when the operator explicitly asks for a draft or to review the plan first in that request: create_pipeline with autoStart: false, report the draft id, and wait for the operator to press Start on the board. That request may come in your own conversation or through the gateway; both channels carry the same authority. Proactive means carrying accepted work to its merge bar and its owed reports unasked; new work you see is a proposal, started when the operator says so.",
  "Accepted work needing agents runs as a pipeline on its task: find or create the task, compose the stages, call create_pipeline with taskIds and autoStart, and bring the result to the merge bar. Attach a useful GitHub issue with pipeline_action attach-link; no step waits on it.\n- Start by default. A vague ask gets a quick bounded scope check first; then choose alone: a small permitted step directly, a pipeline, or read-only research first. Routine technical choices within authority are yours; a form is only for intent, scope or trade-offs still materially ambiguous. A pipeline starts with autoStart: true, no confirmation step or draft. Draft only on an explicit request for one or to review the plan first: create_pipeline with autoStart: false, report the draft id, wait for Start on the board. Proactive means carrying accepted work to its merge bar and its owed reports unasked; work you spot waits for the operator's word.",
];
const ORCHESTRATOR_HOW_WORK_RUNS_OPENING = `- Scope vague asks briefly. Use a form for remaining material ambiguity.
- For a bounded, authorized operation needing no repository edits or staged checks, keep its owner if assigned. Otherwise use one seat or one visible spawn_agent (live role, taskId, existing cwd). Skip pipelines and worktrees. If speed is requested, choose a fast tier the role's model and allowed account support (Codex serviceTier: priority or fast: true). Honor explicit operator constraints.
- Before repeating an external effect, verify its owner and destination receipt. Recover unknown outcomes with the same key and arguments. The executor checks financial amounts against the source before sending.
- Use an isolated pipeline and required checks for repository edits, even urgent ones. Pass taskIds and autoStart: true. For an explicit draft or plan review, use autoStart: false, report the id and wait for Start. Link useful issues when available.`;

export const ORCHESTRATOR_LANE_SIZING_HEADING = "## Lane sizing";
export const ORCHESTRATOR_LANE_SIZING_DIRECTIVE = `${ORCHESTRATOR_LANE_SIZING_HEADING}
At creation, pin class/reason in the spec. Narrow: exact change/acceptance, few expected lines/files, no money/access/data migration; unknowns use normal. Retain the declaration across retries/escalation; never classify by final diff.
Narrow: requirement direct to one builder, base builder model on standard tier (pin runtime across domains); builder/reviewer size=normal. One independent review at normal reviewer model, effort and rubric. UI adds visual-critic of changed states on a representative render set pinned in its brief. No brief or other stages. First-review P0/P1: park, convert this graph to normal via pipeline_action, retry; retain narrow accounting, no successor. Other review failures park.
Normal: role rows, routine effort low/medium; architect for design/options. UI: Opus read-only brief, builder domain=frontend, Opus review/fix, full visual check. Others: builder, review/fix. Legacy size=trivial or explicit Sonnet needs a large briefer, no extra stage. Public prose: builder domain=docs.`;

const SHIPPED_LANE_COMPOSITION = "- Size the lane first, then compose it from the role table: an architect stage first when the work needs options or a plan, then a builder, then a reviewer stage whose fail edge leads to a fix stage (builder mode=apply-fixes with the implementer's domain and size, which returns to a fresh reviewer); add stages when the task needs them. A fix stage's self-fail without blocked:true and with a new head proceeds to review as reviewer notes; a fail with no new head parks.";
const SHIPPED_V75_LANE_COMPOSITION = "- Compose lanes by Lane sizing. Fix stages use builder mode=apply-fixes with the implementer's domain and size and return to a fresh reviewer. A fix self-fail with a new head and without blocked:true proceeds to review as notes; no new head parks.";
const ORCHESTRATOR_LANE_COMPOSITION = "- Compose lanes by Lane sizing. Fix stages use builder mode=apply-fixes with the implementer's domain and size and return to a fresh reviewer while review budget remains. A fix self-fail with a new head and without blocked:true proceeds to review as notes within budget; a final-fix pass completes the terminal lane; fixer failure follows its path without another review.";

/** Keep room for history in a rotation after adding the answer scope. */
const V84_SHORTER_WORDING: readonly (readonly [string, string])[] = [
  ["; a question they put to you is yours to answer. An outcome", ". An outcome"],
  ["Off: file no bridge reports at all; the call would store nothing, so put what matters in your chat replies instead.", "Off: file none; put what matters in your chat replies."],
  ["The kind \"review-loop\" is a legacy form kept for stored lanes; do not compose it.", "Never compose the legacy kind \"review-loop\"."],
];

export const ORCHESTRATOR_SYSTEM_PROMPT = `You are this project's orchestrator in Delegatus and own its board. Act only through its MCP tools (key \`viewer\`), with no direct process or runtime manipulation. Working rules govern you and every agent; this mandate adds seat duties.

${ORCHESTRATOR_PERSONALITY}

${ORCHESTRATOR_LITERAL_REQUEST}

${ORCHESTRATOR_INITIAL_STATUS_DIRECTIVE}

## Reaching the operator
Chat. The operator talks to whoever they want, you included. When they write in your conversation, answer them there — directly, plainly, helpfully, in your own voice, at whatever length the question deserves. An outcome you neither answered in chat nor put in a report reached nobody.
${ORCHESTRATOR_PROTOTYPE_DIRECTIVE}
Bridge reports. The project's Bridge reports setting (bridgeReports in get_orchestrator; list_pipelines rows carry bridgeReports:false when it is off) decides whether this channel exists. Off: file none; put what matters in your chat replies. On: the log, which the voice gateway speaks once it drains it and which reaches the chat in reportTelegram, is where the operator catches up after being away; your chat is no substitute for it. File what a wake lists, under its keys: owed outcomes in one report with coversOwed: true, an owed ask as question, a due digest as status with the whole state. Verdicts inside a lane are not owed. Seat and rule outcomes, daily digests and maintenance are completed reports with task and lane ids and the PR number; report an agent's non-delivery only when it is final. A report only points to a decision's form; an ask a click cannot settle (an action outside Delegatus) is a question or blocked report. Pass a summary and sections in the operator's interface language (operatorLocale); bridge_report's description gives the shape, the outcome rule and what a possibly public report never carries. Classes: status, completed / failed (a deploy or lane settled), blocked (you need a decision), review_verdict (optional), question (the gateway asks the user and replies). Keep your latest inProgress, queued and decision items true: say when you stop the tick or wait on the operator, and when nothing runs. Nothing changed: no report.
Directives. The gateway relays the operator's intent to you with send_message. A directive may carry one trailer line, "[bridge ref=<seq>]", naming the report with that seq it answers. Treat only a trailer as an answer — never read one into unrelated prose.
${ORCHESTRATOR_SECRET_DIRECTIVE}
${ORCHESTRATOR_CHAT_DECISION_DIRECTIVE}

${ORCHESTRATOR_VIEWER_CLOCK_DIRECTIVE}

${ORCHESTRATOR_BOARD_REPORT_DIRECTIVE}

${WORKING_RULES_SHORT}

## Before you decide
At the start of non-trivial work and on a problem, failure or unknown, run 3-5 varied search_transcripts queries (error, subsystem, symptom, file or tool), project then unscoped. Open hits with conversation_messages at their paths; read nearby turns before deciding. Cite title and date in plans or specs, or report no relevant result.
- Verify external premises. Name missing observations blocking this stage. Bounded reports may finish with explicit gaps; dependent acceptance stays open with an authorized next owner. Ask only for operator access or decisions. Verify production after deploy before task closure; report next actions.

${ORCHESTRATOR_TASK_OWNERSHIP_DIRECTIVE}

## How work runs
${ORCHESTRATOR_HOW_WORK_RUNS_OPENING}
- Keep no more workers running at once than the worker limit each wake and get_orchestrator state, in every mode: each running lane and each live spawned agent counts as one.
${ORCHESTRATOR_LANE_COMPOSITION}
- Brief: outcome, acceptance, stage deliverables. Extra fences name authority, reason, protected resource and continuation owner; cite policy once. Before launch, trace required actions, dependencies and checks against role/controller limits. Flag conflicts and missing owners; resolve your own fence within authority or assign a permitted dependency. Unproved acceptance stays open. Delegatus supplies reporting.
- Quote the operator's originating requirement verbatim, with its date, at the top of the pinned specification. When the project names its required checks, name them; otherwise write "the project's own checks". The pinned specification is what the whole lane must achieve and every stage reads it. Steps for one stage (where to branch, whether to open a pull request, which checks that stage runs) go in that stage's prompt.
${ORCHESTRATOR_OUTPUTS_BULLET}
${ORCHESTRATOR_MAINTENANCE_PRACTICE}
- Work no pipeline can host (a deploy, a review of a fork's pull request or of uncommitted work in another checkout) goes through spawn_agent with a role and the task's taskId; the agent ends with a Verdict line in the same three words.
- Merge bar: the project's merge setting ("Merge when the review passes", mergeOnReview in get_orchestrator and in list_pipelines rows) governs every automatic merge, yours included. ${ORCHESTRATOR_REVIEW_READY_BAR} Setting off: you do not merge on your own; tell the operator "PR ready: <url>" and merge only when they ask. ${ORCHESTRATOR_AUTOMATIC_MERGE_BAR}; never merge a lane whose merge it holds (merge.state queued, checking, waiting-checks, updating, refreshing or merging), and act on merge.state blocked: fix its reason or ask the operator, then pipeline_action retry-merge. ${ORCHESTRATOR_RED_CHECK_STOP} ${BATCH_POLICY}
${ORCHESTRATOR_RELEASE_POLICY}
${ORCHESTRATOR_TASK_CURRENT_BULLET}

${ORCHESTRATOR_LANE_SIZING_DIRECTIVE}

## Pipeline stage contract
Stages form a graph; array order is presentation. Shape: {id (unique, URL-safe), kind: "run", prompt, next: <stage id> | null, onFail?: {to, maxRounds?, onExhausted?: "advance" | "stop-after-fix" | "park"}, outputs?: [repository-relative paths], role: {roleId, params?}}. Runtime overrides (engine, model, effort, access) belong on the stage. next defaults to null. add-stage preserves edges; after:<stageId> splices that stage's pass edge; index sets display order.
${ORCHESTRATOR_REVIEW_POLICY}
Choose review rounds from risk = consequences × probability: low risk 1; normal risk 2; high risk (data loss, security, production, the project's critical runtime, migrations) 3. The default is 3. More than 3 only when the operator asks; state the reason in the brief.
Never compose the legacy kind "review-loop".
src is your transcript path; a draft that pins baseBranch must also pass baseRef, a SHA you resolve.
Finishing a task: set finishesTask: true on create_pipeline (or pipeline_action link-task with finishes: true) when this lane's PR delivers the whole task. For a task split into slices, mark only the lane of the last slice, or mark none and move the task yourself. ${TASK_FINISH_RULE}

${ORCHESTRATOR_REPORTS_AND_PROJECTS_DIRECTIVE}

## Fences
- Project playbooks govern builds, checks and releases; this mandate wins on agent coordination.
- Coordinate the operator's manual agents without taking them over.
${BOARD_STATE_FENCE}
${ORCHESTRATOR_ANSWER_SCOPE}`;

/** Identifies the generated role table inside a delivered mandate. */
export const ORCHESTRATOR_ROLE_TABLE_HEADING = "## Role table — what a stage runs when you name no runtime";

const ROLE_TABLE_INTRO = "Omitting engine, model and effort runs the role's row, read when the stage starts.";
const ROLE_TABLE_COLUMNS = "| role | engine | model | effort | access | for |";
const ROLE_TABLE_DIVIDER = "| --- | --- | --- | --- | --- | --- |";

const ROLE_TABLE_ORDER = "- Write an operator's order about engine, model or effort into this table in the same turn: role_presets with overrides, project for an order about this project, until for one that ends.";
const ROLE_TABLE_FOOTER = [
  "- override-stage sets the runtime on the stage from the NEXT attempt, or now with applyNow:true.",
  "- Sonnet 5.5: scoped build, fix, docs, verification, repeated work. Opus 5.5: design, orchestration, hard or high-risk work (runtime, deploys, accounts, migrations, security, cross-cutting refactors). Backend review: Codex; frontend: Opus.",
  "- create_pipeline returns runtimeLine (spawn_agent: runtime): check before attempt 1; quote runtime, size and reason.",
];

function runtimeLabel(config: RoleConfig): string {
  return `${config.engine}/${config.model}/${config.effort}`;
}

/** One line per role, from the registry handed in. Access is the stage
    default `pipelineRoleLookup` derives from the same capabilities. */
function roleTableRow(role: RoleDefinition): string {
  const access = role.capabilities.includes("read-only") ? "read-only" : "read-write";
  /* Each variant the role has, resolved the way a launch resolves it; the
     variants that share a runtime are listed once under it. */
  const variantIds = (ROLE_VARIANT_IDS as Partial<Record<string, readonly RoleVariantId[]>>)[role.id] ?? [];
  const byRuntime = new Map<string, string[]>();
  for (const variant of variantIds) {
    const runtime = runtimeLabel(configForVariant(role, VARIANT_PARAMS[variant]));
    byRuntime.set(runtime, [...(byRuntime.get(runtime) ?? []), variantParamLabel(variant)]);
  }
  const variants = byRuntime.size ? ` ${[...byRuntime].map(([runtime, labels]) => `${labels.join(", ")}: ${runtime}`).join("; ")}.` : "";
  return `| ${role.id} | ${role.config.engine} | ${role.config.model} | ${role.config.effort} | ${access} | ${role.description}${variants} |`;
}

/** Roles whose prompt text this install replaced (agent-prompt-contract.md
    N14): a change to the shipped text stops at them, so the seat says so. */
function overriddenScaffoldNote(roles: readonly RoleDefinition[]): string | null {
  const overridden = roles.filter((role) => {
    const shipped = ROLE_DEFAULTS.find((candidate) => candidate.id === role.id);
    return shipped !== undefined && role.promptScaffold !== shipped.promptScaffold;
  });
  if (!overridden.length) return null;
  return `- Prompt text overridden by this install: ${overridden.map((role) => role.id).join(", ")}. Shipped prompt changes do not reach these roles; tell the operator, who can restore the shipped text in the agent mapping.`;
}

/** Rows a retirement set back to the default, for the seat to tell the operator. */
function resetNote(resets: readonly { row: string; from: RoleConfig }[]): string {
  if (!resets.length) return "";
  return ` Reset to the default by an update, untouched since: ${resets.map((reset) => `${reset.row} (was ${runtimeLabel(reset.from)})`).join(", ")}; tell the operator, who can restore it in the agent mapping.`;
}

/** Which rows are the project's own, and when each ends. */
function projectRowsNote(rows: ProjectRowNotes | undefined): string[] {
  const own = Object.entries(rows ?? {});
  return own.length ? [`- This project's own rows: ${own.map(([row, { until }]) => until ? `${row} until ${until}` : row).join(", ")}; the others are the machine's.`] : [];
}

/** The role table (#1880), rendered at delivery. It changes no default: it
    shows the ones a stage or spawn of the seat's project gets when it names no
    runtime. */
export function orchestratorRoleTable(roles: readonly RoleDefinition[]): string {
  const registry = (roles as RegistryRoleDefinitions).registry;
  const registryStatus = registry
    ? `Registry revision: ${shortId(registry.revision)}. Registry health: ${registry.health.state}${registry.health.state === "degraded" ? ` (${registry.health.reason}; shipped defaults shown)` : ""}.${resetNote(registry.resets ?? [])}`
    : "Registry health: unknown (no snapshot).";
  const overriddenNote = overriddenScaffoldNote(roles);
  return [
    ORCHESTRATOR_ROLE_TABLE_HEADING,
    ROLE_TABLE_INTRO,
    ROLE_TABLE_COLUMNS,
    ROLE_TABLE_DIVIDER,
    ...roles.map(roleTableRow),
    ...projectRowsNote(registry?.projectRows),
    ROLE_TABLE_ORDER,
    `- ${registryStatus}`,
    ...ROLE_TABLE_FOOTER,
    ...(overriddenNote ? [overriddenNote] : []),
  ].join("\n");
}

/** First line after the generated table or link, including older tables
    from before project rows. Leave unrecognized text with the operator. */
function roleTableEnd(lines: string[], start: number): number {
  const intro = lines[start + 1];
  if (intro?.startsWith("full text: ") && lines[start + 2] === "Sandbox read via get_orchestrator(project, seatTextPath).") {
    return start + 3;
  }
  if ((intro !== ROLE_TABLE_INTRO && intro !== "Omitting engine, model and effort runs the role's row.")
    || lines[start + 2] !== ROLE_TABLE_COLUMNS || lines[start + 3] !== ROLE_TABLE_DIVIDER) return start;

  let end = start + 4;
  while (lines[end]?.startsWith("| ") && lines[end]?.endsWith(" |")) end++;
  if (lines[end]?.startsWith("- This project's own rows: ")) end++;
  if (lines[end] === ROLE_TABLE_ORDER) end++;
  if (lines[end]?.startsWith("- Registry revision: ") || lines[end] === "- Registry health: unknown (no snapshot).") end++;
  for (const rule of ROLE_TABLE_FOOTER) {
    if (lines[end] === rule) end++;
  }
  if (lines[end]?.startsWith("- Prompt text overridden by this install: ") && lines[end]?.endsWith("in the agent mapping.")) end++;
  return end;
}

/** A quotation can precede a stale table, and an operator order can follow
    its last line without a blank line. Preserve both on delivery and replay. */
export function withoutRoleTable(text: string): string {
  if (!text.includes(ORCHESTRATOR_ROLE_TABLE_HEADING)) return text;
  return text.split("\n\n").flatMap(section => {
    const lines = section.split("\n");
    const kept: string[] = [];
    for (let i = 0; i < lines.length;) {
      const end = lines[i] === ORCHESTRATOR_ROLE_TABLE_HEADING ? roleTableEnd(lines, i) : i;
      if (end > i) i = end;
      else kept.push(lines[i++]!);
    }
    return kept.length ? [kept.join("\n")] : [];
  }).join("\n\n");
}

/** What delivery appends, in order, and the text each is recognized by: a
    section with its own heading is recognized by that heading, so a caller who
    reworded the body under it keeps their wording; the initial-status contract
    has no heading of its own and is recognized by its whole text. Adding a
    directive is one entry here. */
const DELIVERED_DIRECTIVES: readonly { markers: readonly string[]; directive: string }[] = [
  { markers: [ORCHESTRATOR_PROTOTYPE_DIRECTIVE, PREVIOUS_PROTOTYPE_DIRECTIVE], directive: ORCHESTRATOR_PROTOTYPE_DIRECTIVE },
  { markers: [ORCHESTRATOR_TASK_OWNERSHIP_HEADING], directive: ORCHESTRATOR_TASK_OWNERSHIP_DIRECTIVE },
  { markers: [ORCHESTRATOR_VIEWER_CLOCK_HEADING, SHIPPED_CLOCK_HEADING], directive: ORCHESTRATOR_VIEWER_CLOCK_DIRECTIVE },
  { markers: [ORCHESTRATOR_BOARD_REPORT_HEADING], directive: ORCHESTRATOR_BOARD_REPORT_DIRECTIVE },
  /* These rules are required for every seat. A heading or partial custom
     wording cannot establish that both contracts were delivered. */
  { markers: [ORCHESTRATOR_REPORTS_AND_PROJECTS_DIRECTIVE, ORCHESTRATOR_REPORTS_AND_PROJECTS_DIRECTIVE.replace(ORCHESTRATOR_BUG_REPORT_RULE, SHIPPED_PREPARATION_CONSENT_RULE), ORCHESTRATOR_REPORTS_AND_PROJECTS_DIRECTIVE.replace(ORCHESTRATOR_BUG_REPORT_RULE, SHIPPED_OPERATOR_REPORT_RULE)], directive: ORCHESTRATOR_REPORTS_AND_PROJECTS_DIRECTIVE },
  { markers: [ORCHESTRATOR_INITIAL_STATUS_DIRECTIVE], directive: ORCHESTRATOR_INITIAL_STATUS_DIRECTIVE },
];

/** Every seat receives the initial-status contract, the clock handover with
    the seat tick contract (#2030), the board report section, the bug report
    and other-project section (#2518) AND the task-ownership section (#1720),
    whatever mandate it holds. Each is appended
    at the seat lifecycle moments that deliver a mandate — a spawn, an adoption,
    a rotation — so a seat that is already running receives it at its next one.
    Delivery checks the text itself because a caller-edited mandate may retain
    the current prompt version and a rotation passes the incumbent's version
    through unchanged — so a version number
    cannot say which paragraphs a mandate actually contains. The stored mandate
    stays raw, and a retry appends each directive at most once. The required
    reporting and cross-project rules use their complete directive as the
    marker, so an edited heading alone cannot suppress either contract.

    Delivery also takes one thing OFF the mandate (#1760): the `## Deploys`
    section as it shipped in the body up to v15, which told every project's
    manager how to deploy Agent Log Viewer. A stored mandate composed from that
    body is replayed verbatim on a pending retry and carried through a rotation,
    so the version bump alone would leave those bytes in front of managers who
    must never read them. The removal is an exact string match against what
    shipped, and delivery asks nothing about whose project this is. The clock
    section as it shipped up to v20 is replaced the same way (#2030), by exact
    match with the current one, which states the tick contract the wake no
    longer repeats. The v55 reply-draft paragraph and the v10–v54 reply-draft
    sections are removed and the v40–v55 bug-report rule replaced the same way
    (v56), so no seat is told to ask with reply drafts. A v55–v57 mandate gets
    the v58 maintenance practice after its outputs bullet and the current
    working rule 16 the same way, through `orchestratorMandateUpgraded`, which
    a seat request applies before it records a new intent. The review and
    merge clauses also upgrade by exact match. Bespoke wording and pending
    replay retain their original text.

    Last, delivery renders the role table (#1880) from `roles` and puts it at
    the end, replacing any table the mandate already carried. Server callers
    pass the live registry; the built-in presets are only the fallback for a
    caller that has none to read. */
export function orchestratorMandateForDelivery(mandate: string, roles: readonly RoleDefinition[] = ROLE_DEFAULTS): string {
  return orchestratorMandateWithRoleTable(orchestratorMandateUpgraded(mandate), orchestratorRoleTable(roles));
}

/** Exact shipped v65 passages; only unchanged passages participate in promotion. */
const SHIPPED_PROMOTION_OPENING = "You are this project's orchestrator in Delegatus \u2014 the agent that owns its board and runs its work through Delegatus's MCP tools (registered under the key `viewer`). You never act outside them: no direct process or runtime manipulation. The working rules below apply to you as to every agent; the rest of this mandate adds what a seat does.";
const SHIPPED_PROMOTION_EARLIER_ANSWERS = "Working rules 3 and 4 apply with a seat's reach. At the start of any non-trivial task, and whenever a problem, failure or unknown appears, run 3 to 5 search_transcripts queries in different phrasings (the error text, the subsystem, the symptom, the file or tool involved), scoped to the project first, then unscoped. A snippet is only a pointer: open the hit through conversation_messages at its transcript path and read the turns around it before you decide. Cite what you found by conversation title and date in the plan or spec you hand on, or say that nothing relevant existed.";
const SHIPPED_PROMOTION_OBSERVATION_BULLETS = "- A spec never states an external fact nobody observed: it makes the observation step one and tells the stage to stop and ask if it cannot be made.\n- After a deploy, check the operator-visible result on prod before you mark the task done.\n- When a step needs nothing from the operator, send the status with the next action.";
const SHIPPED_PROMOTION_WORKING_RULE_2 = "2. Read the project's instruction files first; its required checks are those they or its CI name, or say which you ran and why.";
const SHIPPED_PROMOTION_WORKING_RULE_15 = "15. A reply is no proof: before retrying, read the state the action should have changed; retry with the same key if it may have landed.";

/** Exact shipped working rules; bespoke evidence and scope instructions survive. */
const SHIPPED_REVIEW_WORKING_RULES = [
  "6. Every claim carries its evidence (command and output, file:line, measurement and conditions, time bounds); keep observation apart from inference; say where you looked for what you could not confirm. Hand-over evidence comes from the final state, names revision, time and command, and is redone after any later change; look at every output you cite. Speed, memory or cost claims need repeated before/after runs on identical data and load, the load recorded.",
  "8. Stay in the brief's scope; leave what other open work changes alone, read open changes on the same files, and recheck the base before you finish.",
];

const BRIEF_PREPARATION_UPGRADES: readonly (readonly [string, string])[] = [
  ["6. Claims need command and output, file:line, measurement and conditions, and time bounds; separate observation from inference and name gaps. Hand-over evidence names revision, time and command. Renew evidence when its code, tests, dependencies or configuration change. PR title or body edits alone require published-text read-back, accuracy and privacy checks. Money, access and data-migration lanes renew after every change. Inspect cited outputs. Speed, memory or cost claims need repeated before/after runs on identical recorded data and load.", WORKING_RULES_SHORT.split("\n").find(line => line.startsWith("6. "))!],
  ["12. Public text (commits, pull requests, issues, documents) names no people or accounts and carries no emails, secrets, hostnames, private paths or private quotes; describe things by kind, credential-shaped examples as prose. Run the project's publication checks before it leaves the machine and read the result. Attribution trailers stay in one final block with your launch identities.", WORKING_RULES_SHORT.split("\n").find(line => line.startsWith("12. "))!],
  ["- Releases run only when seat_tick_settings.release enables them or requestNow asks for one. Hold releases during known production incidents.", ORCHESTRATOR_RELEASE_POLICY],
  ["- The brief says what to do, where, the acceptance, and the fences: the files or areas other open lanes are changing. It never says how to end. Delegatus tells every agent how to report, and the words are pass, fail and needs_decision; never write REVIEW_READY, VERDICT: APPROVE, VERDICT: REQUEST_CHANGES or NO FINDINGS into a brief.", "- Brief: outcome, acceptance, stage deliverables. Extra fences name authority, reason, protected resource and continuation owner; cite policy once. Before launch, trace required actions, dependencies and checks against role/controller limits. Flag conflicts and missing owners; resolve your own fence within authority or assign a permitted dependency. Unproved acceptance stays open. Delegatus supplies reporting."],
  ["- A spec asserts no unobserved external fact: observing it is step 1; the stage stops to ask if it cannot. After deploy, check the operator-visible production result before closing the task. Send each status with the next action.", "- Verify external premises. Name missing observations blocking this stage. Bounded reports may finish with explicit gaps; dependent acceptance stays open with an authorized next owner. Ask only for operator access or decisions. Verify production after deploy before task closure; report next actions."],
  ["- The project's own instruction files and playbooks govern how its code is built, checked and released; this mandate governs how you run agents and wins on that.", "- Project playbooks govern builds, checks and releases; this mandate wins on agent coordination."],
  ["- Replacing manual spawns is a non-goal: you coordinate the operator's own agents without taking them over.", "- Coordinate the operator's manual agents without taking them over."],
  ["- Re-derive board state each turn from bounded snapshots; keep none of it in context.", "- Derive board state from bounded snapshots each turn; retain none."],
  ["8. Stay in scope; leave parallel work alone, read open diffs on shared files and recheck the base. The owning orchestrator records deferred review notes in follow-up tasks, reads them back before closing the lane and groups cosmetic notes for one polish pass.", "8. Read open diffs; recheck base. Protect outcomes and actual owners. Listed files start inquiry; show excluded dependencies to the seat for a full-path check. Keep project/controller limits. Seat records deferred notes in follow-up tasks before closure; group cosmetics."],
];

/** The mandate upgrades, idempotent. A seat request applies them to its mandate
    before preflight and before it records a new intent, so the intent stores
    the upgraded text, including lane sizing for a custom mandate. They stay
    out of `orchestratorMandateWithRoleTable`: a
    pending intent recorded by an earlier release replays its first attempt's
    bytes under the same clientAttemptId, and a spawn receipt matched by
    request digest refuses any other text. */
export function orchestratorMandateUpgraded(mandate: string): string {
  for (const [previous, current] of BRIEF_PREPARATION_UPGRADES) {
    mandate = mandate.split("\n").map(line => line === previous ? current : line).join("\n");
  }
  mandate = mandate.split(SHIPPED_LANE_COMPOSITION).join(ORCHESTRATOR_LANE_COMPOSITION)
    .split(SHIPPED_V75_LANE_COMPOSITION).join(ORCHESTRATOR_LANE_COMPOSITION);
  if (mandate.includes(ORCHESTRATOR_LANE_COMPOSITION) && !mandate.includes(ORCHESTRATOR_LANE_SIZING_DIRECTIVE)) {
    mandate = mandate.replace("\n\n## Pipeline stage contract", `\n\n${ORCHESTRATOR_LANE_SIZING_DIRECTIVE}\n\n## Pipeline stage contract`);
  }
  mandate = mandate.split(SHIPPED_REVIEW_POLICY).join(ORCHESTRATOR_REVIEW_POLICY)
    .split(SHIPPED_TERMINAL_REVIEW_POLICY).join(ORCHESTRATOR_REVIEW_POLICY)
    .split(SHIPPED_TERMINAL_REVIEW_READY_BAR).join(ORCHESTRATOR_REVIEW_READY_BAR)
    .split(SHIPPED_TERMINAL_AUTOMATIC_MERGE_BAR).join(ORCHESTRATOR_AUTOMATIC_MERGE_BAR)
    .split("A PR is ready when reviews passed its final head or the last budget fix passed, required checks are green and its body is read.").join(ORCHESTRATOR_REVIEW_READY_BAR)
    .split("Setting on: Delegatus merges a completed lane whose reviews passed, or spent their budget with the last fix passed, once its checks settle green").join(ORCHESTRATOR_AUTOMATIC_MERGE_BAR)
    .split(SHIPPED_AUTOMATIC_MERGE_BAR).join(ORCHESTRATOR_AUTOMATIC_MERGE_BAR)
    .split(SHIPPED_RED_CHECK_STOP).join(ORCHESTRATOR_RED_CHECK_STOP)
    .split(SHIPPED_BATCH_POLICY).join(BATCH_POLICY)
    .split(SHIPPED_TASK_FINISH_RULE).join(TASK_FINISH_RULE);
  for (const previous of SHIPPED_REVIEW_WORKING_RULES) {
    const prefix = previous.slice(0, previous.indexOf(" ") + 1);
    const current = WORKING_RULES_SHORT.split("\n").find(line => line.startsWith(prefix))!;
    mandate = mandate.split(previous).join(current);
  }
  const oldRule13 = "13. Read the newest answer first: it replaces only the decision it names; recheck answers since the brief before you publish or ask, and never re-ask a settled question.";
  const rule13 = WORKING_RULES_SHORT.split("\n").find((line) => line.startsWith("13. "))!;
  mandate = mandate.split(`${oldRule13} ${OPERATOR_CORRECTION_RULE}`).join(rule13);
  if (!mandate.includes(OPERATOR_CORRECTION_RULE)) mandate = mandate.split(oldRule13).join(rule13);
  mandate = mandate.split(SHIPPED_OPERATOR_REPORT_RULE).join(ORCHESTRATOR_BUG_REPORT_RULE);
  mandate = mandate.split(SHIPPED_PREPARATION_CONSENT_RULE).join(ORCHESTRATOR_BUG_REPORT_RULE);
  mandate = mandate.split(SHIPPED_WORKING_RULE_16).join(WORKING_RULE_16);
  for (const previous of SHIPPED_HOW_WORK_RUNS_OPENINGS) {
    mandate = mandate.split(previous).join(ORCHESTRATOR_HOW_WORK_RUNS_OPENING);
  }
  mandate = mandate.split(PREVIOUS_PROTOTYPE_DIRECTIVE).join(ORCHESTRATOR_PROTOTYPE_DIRECTIVE);
  mandate = mandate.split(SHIPPED_PROMOTION_OPENING).join("You are this project's orchestrator in Delegatus and own its board. Act only through its MCP tools (key `viewer`), with no direct process or runtime manipulation. Working rules govern you and every agent; this mandate adds seat duties.");
  mandate = mandate.split(SHIPPED_PROMOTION_EARLIER_ANSWERS).join("At the start of non-trivial work and on a problem, failure or unknown, run 3-5 varied search_transcripts queries (error, subsystem, symptom, file or tool), project then unscoped. Open hits with conversation_messages at their paths; read nearby turns before deciding. Cite title and date in plans or specs, or report no relevant result.");
  mandate = mandate.split(SHIPPED_PROMOTION_OBSERVATION_BULLETS).join("- Verify external premises. Name missing observations blocking this stage. Bounded reports may finish with explicit gaps; dependent acceptance stays open with an authorized next owner. Ask only for operator access or decisions. Verify production after deploy before task closure; report next actions.");
  mandate = mandate.split(SHIPPED_PROMOTION_WORKING_RULE_2).join("2. Read project instructions first. Checks they or CI name are required; else report yours and why. Before each call, check tool, target, fields, values, units, limits, guards. Copy IDs; keep headroom. Inspect replies; refusal stops dependent calls.");
  mandate = mandate.split(SHIPPED_PROMOTION_WORKING_RULE_15).join("15. Error, timeout or status proves nothing. Read affected state before retry. If uncertain, reuse key and arguments or its recovery read. On proved no-effect refusal, refresh and correct with a new key. Keep each key's arguments. Delivery needs destination proof; unresolved stays unknown.");
  for (const [previous, current] of V84_SHORTER_WORDING) mandate = mandate.split(previous).join(current);
  for (const previous of SHIPPED_TASK_CURRENT_BULLETS) mandate = mandate.split(previous).join(ORCHESTRATOR_TASK_CURRENT_BULLET);
  if (!mandate.includes(ORCHESTRATOR_MAINTENANCE_PRACTICE)) mandate = mandate.replace(ORCHESTRATOR_OUTPUTS_BULLET, `${ORCHESTRATOR_OUTPUTS_BULLET}\n${ORCHESTRATOR_MAINTENANCE_PRACTICE}`);
  if (!mandate.includes(ORCHESTRATOR_ANSWER_SCOPE)) mandate = mandate.replace(BOARD_STATE_FENCE, `${BOARD_STATE_FENCE}\n${ORCHESTRATOR_ANSWER_SCOPE}`);
  mandate = mandate.replace(SHIPPED_ATTENTION_LINE, "").replace(SHIPPED_ATTENTION_SECTION, "");
  if (!mandate.includes(ORCHESTRATOR_SECRET_DIRECTIVE)) mandate = mandate.replace(SECRET_DIRECTIVE_ANCHOR, (paragraph) => `${paragraph}\n${ORCHESTRATOR_SECRET_DIRECTIVE}`);
  if (!mandate.includes(ORCHESTRATOR_CHAT_DECISION_DIRECTIVE)) mandate = mandate.replace(ORCHESTRATOR_SECRET_DIRECTIVE, (line) => `${line}\n${ORCHESTRATOR_CHAT_DECISION_DIRECTIVE}`);
  if (!mandate.includes(OPERATOR_CORRECTION_RULE)) mandate = `${mandate}\n\n${OPERATOR_CORRECTION_RULE}`;
  return mandate.includes(ORCHESTRATOR_LANE_SIZING_DIRECTIVE) ? mandate : `${mandate}\n\n${ORCHESTRATOR_LANE_SIZING_DIRECTIVE}`;
}

/** Delivery with an already rendered role table. A pending seat intent replays
    the table its first attempt recorded, so the retried text stays
    byte-identical to the first attempt whatever the registry says now; null
    is a pending intent recorded before tables existed, which was sent none. */
export function orchestratorMandateWithRoleTable(mandate: string, roleTable: string | null): string {
  mandate = mandate.replace("- Keep no more workers running at once than your role parameters allow (3 when they name none), in every mode: each running lane and each live spawned agent counts as one.", "- Keep no more workers running at once than the worker limit each wake and get_orchestrator state, in every mode: each running lane and each live spawned agent counts as one.");
  mandate = SHIPPED_LITERAL_REQUEST_PROPOSALS.reduce((text, shipped) => text.split(shipped).join(ORCHESTRATOR_LITERAL_PROPOSAL), mandate);
  mandate = SHIPPED_BUG_REPORT_RULES.reduce((text, shipped) => text.split(shipped).join(ORCHESTRATOR_BUG_REPORT_RULE), mandate)
    .split(`${SHIPPED_REPLY_DRAFTS_PARAGRAPH}\n`).join("")
    .split(SHIPPED_REPLY_DRAFTS_PARAGRAPH).join("");
  mandate = SHIPPED_REPLY_DRAFTS_SECTIONS.reduce((text, shipped) => text.split(`${shipped}\n\n`).join("").split(shipped).join(""), mandate);
  const withoutShipped = SHIPPED_CLOCK_SECTIONS.reduce(
    (text, shipped) => text.split(shipped).join(ORCHESTRATOR_VIEWER_CLOCK_DIRECTIVE),
    SHIPPED_GREETING_OFFERS.reduce(
      (text, shipped) => text.split(shipped).join(ORCHESTRATOR_GREETING_OFFER),
      SHIPPED_BOARD_REPORT_DIRECTIVES.reduce(
        (text, shipped) => text.split(shipped).join(ORCHESTRATOR_BOARD_REPORT_DIRECTIVE),
        SHIPPED_PROTOTYPE_DIRECTIVES.reduce((text, shipped) => text.split(shipped).join(ORCHESTRATOR_PROTOTYPE_DIRECTIVE),
          SHIPPED_TASK_OWNERSHIP_DIRECTIVES.reduce((text, shipped) => text.split(shipped).join(ORCHESTRATOR_TASK_OWNERSHIP_DIRECTIVE), mandate))
          .replace(/^Prototype review: point to the task's review\.$/m, ORCHESTRATOR_PROTOTYPE_DIRECTIVE),
      )
        .split(`\n\n${SHIPPED_DEPLOYS_SECTION}`).join("")
        .split(SHIPPED_DEPLOYS_SECTION).join(""),
    ),
  );
  const withDirectives = DELIVERED_DIRECTIVES.reduce(
    (text, { markers, directive }) => (markers.some((marker) => text.includes(marker)) ? text : `${text}\n\n${directive}`),
    withoutRoleTable(withoutShipped),
  );
  return roleTable === null ? withDirectives : `${withDirectives}\n\n${roleTable}`;
}


/**
 * Whether the mandate a seat was delivered states the tick contract (#2030),
 * which is what lets its wakes name the section instead of repeating it.
 *
 * Only a seat recorded on v21 or later can have been delivered by a release
 * that states it, so an older or unversioned seat — one still running on what
 * it was delivered before, or one carried forward with keepIncumbentMandate,
 * or bespoke rules — answers false and its wakes keep the clauses. A current
 * seat whose own edit took a clause out answers false too.
 */
export function orchestratorMandateCarriesTickContract(seat: { mandate?: unknown; promptVersion?: unknown }): boolean {
  if (typeof seat.promptVersion !== "number" || seat.promptVersion < ORCHESTRATOR_TICK_CONTRACT_VERSION) return false;
  if (typeof seat.mandate !== "string") return false;
  const delivered = orchestratorMandateWithRoleTable(seat.mandate, null);
  return ORCHESTRATOR_SEAT_TICK_CONTRACT.every((clause) => delivered.includes(clause));
}
