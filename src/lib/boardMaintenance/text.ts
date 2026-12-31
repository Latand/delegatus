import { redactMonitorText } from "@/lib/monitor/redact";
import { detectedVerdict } from "@/lib/spawnNotice/sweep";
import type { MaintenanceRun, MaintenanceRunLog, MaintenanceAttention, MaintenanceLeftAlone, MaintenanceSeatHandoff, MaintenanceFailureKind, MaintenanceTriage } from "./types";
import { workEvidenceLines, type TaskWorkEvidence } from "./evidence";
import { maintenanceDecision } from "./decision";
export { maintenanceDecision } from "./decision";

export function parseMaintenanceReport(text: string): Pick<MaintenanceRunLog, "attention" | "leftAlone" | "seat" | "verdict"> {
  const attention: MaintenanceAttention[] = [];
  const leftAlone: MaintenanceLeftAlone[] = [];
  const seat: MaintenanceSeatHandoff[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(attention|left|seat):\s*(.+)$/i.exec(line);
    if (!match) continue;
    const [id, body, ...options] = match[2].split(" | ").map(s => redactMonitorText(s.trim()).slice(0, 300));
    if (!/^(?:[a-f0-9]{8,32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.test(id) || !body) continue;
    if (match[1].toLowerCase() === "seat") {
      if (seat.length < 200 && options.length === 1 && options[0]) {
        seat.push({ taskId: id, reason: body, action: options[0] });
      }
      continue;
    }
    const last = options.at(-1);
    const nextStep = last?.startsWith("waits:") ? last.slice(6).trim() : undefined;
    const choices = (nextStep ? options.slice(0, -1) : options).filter(Boolean).slice(0, 3);
    if (match[1].toLowerCase() === "attention" && maintenanceDecision({ taskId: id, text: body, options: choices, nextStep })) {
      if (attention.length < 40) attention.push({ taskId: id, text: body, options: choices, nextStep });
    } else if (leftAlone.length < 200) leftAlone.push({ taskId: id, reason: body });
  }
  return { attention, leftAlone, seat, verdict: detectedVerdict(text) as MaintenanceRunLog["verdict"] };
}
/** How many lanes the triage closed and how many stand for the seat, or null
    when it found nothing. */
export function triageCounts(triage: MaintenanceTriage | undefined): { closed: number; seat: number } | null {
  if (!triage) return null;
  const counts = { closed: triage.closed.length, seat: triage.seat.length + triage.seatOmitted };
  return counts.closed || counts.seat ? counts : null;
}
/** The one list the seat receives: what was closed and which lanes stand for it,
    oldest first, bounded. The verbose settings read holds every row. */
export function stuckLaneItemLabel(triage: MaintenanceTriage): string {
  const onMain = triage.closed.filter(row => row.rule === "on-main").length;
  const prefix = `stuck lanes: board maintenance closed ${triage.closed.length} (${onMain} already on the base branch, ${triage.closed.length - onMain} stale)${triage.closed.length ? ` [${triage.closed.slice(0, 5).map(row => row.pipelineId).join(", ")}${triage.closed.length > 5 ? ", …" : ""}]` : ""}; ${triage.seat.length + triage.seatOmitted} stand for you${triage.seat.length ? ", oldest first: " : "."}`;
  const rows: string[] = [];
  let length = prefix.length;
  for (const row of triage.seat) {
    const text = `${row.pipelineId} ${row.state} since ${row.since.slice(0, 10)} — ${row.reason.slice(0, 100)}`;
    if (length + text.length + 2 > 1_200) break;
    rows.push(text);
    length += text.length + 2;
  }
  const rest = triage.seat.length + triage.seatOmitted - rows.length;
  return `${prefix}${rows.join("; ")}${rest ? `; and ${rest} more` : ""}${triage.error ? ` Triage did not finish: ${triage.error}` : ""} seat_tick_settings verbose holds the full list.`;
}
export function maintenanceCardDetails(run: MaintenanceRun): string {
  return `Delegatus board maintenance run ${run.runId}.\nStarted by the seat tick of ${run.project} at ${run.claimedAt}; interval ${run.intervalHours} h. Delegatus manages this card: closed and hidden on success, blocked on failure. Run log: seat_tick_settings verbose, maintenance.lastRunLog.`;
}
export function maintenanceCardText(locale: "uk" | "en", run: MaintenanceRun, timeZone?: string): string {
  const time = (at: string) => new Intl.DateTimeFormat("en-GB", { timeZone, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(at)).replace(",", "").replace(/(\d{2})\/(\d{2})/, "$1.$2");
  /* The time leads: it is what tells two runs apart, and a narrow column cuts a
     title from the right. */
  const title = `${time(run.claimedAt)} · ${locale === "uk" ? "Обслуговування дошки" : "Board maintenance"}`;
  const lanes = triageCounts(run.log.triage);
  const stuck = !lanes ? "" : locale === "uk" ? `\nЗупинені конвеєри: закрито ${lanes.closed}, передано оркестратору ${lanes.seat}.` : `\nStopped lanes: closed ${lanes.closed}, ${lanes.seat} left for the orchestrator.`;
  if (run.state === "failed") {
    /* The runtime the refused launch ran on; a record from before it was kept is a Codex one. */
    const engineName = run.failure?.engine === "claude" ? "Claude" : "Codex";
    const reasons: Record<MaintenanceFailureKind, string> = {
      "no-account": `немає доступного акаунта ${engineName} для цього проєкту`, "no-repository": "не знайдено теку репозиторію проєкту", "launch-refused": "Delegatus відмовив у запуску", "launch-failed": "агент не запустився", "host-died": "процес агента зупинився посеред роботи", "turn-error": "агент завершився з помилкою", "agent-fail": "агент не зміг завершити перевірку", "needs-decision": "потрібне рішення оператора", "timed-out": "агент не завершив роботу за 90 хвилин",
    };
    const reasonsEn: Record<MaintenanceFailureKind, string> = {
      "no-account": `no ${engineName} account is available for this project`, "no-repository": "the project's repository folder was not found", "launch-refused": "Delegatus refused the launch", "launch-failed": "the agent did not start", "host-died": "the agent's process stopped mid-run", "turn-error": "the agent ended with an error", "agent-fail": "the agent could not finish the review", "needs-decision": "a decision from the operator is needed", "timed-out": "the agent did not finish within 90 minutes",
    };
    const next = time(new Date(Date.parse(run.launchedAt ?? run.claimedAt) + run.intervalHours * 3_600_000).toISOString());
    const decision = run.failure!.kind === "needs-decision" ? `\n${run.failure!.detail}` : "";
    return locale === "uk" ? `${title}\nНе вдалося: ${reasons[run.failure!.kind]}.${decision}\nВстиг змінити ${run.counts.tasks} задач. Наступна спроба — не раніше ${next}.${stuck}`
      : `${title}\nFailed: ${reasonsEn[run.failure!.kind]}.${decision}\nChanged ${run.counts.tasks} tasks. Next attempt no earlier than ${next}.${stuck}`;
  }
  if (run.state === "succeeded") {
    const c = run.counts;
    const summary = locale === "uk" ? `Готово: змінено ${c.tasks} задач, ${c.writes} записів (статуси — ${c.status}, закрито — ${c.closed}, нових — ${c.created}, тексти — ${c.text}, описи — ${c.details}, вигляд — ${c.looks}).` : `Done: ${c.tasks} tasks changed in ${c.writes} writes (status ${c.status}, closed ${c.closed}, created ${c.created}, text ${c.text}, details ${c.details}, looks ${c.looks}).`;
    const decisions = run.log.attention.filter(maintenanceDecision);
    const attention = decisions.length ? `${locale === "uk" ? "Потребує вашої уваги" : "For your attention"} (${decisions.length}):\n${decisions.slice(0, 12).map(a => `— ${a.taskId}: ${a.text.slice(0, 200)}${a.options.length ? ` (${a.options.join(" / ")})` : ""}`).join("\n")}` : locale === "uk" ? "Нічого не потребує вашої уваги." : "Nothing needs your attention.";
    return `${title}\n${summary}${stuck}\n${attention}`;
  }
  return locale === "uk" ? `${title}\nDelegatus запустив агента, який перевіряє відкриті задачі проєкту: пайплайни, агентів, PR і те, чи робота справді йде. Він виправляє статуси, дописує новини для людини та фіксує прогрес і встановлює дати для решти роботи. Після роботи тут з’явиться підсумок і картка зникне з дошки.`
    : `${title}\nDelegatus started an agent that checks this project's open tasks, pipelines, agents and pull requests. It corrects statuses, writes news for the operator and records progress and sets dates for remaining work. When it finishes, a summary appears here and the card leaves the board.`;
}
export function maintenanceBrief(input: { run: MaintenanceRun; previous: MaintenanceRun | null; previousCardText: string | null; seatTaskIds: string[]; productionLine: string; mergeOnReview: boolean; evidence: TaskWorkEvidence[]; openCount: number; now: number; waiting?: { operator: number; lines: string[] } }): string {
  const { run, previous } = input;
  const boundedList = (heading: string, lines: string[], bound: number, overflow = "seat_tick_settings verbose reads the full record") => {
    let result = heading + "\n";
    for (let i = 0; i < lines.length; i++) {
      if (result.length + lines[i].length > bound - 100) { result += `and ${lines.length - i} more (${overflow})\n`; break; }
      result += lines[i] + "\n";
    }
    return result;
  };
  const section = previous ? [
    `Previous run ${previous.runId}: ${previous.state}, ended ${previous.endedAt}, card ${previous.taskId}.`,
    `Card summary: ${(input.previousCardText ?? "unread").slice(0, 600)}`,
    boundedList(`Changed (${previous.counts.writes}; ${previous.log.omittedChanges} omitted; ${previous.log.logGaps} log gaps):`, previous.log.changes.map(c => `- ${c.taskId} ${c.tool}: ${c.fields.join(", ")}${c.statusFrom ? ` ${c.statusFrom} → ${c.statusTo}` : ""}${c.titleTo ? ` title ${c.titleFrom ?? "new"} → ${c.titleTo}` : ""}`), 2600),
    boundedList(`Asked (${previous.log.attention.filter(maintenanceDecision).length}):`, previous.log.attention.filter(maintenanceDecision).map(a => `- ${a.taskId} | ${a.text} | ${a.options.join(" | ")}`), 1400),
    boundedList(`Handed to the seat (${previous.log.seat.length}):`, previous.log.seat.map(a => `- ${a.taskId} | ${a.reason} | ${a.action}`), 1400),
    boundedList(`Left alone (${previous.log.leftAlone.length}):`, previous.log.leftAlone.map(a => `- ${a.taskId} | ${a.reason}`), 1000),
  ].join("\n") : "No earlier run for this project.";
  const completion = `Project mergeOnReview: ${input.mergeOnReview ? "on" : "off"}; confirm the current setting with get_orchestrator. ${input.mergeOnReview ? "When on, all pull requests merged means Done, provided nothing promised remains open and no pipeline or live agent remains." : "When off, an open task in a project that ships by deploy stays open until its merged work is deployed, unless no deploy is needed."} Never reopen an existing Done task only because deployment is pending or unread. Deployment progress belongs in its note: "Змерджено #N. Чекає деплою." while pending; "Розгорнуто <sha>" after a successful deploy containing the merge (localize to the operator's interface language). For a partly shipped outcome, follow step 6c. Reopening requires new evidence such as a reverted PR.`;
  const waiting = input.waiting ? "\n" + boundedList(
    `Waiting routing Delegatus measured (${input.waiting.operator} need the operator, ${input.waiting.lines.length} routed to the seat or agents):`,
    input.waiting.lines, 10_000, "continue the Waiting inventory with list_tasks and get_task",
  ) : "";
  const lanes = triageCounts(run.log.triage);
  const triaged = !lanes ? "" : `\nDelegatus triaged stopped lanes before you started: it closed ${lanes.closed} and handed ${lanes.seat} to the seat as one list (${run.log.triage!.closed.slice(0, 20).map(row => row.pipelineId).join(", ") || "none closed"}). Report a seat line only for a task decision it does not carry.`;
  return `Board maintenance run ${run.runId} for project ${run.project}.\nRepository: ${run.repoDir}\nYour run's card: ${run.taskId}. Delegatus manages it.\nThe orchestrator seat's card: ${input.seatTaskIds.join(", ") || "none found; confirm with get_orchestrator"}.\nProduction: ${input.productionLine} ${completion}\nThis run started ${run.claimedAt}. The previous run started ${previous?.claimedAt ?? "never"}; use it as updatedSince for the done-task check.\n\n${section}\nThe record is history. Confirm every decision from current state.\nWork evidence Delegatus measured at ${new Date(input.now).toISOString()}, for ${input.evidence.length} of ${input.openCount} open tasks. Confirm before you act:\n${workEvidenceLines(input.evidence, input.now).map(l => `- ${l}`).join("\n")}${waiting}${triaged}`;
}
export function maintenanceItemLabel(run: Pick<MaintenanceRun, "state" | "endedAt" | "failure" | "counts" | "log" | "claimedAt" | "launchedAt" | "intervalHours">, seatEntries = run.log.seat ?? []): string {
  const c = run.counts;
  const decisions = run.log.attention.filter(maintenanceDecision);
  const seat = run.log.seat ?? [];
  const handoffs = seatEntries.length ? ` For the seat (${seat.length} total): ${seatEntries.map(a => `${a.taskId}: ${a.reason.slice(0, 100)} — ${a.action.slice(0, 300)}`).join(". ")}.` : "";
  if (run.state === "failed") {
    const prefix = `board maintenance failed ${run.endedAt}: ${run.failure?.kind}: ${run.failure?.detail}. ${c.tasks} task(s) changed in ${c.writes} write(s) (status ${c.status}, closed ${c.closed}, created ${c.created}, text ${c.text}, details ${c.details}, looks ${c.looks}); for the operator (${decisions.length}): `;
    const attention = decisions.slice(0, 5).map(a => `${a.taskId}: ${a.text}${a.options.length ? ` [${a.options.join(" / ")}]` : ""}`).join("; ");
    const tail = ` The card stays blocked; next run after ${new Date(Date.parse(run.launchedAt ?? run.claimedAt) + run.intervalHours * 3_600_000).toISOString()}. Full list: seat_tick_settings verbose.`;
    return prefix + attention.slice(0, Math.max(0, 1200 - prefix.length - handoffs.length - tail.length)) + handoffs + tail;
  }
  const prefix = `board maintenance finished ${run.endedAt}; ${c.tasks} task(s) changed in ${c.writes} write(s) (status ${c.status}, closed ${c.closed}, created ${c.created}, text ${c.text}, details ${c.details}, looks ${c.looks}); for the operator (${decisions.length}): `;
  const tail = " File routine outcomes as completed reports. Ask the operator only for an unresolved choice that blocks the next step; apply the seat's mandate first. seat_tick_settings verbose holds the full list.";
  return prefix + decisions.slice(0, 5).map(a => `${a.taskId}: ${a.text}${a.options.length ? ` [${a.options.join(" / ")}]` : ""}`).join("; ").slice(0, Math.max(0, 1200 - prefix.length - handoffs.length - tail.length)) + handoffs + tail;
}
