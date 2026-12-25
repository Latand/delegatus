import type { Database } from "bun:sqlite";
import { parseSqliteJson } from "@/lib/sqliteReadAttribution";
import { keyOrder, mergedRows } from "./ruleMarks";
import type { PanelCursor, PanelPage, PanelPass } from "./rolePanel";
import { passEndedAt, passProject, unfinishedPassRows } from "./rolePanelSchema";
import type { PanelContext } from "./rulePanelLists";
import { CHANGE_KINDS, type RuleLeftReason, type RuleState, type StoredChangeKind } from "./roleTypes";

/* What happened to the learned rules, newest first. The narrow change rows
   (ruleFactsSchema.ts) give the order, the ids and the curator's reasons; the
   rule rows give the words. A curator run is one entry, however many levels
   and calls it had. */

export type ChangeFilter = "added" | "reworded" | "removed";
type Wording = { rule: string; why: string };
/** One rule and what happened to it. The words are those that the change left. */
export type PanelChange = Wording & {
  did: StoredChangeKind; at: string;
  /** `server` is a rule that left because its level ran out of room. */
  by: "agent" | "operator" | "curator" | "server";
  scope: string; id: string;
  /** Whether the rule is in use now. */
  state: RuleState;
  /** Whose work the rule, or its new wording, came from. */
  roleId?: string | null; stageId?: string;
  before?: Wording;
  /** An earlier wording was brought back. */
  returned?: true;
  reason?: RuleLeftReason;
  /** The curator's reason for this change. */
  note?: string;
  into?: { id: string; rule: string };
  /** Null when that level belongs to another project. */
  from?: string | null; to?: string | null;
  parts?: string[];
};
export type PanelRun = PanelPass & {
  /** False when another project's curator reached this project's shared levels.
   * Its counts and its failure then stay with that project. */
  own: boolean;
  /** Counted over the levels this project shows. */
  groups: Partial<Record<StoredChangeKind, { count: number; items: PanelChange[] }>>;
  /** The run gave a level's rules another order. */
  reordered?: true;
};
export type PanelChangeEntry = { kind: "change"; at: string; change: PanelChange } | { kind: "run"; at: string; run: PanelRun }
  /** A run that broke off before it changed anything. */
  | { kind: "broken"; at: string; pass: PanelPass };

const PAGE_ITEMS = 30;
/** Change rows one read takes from the store before it hands back a continuation. */
export const CHANGE_ROWS = 512;
const RUN_SAMPLES = 2;
const RUN_PAGE = 32;
/** Rules of a run one read looks up, those of other projects among them. */
export const RUN_ROWS = 256;

const kindOf = (did: number) => CHANGE_KINDS[did]!, placeOf = (did: StoredChangeKind) => CHANGE_KINDS.indexOf(did);
type ChangeRow = { change_key: string; scope: string; at: string; by: "agent" | "operator" | "curator"; did: number; rule_id: string; version: string | null; detail: string | null; note: string | null };
type Held = Wording & { id: string; scope: string; state: RuleState; versionOf: string | null; reason: RuleLeftReason | null; note: string | null;
  curatedAt: string | null; changedAt: string; importedVersions: number | null; roleId: string | null; origin: string | null; stageId: string | null;
  revisedBy: { by: string; at: string; revertedTo?: string; source?: { roleId?: string | null; stageId?: string } } | null };
/** `last` is the rule's last rewording in a run that worded it more than once. */
type Change = ChangeRow & { last?: ChangeRow };

