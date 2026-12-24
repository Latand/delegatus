import type { Database } from "bun:sqlite";
import { parseSqliteJson } from "@/lib/sqliteReadAttribution";
import { changeLists } from "./ruleFactsSchema";
import { keyOrder, mergedRows, storedScopes } from "./ruleMarks";
import type { PanelCursor, PanelPage, PanelPass } from "./rolePanel";
import type { PanelContext } from "./rulePanelLists";
import type { RuleLeftReason, RuleState, ScopeHistoryEntry } from "./roleTypes";

/* What happened to the learned rules, newest first. The narrow change rows
   (ruleFactsSchema.ts) give the order and the ids; the rule rows give the
   words. A curator run is one entry, however many levels and calls it had. */

type ChangeKind = "added" | "reworded" | "removed" | "restored" | "joined" | "moved" | "split";
export type ChangeFilter = "added" | "reworded" | "removed";
type Wording = { rule: string; why: string };
/** One rule and what happened to it. The words are those that the change left. */
export type PanelChange = Wording & {
  did: ChangeKind; at: string;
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
  /** The curator's reason, while this is still its last word on the rule. */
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
  groups: Partial<Record<ChangeKind, { count: number; items: PanelChange[] }>>;
};
export type PanelChangeEntry = { kind: "change"; at: string; change: PanelChange } | { kind: "run"; at: string; run: PanelRun };

const PAGE_ITEMS = 30;
/** History entries one read looks at before it hands back a continuation. */
export const CHANGE_ROWS = 512;
const RUN_ROWS = 1024;
const RUN_SAMPLES = 2;
const RUN_PAGE = 32;
const GROUPS: ChangeKind[] = ["joined", "reworded", "moved", "split", "added", "restored", "removed"];

type ChangeRow = { entry_key: string; scope: string; at: string; by: "agent" | "operator" | "curator"; pass: string | null; lists_json: string };
type Lists = Partial<Pick<ScopeHistoryEntry, (typeof changeLists)[number]>>;
type Held = Wording & { id: string; scope: string; state: RuleState; versionOf: string | null; reason: RuleLeftReason | null; note: string | null;
  curatedAt: string | null; changedAt: string; roleId: string | null; origin: string | null; stageId: string | null;
  revisedBy: { by: string; at: string; revertedTo?: string; source?: { roleId?: string | null; stageId?: string } } | null };
/** A change before its words are read. */
type Change = { did: ChangeKind; id: string; at: string; by: ChangeRow["by"]; scope: string;
  /** The wording it displaced, and the last one displaced when a run reworded the rule again. */
  version?: string; lastVersion?: string; into?: string; from?: string; to?: string; parts?: string[] };

function lists(row: ChangeRow, db: Database): Lists {
  const values = parseSqliteJson(row.lists_json, db) as unknown[];
  return Object.fromEntries(changeLists.flatMap((name, index) => values[index] ? [[name, values[index]]] : []));
}

/** What an entry of one level did, without the text. */
function changesIn(row: ChangeRow, db: Database): Change[] {
  const { added, rewritten, archived, restored, created, merged, moved, split } = lists(row, db);
  const base = { at: row.at, by: row.by, scope: row.scope };
  const curator = row.by === "curator", joins = curator ? merged ?? [] : [];
  const parts = new Set((split ?? []).flatMap(item => item.parts)), targets = new Set(joins.map(item => item.into));
  const fresh = [...added ?? [], ...created ?? []].filter(id => !parts.has(id));
  return [
    ...joins.map(({ from, into }) => ({ ...base, did: "joined" as const, id: from, into })),
    // A join words its target anew; that belongs to the join.
    ...(rewritten ?? []).filter(item => !targets.has(item.id) && !parts.has(item.id)).map(({ id, version }) => ({ ...base, did: "reworded" as const, id, version })),
    ...(moved ?? []).map(({ id, from, to }) => ({ ...base, did: "moved" as const, id, from, to })),
    ...(split ?? []).map(({ id, parts }) => ({ ...base, did: "split" as const, id, parts })),
    ...fresh.map(id => ({ ...base, did: "added" as const, id })),
    ...(restored ?? []).map(id => ({ ...base, did: "restored" as const, id })),
    ...(archived ?? []).map(id => ({ ...base, did: "removed" as const, id })),
  ];
}

