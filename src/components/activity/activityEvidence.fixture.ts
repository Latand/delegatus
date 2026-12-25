import path from "node:path";

import type { AgentSourceRead } from "@/lib/activity/agentSource";
import type { HostReport, HumanInputRead } from "@/lib/activity/hostSources";
import type { HumanInput } from "@/lib/activity/humanInput";
import { HOUR_MS, MINUTE_MS, REQUEST_KINDS, zonedDays, type AgentConversation, type Interval, type Surface } from "@/lib/activity/method";
import { ActivityMemberForbidden, activityResponse, type ActivityRequestViewer, type RosterMember } from "@/lib/activity/report";
import { ActivityStore } from "@/lib/activity/store";
import { EVIDENCE_MEMBERS, EVIDENCE_TZ, markTokenBackfill, seedTokenEvidence } from "@/lib/activity/tokenEvidence.fixture";
import { activityTokensResponse } from "@/lib/activity/tokenReport";

/*
 * The answers the Activity page is drawn with in the browser driver: invented
 * work counted by the product's own functions, so every figure on a frame is
 * one the server could answer. Thirteen projects with a long tail and one
 * long name, four people, a heavy Monday, an empty weekend with night runs, a
 * workday with agent work and no input, a second host unread for two days,
 * and no input read before the last 160 days.
 */

/** Thursday 17 December 2026, 17:20 in Kyiv. */
export const ACTIVITY_NOW = Date.UTC(2026, 11, 17, 15, 20);

/** `team`: the owner of four. `solo`: one person, everything read. `member`:
    a member who may not choose. `unread`: agents ran and no input was read.
    `empty`: everything read and nothing in it. `fresh`: the same before the
    tokens have been counted. `many`: the team with thirty more projects.
    `counting`: the team while older transcripts are still being counted.
    `elsewhere`: the team with Codex work outside this machine. */
export type ActivityWorld = "elsewhere" | "team" | "solo" | "member" | "unread" | "empty" | "fresh" | "many" | "counting";

const NAMES: ReadonlyArray<[string, string]> = [
  ["orchard-client", "Orchard Client"], ["lantern-api", "lantern-api"], ["harbor-ledger", "Harbor Ledger: звірка й розрахунки з постачальниками"],
  ["kestrel-cli", "kestrel-cli"], ["atlas-docs", "Atlas Docs"], ["mesa-infra", "mesa-infra"], ["tidewater-app", "Tidewater"],
  ["bramble-etl", "bramble-etl"], ["pebble-ui", "pebble-ui"], ["sorrel-bot", "Щавель, бот підтримки"], ["fennel-site", "fennel-site"],
  ["cobalt-auth", "cobalt-auth"], ["juniper-notes", "juniper-notes"], ["quill-docs", "Quill Docs"], ["marten-sync", "marten-sync"],
  ["juniper-web", "juniper-web"], ["osprey-etl", "osprey-etl"], ["tamarack-ui", "Tamarack UI"], ["wren-infra", "wren-infra"],
];
const MANY = ["amber", "birch", "cedar", "dune", "ember", "flint"].flatMap((first) => ["gateway", "console", "worker", "docs", "mobile"].map((second) => `${first}-${second}`));
const STAGE_PROJECTS = ["orchard-client", "harbor-ledger"];
const [ADA, BO, CY] = EVIDENCE_MEMBERS.map(([id]) => id) as [string, string, string];
const DEE = "m_dee000000000000000000000000000";
const ROSTER: RosterMember[] = [
  { id: ADA, name: "Ada Quill", color: "violet", initials: "AQ", status: "active" },
  { id: BO, name: "Bo Tern", color: "teal", initials: "BT", status: "active" },
  { id: CY, name: "Кирило Верболозенко-Марлоу", color: "amber", initials: "КВ", status: "active" },
  { id: DEE, name: "Dee Fennimore", color: "coral", initials: "DF", status: "active" },
];

type Session = [at: string, minutes: number, project: string, host: "ws" | "stage", surface?: Surface];
type Run = [at: string, minutes: number, project: string];
interface Plan { sessions: Session[]; runs: Run[] }