function changeReader({ db, scope }: PanelContext) {
  const row = db.query<{ fields: string }, [string]>(`SELECT json_object('id', json_extract(value_json,'$.id'), 'scope', json_extract(value_json,'$.scope'),
      'rule', json_extract(value_json,'$.rule'), 'why', json_extract(value_json,'$.why'), 'state', json_extract(value_json,'$.state'),
      'versionOf', json_extract(value_json,'$.versionOf'), 'reason', json_extract(value_json,'$.reason'), 'note', json_extract(value_json,'$.note'),
      'curatedAt', json_extract(value_json,'$.curatedAt'), 'changedAt', json_extract(value_json,'$.changedAt'), 'importedVersions', json_extract(value_json,'$.importedVersions'), 'roleId', json_extract(value_json,'$.source.roleId'),
      'origin', json_extract(value_json,'$.source.origin'), 'stageId', json_extract(value_json,'$.source.stageId'),
      'revisedBy', json_remove(json_extract(value_json,'$.revisedBy'), '$.source.occurrences')) AS fields
    FROM state_rows WHERE collection='role_memory' AND row_key=? AND json_valid(value_json)`);
  const place = db.query<{ position: number }, [string, string]>(`SELECT position FROM role_memory_panel_members INDEXED BY role_memory_panel_wording
    WHERE owner_key >= 'r:' AND owner_key < 'r;' AND owner_key=? AND member_id=?`);
  const member = db.query<{ id: string }, [string, number]>("SELECT member_id AS id FROM role_memory_panel_members WHERE owner_key=? AND position=?");
  const size = db.query<{ count: number }, [string]>("SELECT coalesce(max(position) + 1, 0) AS count FROM role_memory_panel_members WHERE owner_key=?");
  const displacedBy = db.query<{ change_key: string }, [string]>("SELECT change_key FROM role_memory_rule_changes WHERE version=? ORDER BY change_key LIMIT 1");
  const departure = db.query<{ reason: RuleLeftReason }, [string, string]>(`SELECT json_extract(left.value, '$.reason') AS reason
    FROM state_rows r, json_each(r.value_json, '$.departures') AS left
    WHERE r.collection='role_memory' AND r.row_key=? AND json_extract(left.value, '$.at')=? LIMIT 1`);
  const held = new Map<string, Held | null>();
  const stored = (id: string) => {
    if (!held.has(id)) {
      const found = row.get(`r:${id}`);
      held.set(id, found ? parseSqliteJson(found.fields, db) as Held : null);
    }
    return held.get(id)!;
  };
  /** A rule this project shows. Anything else is named nowhere. */
  const visible = (id: string) => { const rule = stored(id); return rule && !rule.versionOf && scope(rule.scope) !== null ? rule : null; };
  const wording = ({ rule, why }: Wording): Wording => ({ rule, why });
  const earlier = (id: string, position: number) => { const found = member.get(`r:${id}`, position); return found ? stored(found.id) : null; };
  /** The words a rule had once `at` was over: those that the first later edit
   * displaced, or the present ones. The displaced wordings stand in order of
   * time, after those that an import brought and that were never in force here, so a rule reworded a thousand times is asked for about ten of them. */
  const wordsAfter = (rule: Held, at: string, key: string): Held => {
    const count = size.get(`r:${rule.id}`)!.count;
    let low = Math.min(rule.importedVersions ?? 0, count), high = count;
    while (low < high) { const middle = (low + high) >> 1; if ((earlier(rule.id, middle)?.changedAt ?? "") < at) low = middle + 1; else high = middle; }
    for (; low < count; low++) {
      const version = earlier(rule.id, low);
      if (!version) continue;
      /* Of two writes in one instant, the entry each stands in says which came first. */
      const displaced = version.changedAt === at ? displacedBy.get(version.id)?.change_key : undefined;
      if (version.changedAt > at || displaced && keyOrder(displaced.slice(0, displaced.lastIndexOf(" ")), key.slice(0, key.lastIndexOf(" "))) > 0) return version;
    }
    return rule;
  };
  const read = (change: Change): PanelChange | null => {
    const rule = visible(change.rule_id), shown = scope(change.scope);
    if (!rule || shown === null) return null;
    const { at, rule_id: id } = change, did = kindOf(change.did);
    let text = rule, before: Held | null = null;
    if (did === "reworded") {
      before = stored(change.version!);
      if (!before || before.versionOf !== id) return null;
      const position = place.get(`r:${id}`, (change.last ?? change).version!)?.position;
      text = position === undefined ? rule : earlier(id, position + 1) ?? rule;
    } else text = wordsAfter(rule, at, change.change_key);
    const reason = did === "removed" ? departure.get(`r:${id}`, at)?.reason ?? (rule.changedAt === at ? rule.reason : null) : null;
    const into = did === "joined" && change.detail ? visible(change.detail) : null;
    const revision = did === "reworded" && text.revisedBy?.at === (change.last ?? change).at ? text.revisedBy : null;
    const author = revision?.source ?? (did === "added" ? { roleId: rule.roleId, stageId: rule.stageId ?? rule.origin ?? undefined } : null);
    const parts = did === "split" ? (JSON.parse(change.detail ?? "[]") as string[]).filter(part => part !== id && visible(part)) : null;
    const [from, to] = did === "moved" ? JSON.parse(change.detail!) as [string, string] : [];
    /* An entry from before reasons were kept there leaves the one on the rule, while it is still of that call. */
    const note = (change.last ?? change).note ?? (change.by === "curator" && did !== "restored" && rule.curatedAt === at ? rule.note : null);
    return {
      did, at, by: reason === "budget" ? "server" : change.by, scope: shown, id, state: rule.state, ...wording(text),
      ...(author ? { roleId: author.roleId ?? null, ...(author.stageId ? { stageId: author.stageId } : {}) } : {}),
      ...(before ? { before: wording(before) } : {}), ...(revision?.revertedTo ? { returned: true as const } : {}),
      ...(reason ? { reason } : {}), ...(note ? { note } : {}),
      ...(into ? { into: { id: into.id, rule: wordsAfter(into, at, change.change_key).rule } } : {}),
      ...(did === "moved" ? { from: scope(from!), to: scope(to!) } : {}), ...(parts ? { parts } : {}),
    };
  };
  return { read, shows: (id: string) => visible(id) !== null };
}