function changeReader({ db, scope }: PanelContext) {
  const row = db.query<{ fields: string }, [string]>(`SELECT json_object('id', json_extract(value_json,'$.id'), 'scope', json_extract(value_json,'$.scope'),
      'rule', json_extract(value_json,'$.rule'), 'why', json_extract(value_json,'$.why'), 'state', json_extract(value_json,'$.state'),
      'versionOf', json_extract(value_json,'$.versionOf'), 'reason', json_extract(value_json,'$.reason'), 'note', json_extract(value_json,'$.note'),
      'curatedAt', json_extract(value_json,'$.curatedAt'), 'changedAt', json_extract(value_json,'$.changedAt'), 'roleId', json_extract(value_json,'$.source.roleId'),
      'origin', json_extract(value_json,'$.source.origin'), 'stageId', json_extract(value_json,'$.source.stageId'),
      'revisedBy', json_remove(json_extract(value_json,'$.revisedBy'), '$.source.occurrences')) AS fields
    FROM state_rows WHERE collection='role_memory' AND row_key=? AND json_valid(value_json)`);
  const first = db.query<{ id: string }, [string]>("SELECT member_id AS id FROM role_memory_panel_members WHERE owner_key=? ORDER BY position LIMIT 1");
  const following = db.query<{ id: string }, [string, string]>(`SELECT member_id AS id FROM role_memory_panel_members
    WHERE owner_key=?1 AND position > (SELECT position FROM role_memory_panel_members WHERE owner_key=?1 AND member_id=?2) ORDER BY position LIMIT 1`);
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
  const read = (change: Change): PanelChange | null => {
    const rule = visible(change.id), shown = scope(change.scope);
    if (!rule || shown === null) return null;
    const { did, at, id } = change;
    let text: Held = rule, before: Held | null = null;
    if (did === "added") text = stored(first.get(`r:${id}`)?.id ?? id) ?? rule;
    if (did === "reworded") {
      const next = following.get(`r:${id}`, change.lastVersion ?? change.version!);
      before = stored(change.version!);
      if (!before || before.versionOf !== id) return null;
      text = next ? stored(next.id) ?? rule : rule;
    }
    const reason = did === "removed" ? departure.get(`r:${id}`, at)?.reason ?? (rule.changedAt === at ? rule.reason : null) : null;
    const into = change.into ? visible(change.into) : null;
    const revision = did === "reworded" && text.revisedBy?.at === at ? text.revisedBy : null;
    const author = revision?.source ?? (did === "added" ? { roleId: rule.roleId, stageId: rule.stageId ?? rule.origin ?? undefined } : null);
    const parts = change.parts?.filter(part => part !== id && visible(part));
    return {
      did, at, by: reason === "budget" ? "server" : change.by, scope: shown, id, state: rule.state, ...wording(text),
      ...(author ? { roleId: author.roleId ?? null, ...(author.stageId ? { stageId: author.stageId } : {}) } : {}),
      ...(before ? { before: wording(before) } : {}), ...(revision?.revertedTo ? { returned: true as const } : {}),
      ...(reason ? { reason } : {}), ...(change.by === "curator" && rule.curatedAt === at && rule.note ? { note: rule.note } : {}),
      ...(into ? { into: { id: into.id, rule: into.rule } } : {}),
      ...(did === "moved" ? { from: scope(change.from!), to: scope(change.to!) } : {}), ...(parts ? { parts } : {}),
    };
  };
  return { read, shows: (change: Change) => visible(change.id) !== null };
}