const WEEK: Record<"normal" | "heavy" | "flagged" | "lower" | "saturday" | "sunday" | "today", Plan> = {
  normal: {
    sessions: [["08:10", 95, "orchard-client", "stage"], ["09:50", 70, "lantern-api", "ws"], ["11:05", 45, "harbor-ledger", "ws", "phone"], ["13:00", 110, "orchard-client", "ws"], ["15:00", 55, "kestrel-cli", "ws"], ["16:00", 50, "lantern-api", "ws", "terminal"], ["17:05", 25, "fennel-site", "ws"]],
    runs: [["00:20", 200, "lantern-api"], ["08:10", 150, "orchard-client"], ["13:00", 130, "orchard-client"], ["15:00", 70, "kestrel-cli"], ["16:00", 60, "lantern-api"], ["21:30", 120, "tidewater-app"], ["22:00", 70, "bramble-etl"]],
  },
  heavy: {
    sessions: [["07:40", 110, "orchard-client", "stage"], ["09:35", 80, "harbor-ledger", "stage"], ["11:00", 60, "lantern-api", "ws"], ["12:10", 95, "orchard-client", "ws", "phone"], ["13:50", 85, "lantern-api", "ws"], ["15:20", 60, "atlas-docs", "ws"], ["16:25", 55, "mesa-infra", "ws"], ["17:25", 50, "kestrel-cli", "ws", "terminal"], ["18:20", 40, "harbor-ledger", "ws"], ["19:05", 30, "cobalt-auth", "ws"]],
    runs: [["01:00", 210, "lantern-api"], ["07:40", 180, "orchard-client"], ["09:35", 120, "harbor-ledger"], ["12:10", 110, "orchard-client"], ["13:50", 150, "lantern-api"], ["15:20", 110, "atlas-docs"], ["16:25", 40, "mesa-infra"], ["20:00", 150, "tidewater-app"], ["22:10", 60, "pebble-ui"]],
  },
  flagged: { sessions: [], runs: [["00:30", 135, "tidewater-app"], ["10:00", 55, "kestrel-cli"]] },
  lower: {
    sessions: [["09:55", 55, "lantern-api", "ws"], ["11:00", 45, "kestrel-cli", "ws"], ["14:00", 60, "lantern-api", "ws"], ["15:30", 70, "lantern-api", "ws", "terminal"], ["17:00", 30, "atlas-docs", "ws"]],
    runs: [["01:00", 95, "harbor-ledger"], ["11:00", 80, "kestrel-cli"], ["14:00", 110, "lantern-api"], ["18:00", 50, "lantern-api"], ["20:10", 30, "mesa-infra"], ["22:00", 35, "sorrel-bot"]],
  },
  saturday: { sessions: [], runs: [["01:00", 240, "lantern-api"], ["11:30", 50, "orchard-client"], ["19:00", 80, "tidewater-app"]] },
  sunday: { sessions: [], runs: [["02:00", 180, "atlas-docs"], ["14:10", 40, "bramble-etl"]] },
  today: {
    sessions: [["08:40", 35, "atlas-docs", "ws"], ["09:15", 100, "orchard-client", "stage"], ["11:00", 55, "harbor-ledger", "ws"], ["13:05", 90, "orchard-client", "ws"], ["14:40", 50, "juniper-notes", "ws", "phone"], ["16:00", 80, "lantern-api", "ws"]],
    runs: [["02:30", 100, "atlas-docs"], ["09:00", 180, "orchard-client"], ["13:05", 120, "orchard-client"], ["16:00", 95, "lantern-api"]],
  },
};

const clock = (at: string) => { const [h, m] = at.split(":").map(Number); return (h! * 60 + m!) * MINUTE_MS; };

function generated(weekday: number, seed: number): Plan {
  let state = seed >>> 0;
  const random = () => ((state = (state * 1664525 + 1013904223) >>> 0) / 4294967296);
  const hhmm = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  const pick = (list: readonly string[]) => list[Math.floor(random() * list.length)]!;
  const runs: Run[] = [];
  if (random() < 0.6) runs.push([hhmm(30 + Math.floor(random() * 120)), 60 + Math.floor(random() * 150), pick(["lantern-api", "tidewater-app", "atlas-docs", "sorrel-bot"])]);
  if (weekday === 0 || weekday === 6) return { sessions: [], runs };
  const weighted = ["orchard-client", "orchard-client", "orchard-client", "lantern-api", "lantern-api", "tidewater-app", "tidewater-app", "harbor-ledger", "kestrel-cli", "kestrel-cli", "mesa-infra", "cobalt-auth", "fennel-site", "atlas-docs"];
  const sessions: Session[] = [];
  let at = 8 * 60 + Math.floor(random() * 60);
  const count = 2 + Math.floor(random() * 4);
  for (let index = 0; index < count && at < 19 * 60; index += 1) {
    const project = pick(weighted);
    const minutes = 40 + Math.floor(random() * 80);
    sessions.push([hhmm(at), minutes, project, STAGE_PROJECTS.includes(project) && random() < 0.5 ? "stage" : "ws", random() < 0.2 ? "phone" : undefined]);
    if (random() < 0.8) runs.push([hhmm(at), minutes + Math.floor(random() * 60), project]);
    at += minutes + 10 + Math.floor(random() * 70);
  }
  return { sessions, runs };
}

const INPUT_DAYS = 160;
/** The Sunday of 25 hours, a working one. */
const CLOCKS_CHANGE = "2026-10-25";