type RunPosition = { did: number; rule: string };
type RunPart = { did: number; home: string; families: string; count: number };
function runReader(context: PanelContext, reader: ReturnType<typeof changeReader>) {
  const { db, family, families } = context, named = JSON.stringify(families);
  const get = db.query<{ fields: string }, [string]>(`SELECT json_array(json_extract(value_json, '$.project'), json_extract(value_json, '$.state'),
      json_extract(value_json, '$.claimedAt'), json_extract(value_json, '$.endedAt'), substr(json_extract(value_json, '$.failure'), 1, 1024),
      json_extract(value_json, '$.counts'), json_extract(value_json, '$.revertedAt'), coalesce(json_array_length(value_json, '$.skipped'), 0)) AS fields
    FROM state_rows WHERE collection='role_memory_curation' AND row_key=? AND json_valid(value_json)`);
  const told = db.query<{ at: string; reordered: number }, [string, string]>(`SELECT run.at, run.reordered FROM json_each(?) range
    CROSS JOIN role_memory_rule_runs run WHERE run.pass=? AND run.family=range.value`);
  /* What is counted is rules, not lines, and the writer keeps the numbers: one
     for the rules of a kind that share the family they are of and the families
     whose levels told of them. A rule another project holds is none. */
  const parts = db.query<RunPart, [string, string, string]>(`SELECT did, home, families, count FROM role_memory_rule_run_counts
    WHERE pass=? AND home IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM json_each(families) teller JOIN json_each(?) shown ON shown.value=teller.value) ORDER BY did`);
  const partsOf = (pass: string) => parts.all(pass, named, named);
  const following = db.query<{ rule_id: string }, [string, number, string, string, string]>(`SELECT rule_id FROM role_memory_rule_run_rules INDEXED BY role_memory_rule_run_rules_home
    WHERE pass=? AND did=? AND home=? AND families=? AND rule_id>? ORDER BY rule_id LIMIT 1`);
  const one = (order: "ASC" | "DESC", where = "") => db.query<ChangeRow, [string, number, string, string]>(`SELECT change_key, scope, at, by, did, rule_id, version, detail, note
    FROM role_memory_rule_changes INDEXED BY role_memory_rule_changes_run WHERE pass=? AND did=? AND rule_id=? AND family IN (SELECT value FROM json_each(?)) ${where}
    ORDER BY at ${order}, change_key ${order} LIMIT 1`);
  const earliest = one("ASC"), latest = one("DESC"), explained = one("DESC", "AND note IS NOT NULL");
  /** What a run did to one rule, from the words before it to the words it left. */
  const changeOf = (pass: string, did: number, rule: string): PanelChange | null => {
    const first = reader.shows(rule) ? earliest.get(pass, did, rule, named) : null;
    if (!first) return null;
    const last = latest.get(pass, did, rule, named)!, note = explained.get(pass, did, rule, named)?.note ?? null;
    return reader.read({ ...first, last: { ...last, note } });
  };
  /** The run's changes from a position on, by kind and rule. Each step is one
   * index seek, so a page costs its own length wherever in the run it stands. */
  function* walk(pass: string, held: readonly RunPart[], from: RunPosition | null): Generator<RunPosition & { change: PanelChange | null }, void> {
    for (const did of new Set(held.map(part => part.did))) {
      if (from && did < from.did) continue;
      const step = ({ home, families }: RunPart, after: string) => following.get(pass, did, home, families, after)?.rule_id;
      const heads = held.filter(part => part.did === did).map(part => ({ part, rule: step(part, from?.did === did ? from.rule : "") }));
      for (;;) {
        let first: (typeof heads)[number] | undefined;
        for (const head of heads) if (head.rule !== undefined && (!first || keyOrder(head.rule, first.rule!) < 0)) first = head;
        if (!first) break;
        const rule = first.rule!;
        yield { did, rule, change: changeOf(pass, did, rule) };
        first.rule = step(first.part, rule);
      }
    }
  }
  return {
    walk,
    /** What a run left in this project's levels, or null when it left them as they were. */
    told: (pass: string) => {
      const rows = told.all(named, pass);
      return rows.length ? { at: rows.map(row => row.at).sort().at(-1)!, reordered: rows.some(row => row.reordered) } : null;
    },
    /** The run's rules of one kind or of all, in groups that `walk` goes through. */
    parts: (pass: string, kind?: StoredChangeKind) => partsOf(pass).filter(part => !kind || kindOf(part.did) === kind),
    read: (id: string, reordered: boolean): PanelRun | null => {
      const found = get.get(`r:${id}`);
      if (!found) return null;
      const [project, state, claimedAt, endedAt, failure, counts, revertedAt, skippedCount] = parseSqliteJson(found.fields, db) as
        [string, PanelPass["state"], string, string | null, string | null, PanelPass["counts"], string | null, number];
      const own = family.includes(project), groups: PanelRun["groups"] = {};
      const held = partsOf(id);
      for (const did of new Set(held.map(part => part.did))) {
        const items: PanelChange[] = [], own = held.filter(part => part.did === did), count = own.reduce((sum, part) => sum + part.count, 0);
        let looked = 0;
        for (const { change } of walk(id, own, null)) { if (change) items.push(change); if (items.length === RUN_SAMPLES || ++looked === PAGE_ITEMS) break; }
        groups[kindOf(did)] = { count, items };
      }
      if (!reordered && !Object.keys(groups).length) return null;
      const none = Object.fromEntries(Object.keys(counts).map(key => [key, 0])) as PanelPass["counts"];
      return { id, state, claimedAt, endedAt, failure: own ? failure : null, counts: own ? counts : none,
        ...(revertedAt ? { revertedAt } : {}), skippedCount: own ? skippedCount : 0, own, groups, ...(reordered ? { reordered: true as const } : {}) };
    },
  };
}