function runReader(context: PanelContext, reader: ReturnType<typeof changeReader>, scopes: string[]) {
  const { db, family } = context, named = JSON.stringify(scopes);
  const get = db.query<{ fields: string }, [string]>(`SELECT json_array(json_extract(value_json, '$.project'), json_extract(value_json, '$.state'),
      json_extract(value_json, '$.claimedAt'), json_extract(value_json, '$.endedAt'), substr(json_extract(value_json, '$.failure'), 1, 1024),
      json_extract(value_json, '$.counts'), json_extract(value_json, '$.revertedAt'), coalesce(json_array_length(value_json, '$.skipped'), 0)) AS fields
    FROM state_rows WHERE collection='role_memory_curation' AND row_key=? AND json_valid(value_json)`);
  const newest = db.query<{ entry_key: string }, [string, string]>(`SELECT entry_key FROM role_memory_rule_changes
    WHERE pass=? AND scope IN (SELECT value FROM json_each(?)) ORDER BY at DESC, entry_key DESC LIMIT 1`);
  const rows = db.query<ChangeRow, [string, string, number]>(`SELECT * FROM role_memory_rule_changes
    WHERE pass=? AND scope IN (SELECT value FROM json_each(?)) ORDER BY at, entry_key LIMIT ?`);
  /** Every change of a run, in the order the window groups them. Each level's
   * entry repeats the run's joins and removals, and a rule can change twice. */
  const changes = (pass: string) => {
    const found = new Map<string, Change>();
    for (const row of rows.all(pass, named, RUN_ROWS)) for (const change of changesIn(row, db)) {
      const key = `${change.did}\0${change.id}`;
      const held = found.get(key);
      if (held) held.lastVersion = change.version;
      else if (reader.shows(change)) found.set(key, change);
    }
    return [...found.values()].sort((a, b) => GROUPS.indexOf(a.did) - GROUPS.indexOf(b.did));
  };
  const last = new Map<string, string | undefined>();
  return {
    changes,
    /** The run stands in the feed once, where its latest call is. */
    isLatest: (row: ChangeRow) => {
      if (!last.has(row.pass!)) last.set(row.pass!, newest.get(row.pass!, named)?.entry_key);
      return last.get(row.pass!) === row.entry_key;
    },
    read: (id: string): PanelRun | null => {
      const found = get.get(`r:${id}`);
      if (!found) return null;
      const [project, state, claimedAt, endedAt, failure, counts, revertedAt, skippedCount] = parseSqliteJson(found.fields, db) as
        [string, PanelPass["state"], string, string | null, string | null, PanelPass["counts"], string | null, number];
      const own = family.includes(project), groups: PanelRun["groups"] = {};
      for (const change of changes(id)) {
        const group = groups[change.did] ??= { count: 0, items: [] };
        group.count++;
        const item = group.items.length < RUN_SAMPLES ? reader.read(change) : null;
        if (item) group.items.push(item);
      }
      const none = Object.fromEntries(Object.keys(counts).map(key => [key, 0])) as PanelPass["counts"];
      return { id, state, claimedAt, endedAt, failure: own ? failure : null, counts: own ? counts : none,
        ...(revertedAt ? { revertedAt } : {}), skippedCount: own ? skippedCount : 0, own, groups };
    },
  };
}

const ownScopes = (context: PanelContext) => storedScopes(context.db, "role_memory_rule_changes").filter(raw => context.scope(raw) !== null);

/** A narrowed feed keeps the runs beside what is gone: most rules leave in one. */
const shownBy = (only: ChangeFilter | undefined, did: ChangeKind) => !only || did === only || only === "removed" && did === "restored";

type Boundary = { at: string; key: string; skip: number };