function history(now: number) {
  const days = zonedDays(now, 366, EVIDENCE_TZ);
  const today = days.length - 1;
  const weekday = (index: number) => new Date(`${days[index]!.date}T12:00:00Z`).getUTCDay();
  const heavy = days.findLastIndex((_, index) => index < today && weekday(index) === 1);
  const inputs: HumanInput[] = [];
  const agents: AgentConversation[] = [];
  let count = 0;
  days.forEach((day, index) => {
    const plan = index === today ? WEEK.today
      : index === today - 2 ? WEEK.flagged
        : index === today - 1 ? WEEK.lower
          : index >= today - 6 && weekday(index) === 6 ? WEEK.saturday
            : index >= today - 6 && weekday(index) === 0 ? WEEK.sunday
              : index === heavy || day.date === CLOCKS_CHANGE ? WEEK.heavy
                : index >= today - 6 ? WEEK.normal
                  : generated(weekday(index), index * 7919);
    const say = (at: number, project: string, host: string, author: string, surface: Surface) => {
      if (at > now) return;
      count += 1;
      inputs.push({ ids: [`i${count}`], at, host, source: host === "stage" ? "transcripts" : "ledger", project, kind: REQUEST_KINDS[count % 9 < 6 ? 0 : count % REQUEST_KINDS.length]!, surface, hash: null, author });
    };
    if (index >= days.length - INPUT_DAYS) for (const [at, minutes, project, host, surface] of plan.sessions) {
      for (let offset = 0; offset < minutes; offset += 6) say(day.start + clock(at) + offset * MINUTE_MS, project, host, ADA, surface ?? "desktop");
    }
    /* The rest of the team: Bo most workdays, Cy now and then, Dee on the
       second host alone. */
    if (index >= days.length - INPUT_DAYS && weekday(index) % 6 !== 0) {
      for (let offset = 0; offset < 170 - (index % 5) * 22; offset += 7) say(day.start + 10 * HOUR_MS + offset * MINUTE_MS, index % 2 ? "tidewater-app" : "kestrel-cli", "ws", BO, "desktop");
      if (index % 3 === 0) for (let offset = 0; offset < 80; offset += 7) say(day.start + 14 * HOUR_MS + offset * MINUTE_MS, "sorrel-bot", "ws", CY, "phone");
    }
    plan.runs.forEach(([at, minutes, project], run) => {
      const start = day.start + clock(at);
      if (start >= now) return;
      agents.push({ key: `a${index}-${run}`, project, engine: run % 3 === 1 ? "codex" : "claude", role: ["builder", "reviewer", "orchestrator", "none", "architect"][(index + run) % 5]!,
        pipelineId: run % 2 ? null : `7f3a${String(index).padStart(4, "0")}`, stageId: run % 2 ? null : ["build", "review"][run % 3 % 2]!, activity: [{ start, end: Math.min(now, start + minutes * MINUTE_MS) }] });
      if (minutes > 120) agents.push({ key: `b${index}-${run}`, project, engine: "codex", role: "reviewer", pipelineId: null, stageId: null, activity: [{ start: start + 20 * MINUTE_MS, end: Math.min(now, start + (minutes - 30) * MINUTE_MS) }] });
    });
  });
  return { days, inputs, agents, inputFrom: days[days.length - INPUT_DAYS]!.start, unread: { start: days[today - 2]!.start, end: days[today]!.start } };
}