/** One line of the feed before it is read. The key's first letter says what it is, so lines of one instant have one order. */
type FeedRow = { at: string; key: string; change?: ChangeRow; run?: string; broken?: string };
type Range = (after: { at: string; key: string } | null, limit: number) => FeedRow[];

/** A range of an index whose last two columns are a time and a key, from its newest row down. */
function downward<Row>(db: Database, select: string, time: string, key: string, bound: string[], line: (row: Row) => FeedRow, keyOf = (after: string) => after): Range {
  const ordered = `ORDER BY ${time} DESC, ${key} DESC LIMIT ?`;
  const first = db.query<Row, (string | number)[]>(`${select} ${ordered}`);
  const tied = db.query<Row, (string | number)[]>(`${select} AND ${time}=? AND ${key}<? ORDER BY ${key} DESC LIMIT ?`);
  const further = db.query<Row, (string | number)[]>(`${select} AND ${time}<? ${ordered}`);
  return (after, limit) => {
    if (!after) return first.all(...bound, limit).map(line);
    const same = tied.all(...bound, after.at, keyOf(after.key), limit);
    return [...same, ...same.length < limit ? further.all(...bound, after.at, limit - same.length) : []].map(line);
  };
}

/** The lines a filter shows. A narrowed feed keeps the runs beside what is
 * gone: most rules leave in one. A run that broke off stands there too, on its
 * own when it had changed nothing. */