/** The history entries of all visible levels, newest first. */
function entriesAfter(db: Database, scopes: string[], start: Boundary | null) {
  const from = "SELECT * FROM role_memory_rule_changes WHERE scope=?", ordered = "ORDER BY at DESC, entry_key DESC LIMIT ?";
  const first = db.query<ChangeRow, [string, number]>(`${from} ${ordered}`);
  const tied = db.query<ChangeRow, [string, string, string, number]>(`${from} AND at=? AND entry_key<? ORDER BY entry_key DESC LIMIT ?`);
  const reached = db.query<ChangeRow, [string, string, string]>(`${from} AND at=? AND entry_key=?`);
  const earlier = db.query<ChangeRow, [string, string, number]>(`${from} AND at<? ${ordered}`);
  return mergedRows<ChangeRow>(scopes, (scope, after, limit) => {
    if (!after && !start) return first.all(scope, limit);
    const [at, key] = after ? [after.at, after.entry_key] : [start!.at, start!.key];
    const rows = !after && start!.skip ? reached.all(scope, at, key) : [];
    if (rows.length < limit) rows.push(...tied.all(scope, at, key, limit - rows.length));
    if (rows.length < limit) rows.push(...earlier.all(scope, at, limit - rows.length));
    return rows;
  }, (a, b) => (keyOrder(a.at, b.at) || keyOrder(a.entry_key, b.entry_key)) > 0);
}

export function changesPage(context: PanelContext, only: ChangeFilter | undefined, cursor: PanelCursor): PanelPage<PanelChangeEntry> {
  const { db, pageBytes } = context, scopes = ownScopes(context);
  const reader = changeReader(context), runs = runReader(context, reader, scopes);
  const items: PanelChangeEntry[] = [];
  const start = cursor.pair();
  // An entry with more changes than a page holds goes on from the change it stopped at.
  const [key = "", skip = "0"] = start?.[1].split("\n") ?? [];
  let after: Boundary | null = start ? { at: start[0], key, skip: Number(skip) || 0 } : null;
  const next = (to: Boundary) => cursor.next([to.at, to.skip ? `${to.key}\n${to.skip}` : to.key]);
  let bytes = 0;
  const take = (item: PanelChangeEntry) => {
    const size = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (bytes + size > pageBytes) {
      if (!items.length) throw new Error("Role memory change exceeds the panel page budget");
      return false;
    }
    bytes += size; items.push(item);
    return true;
  };
  let looked = 0;
  for (const row of entriesAfter(db, scopes, after)) {
    if (looked++ === CHANGE_ROWS || items.length >= PAGE_ITEMS) return { items, next: next(after!) };
    const resumed: number = after?.skip && after.key === row.entry_key ? after.skip : 0;
    if (row.pass) {
      if ((!only || only === "removed") && runs.isLatest(row)) {
        const run = runs.read(row.pass);
        if (run && Object.keys(run.groups).length && !take({ kind: "run", at: row.at, run })) return { items, next: next(after!) };
      }
    } else {
      const changes = changesIn(row, db).filter(change => shownBy(only, change.did));
      for (let index = resumed; index < changes.length; index++) {
        const change = reader.read(changes[index]!);
        if (change && (items.length >= PAGE_ITEMS || !take({ kind: "change", at: row.at, change }))) {
          return { items, next: next(index ? { at: row.at, key: row.entry_key, skip: index } : after!) };
        }
      }
    }
    after = { at: row.at, key: row.entry_key, skip: 0 };
  }
  return { items, next: null };
}

/** Every rule one run touched. */
export function runPage(context: PanelContext, pass: string, cursor: PanelCursor): PanelPage<PanelChange> & { count: number } {
  const reader = changeReader(context), changes = runReader(context, reader, ownScopes(context)).changes(pass);
  const items: PanelChange[] = [];
  let index = cursor.offset(), bytes = 0;
  for (const end = Math.min(changes.length, index + RUN_PAGE); index < end; index++) {
    const change = reader.read(changes[index]!);
    if (!change) continue;
    bytes += Buffer.byteLength(JSON.stringify(change)) + 1;
    if (bytes > context.pageBytes) {
      if (!items.length) throw new Error("Role memory change exceeds the panel page budget");
      break;
    }
    items.push(change);
  }
  return { items, count: changes.length, next: index < changes.length ? cursor.next(index) : null };
}