/** Answers GET /api/activity and GET /api/activity/tokens for one world. */
export function activityEvidence(scratch: string, now = ACTIVITY_NOW) {
  const past = history(now);
  const names = new Map([...NAMES, ...MANY.map((name) => [name, name] as [string, string])]);
  /* A short run a day for each of the thirty. */
  const more: AgentConversation[] = MANY.map((project, index) => {
    const start = past.days[past.days.length - 2 - index % 5]!.start + (6 + index % 12) * HOUR_MS;
    return { key: `m${index}`, project, engine: index % 2 ? "codex" : "claude", role: "builder", pipelineId: null, stageId: null, activity: [{ start, end: start + (15 + index * 4) * MINUTE_MS }] };
  });
  const store = (name: string) => path.join(scratch, `${name}.sqlite`);
  for (const [name, pending] of [["counted", 0], ["counting", 48e6]] as const) {
    seedTokenEvidence(store(name), now);
    markTokenBackfill(store(name), pending);
  }
  ActivityStore.open(store("empty")).close();
  markTokenBackfill(store("empty"), 0);
  const tokenFile = (world: ActivityWorld) => store(world === "empty" || world === "fresh" || world === "counting" ? world : "counted");
  const owned = (world: ActivityWorld) => world === "team" || world === "many" || world === "counting" || world === "elsewhere";
  const nothing = (world: ActivityWorld) => world === "empty" || world === "fresh";
  const viewer = (world: ActivityWorld): ActivityRequestViewer => ({
    mode: owned(world) || world === "member" ? "team" : "solo",
    memberId: owned(world) ? ADA : world === "member" ? BO : null,
    canChoose: world !== "member",
  });
  const humanInputs = (world: ActivityWorld) => (window: Interval, _now: number, asked?: { everyone?: boolean; memberId: string | null }): HumanInputRead => {
    const read = world !== "unread" && !nothing(world);
    const ws: Interval[] = read || nothing(world) ? [{ start: nothing(world) ? 0 : past.inputFrom, end: now }] : [];
    const team = owned(world) || world === "member";
    const stage: Interval[] = !read ? [] : world === "solo" ? ws : [{ start: past.inputFrom, end: past.unread.start }, { start: past.unread.end, end: now }];
    const source = (covered: Interval[], kind: "ingest" | "pull"): HostReport["sources"][number] => ({
      source: kind, state: covered.length ? "read" : "pending", scope: "all", covered, inputs: 420,
      excluded: { "stage-template": 214, "agent-message": 96, notification: 31 }, exportedAt: null, readAt: covered.length ? now - 4 * MINUTE_MS : null, error: kind === "pull" && world !== "solo" ? "unreachable" : null,
    });
    const host = (id: string, label: string, local: boolean, projects: "all" | string[], covered: Interval[]): HostReport => ({
      host: id, label, local, configured: true, projects, since: null, sources: [source(covered, local ? "ingest" : "pull")], unknownAuthors: world === "team" ? (local ? 1 : 2) : 0, configurationGap: false,
      ...(local ? {} : { memberScoped: false }),
    });
    const hosts = nothing(world) ? [host("ws", "Workstation", true, "all", ws)] : [host("ws", "Workstation", true, "all", ws), host("stage", "Stage", false, STAGE_PROJECTS, stage)];
    return {
      inputs: !read ? [] : past.inputs.filter((input) => input.at >= window.start && input.at <= window.end
        && (team ? asked?.everyone || input.author === asked?.memberId : input.author === ADA)).map((input) => team ? input : { ...input, author: "operator" }),
      coverage: hosts.map((entry) => ({ host: entry.host, projects: entry.projects, since: null, covered: entry.sources[0]!.covered })),
      hosts, config: "ok", unknownAuthors: world === "team" ? 3 : 0, operator: team ? ADA : "operator",
    };
  };
  const time = async (request: Request, world: ActivityWorld): Promise<Response> => {
    try {
      /* Where no input was read the agents come from the search index, which holds all of them; the record starts with the input. */
      const read = world === "unread" ? past.agents : past.agents.filter((agent) => agent.activity[0]!.start >= past.inputFrom);
      const agents: AgentSourceRead = { agents: nothing(world) ? [] : world === "many" ? [...read, ...more] : read, index: { available: true, indexedAtMs: now - 6 * MINUTE_MS }, local: world === "unread" ? "index" : "ingest" };
      return Response.json(await activityResponse(new URL(request.url).searchParams, {
        now: () => now,
        settings: () => ({ tz: EVIDENCE_TZ, billable: world === "team" ? ["orchard-client", "harbor-ledger"] : [], workdays: [1, 2, 3, 4, 5] }),
        humanInputs: humanInputs(world),
        agents: () => agents,
        canonicalProject: (project) => project,
        projectNames: async () => names,
        roster: () => owned(world) || world === "member" ? ROSTER : [],
      }, viewer(world)));
    } catch (error) {
      if (error instanceof ActivityMemberForbidden) return Response.json({ code: error.code }, { status: 403 });
      throw error;
    }
  };
  const tokens = async (request: Request, world: ActivityWorld): Promise<Response> => {
    try {
      const body = await activityTokensResponse(new URL(request.url).searchParams, viewer(world), {
        now: () => now,
        file: () => tokenFile(world),
        tz: () => EVIDENCE_TZ,
        aliases: () => ({}),
        canonical: (project) => project,
        projectNames: async () => names,
        roster: () => owned(world) ? ROSTER.map((member) => ({ id: member.id, name: member.name, color: member.color, initials: member.initials, self: member.id === ADA })) : [],
        accounts: () => new Map([["claude:default", "Claude · Main"], ["claude:claude-b", "Claude · Second"], ["codex:default", "Codex · Main"]]),
      });
      /* One account was read, a second was not. The estimate is of whole accounts, so a project has none. */
      return Response.json(world === "elsewhere" && !body.scope ? { ...body, codexOutside: { accounts: [{ days: [{ tokens: 8_400_000 }, { tokens: 3_300_000 }] }, { days: null }] } } : body);
    } catch (error) {
      if (error instanceof ActivityMemberForbidden) return Response.json({ code: error.code }, { status: 403 });
      throw error;
    }
  };
  return { time, tokens };
}