function feedRanges({ db, family, families }: PanelContext, only: ChangeFilter | undefined): Range[] {
  const columns = "SELECT change_key, scope, at, by, did, rule_id, version, detail, note FROM role_memory_rule_changes INDEXED BY";
  const change = (row: ChangeRow): FeedRow => ({ at: row.at, key: row.change_key, change: row });
  const kinds = only === "removed" ? ["removed", "restored"] as const : only ? [only] as const : null;
  const changes = families.flatMap(range => !kinds ? [downward<ChangeRow>(db, `${columns} role_memory_rule_changes_all WHERE pass IS NULL AND family=?`, "at", "change_key", [range], change)]
    : kinds.map(kind => downward<ChangeRow>(db, `${columns} role_memory_rule_changes_kind WHERE pass IS NULL AND family=? AND did=${placeOf(kind)}`, "at", "change_key", [range], change)));
  if (only && only !== "removed") return changes;
  return [...changes,
    ...families.map(range => downward<{ pass: string; at: string; run_key: string }>(db, "SELECT pass, at, run_key FROM role_memory_rule_runs INDEXED BY role_memory_rule_runs_family WHERE family=?", "at", "run_key", [range],
      row => ({ at: row.at, key: row.run_key, run: row.pass }))),
    ...family.map(project => downward<{ row_key: string; at: string }>(db, `SELECT row_key, ${passEndedAt} AS at FROM state_rows INDEXED BY role_memory_panel_unfinished
      WHERE ${unfinishedPassRows} AND ${passProject}=?`, passEndedAt, "row_key", [project], row => ({ at: row.at, key: `b ${row.row_key}`, broken: row.row_key.slice(2) }),
      key => key.startsWith("b ") ? key.slice(2) : key < "b " ? "" : "\uffff"))];
}
export function changesPage(context: PanelContext, only: ChangeFilter | undefined, cursor: PanelCursor): PanelPage<PanelChangeEntry> {
  const { pageBytes } = context, reader = changeReader(context), runs = runReader(context, reader), start = cursor.pair();
  const ranges = feedRanges(context, only).map((range): Range => (after, limit) => range(after ?? (start && { at: start[0], key: start[1] }), limit));
  const rows = mergedRows<FeedRow>(CHANGE_ROWS, ranges, (a, b) => (keyOrder(a.at, b.at) || keyOrder(a.key, b.key)) > 0);
  const items: PanelChangeEntry[] = [], shown = new Set<string>();
  let bytes = 0, last: FeedRow | null = null;
  const here = () => last ? cursor.next([last.at, last.key]) : cursor.next(start!);
  const entryOf = (row: FeedRow): PanelChangeEntry | null => {
    if (row.change) { const change = reader.read(row.change); return change && { kind: "change", at: row.at, change }; }
    if (row.broken) { const pass = runs.told(row.broken) ? null : context.pass(`r:${row.broken}`); return pass && { kind: "broken", at: row.at, pass }; }
    const told = runs.told(row.run!);
    /* A run reaches several ranges and stands where its latest call is. */
    if (!told || told.at !== row.at || shown.has(row.run!)) return null;
    shown.add(row.run!);
    const run = runs.read(row.run!, told.reordered);
    return run && { kind: "run", at: row.at, run };
  };
  for (;;) {
    if (items.length >= PAGE_ITEMS) return { items, next: here() };
    const row = rows.next();
    if (!row) return { items, next: rows.cut ? here() : null };
    const item = entryOf(row);
    if (item) {
      const size = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (bytes + size > pageBytes) {
        if (!items.length) throw new Error("Role memory change exceeds the panel page budget");
        return { items, next: here() };
      }
      bytes += size; items.push(item);
    }
    last = row;
  }
}

/** Every rule one run touched, or those of one kind. The first page says how many they are. */
export function runPage(context: PanelContext, pass: string, only: StoredChangeKind | undefined, cursor: PanelCursor): PanelPage<PanelChange> & { count?: number } {
  const runs = runReader(context, changeReader(context)), start = cursor.pair();
  const parts = runs.parts(pass, only);
  const items: PanelChange[] = [], page = (next: string | null) => ({ items, ...(start ? {} : { count: parts.reduce((sum, part) => sum + part.count, 0) }), next });
  let bytes = 0, looked = 0, last = start;
  for (const { did, rule, change } of runs.walk(pass, parts, start && { did: Number(start[0]), rule: start[1] })) {
    if (items.length === RUN_PAGE || looked === RUN_ROWS) return page(cursor.next(last!));
    looked++;
    if (change) {
      bytes += Buffer.byteLength(JSON.stringify(change)) + 1;
      if (bytes > context.pageBytes) {
        if (!items.length) throw new Error("Role memory change exceeds the panel page budget");
        return page(cursor.next(last!));
      }
      items.push(change);
    }
    last = [String(did), rule];
  }
  return page(null);
}
