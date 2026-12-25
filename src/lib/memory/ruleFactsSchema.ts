import type { Database } from "bun:sqlite";
import { requestRows, ruleRows, scopeRows, validJson } from "./rolePanelSchema";
import { CHANGE_KINDS, type StoredChangeKind } from "./roleTypes";

/* What the learned rules window counts, orders and marks rules by, as narrow
   rows beside the canonical ones (docs/design/role-memory-panel-reads.md).
   Triggers write them in the writer's own transaction, so older writers,
   imports and deletes are covered too. Nothing here is a source: a rule, a
   lesson request or a scope's history can rebuild every row.

   A family is what one project key owns at one kind of level: all its roles
   (`role:<key>:`), or one level of its own. A project reads two of them for
   each of its keys and the two that every project shares, so its reads follow
   those few ranges however many projects and roles the store holds. */

/** Whether a rule is in use (0), left (1), or repeated a rule in use when it
 * arrived and so never was in use (2). */
export const IN_USE = 0, REMOVED = 1;
const family = (scope: string) => `CASE WHEN ${scope} GLOB 'role:*' THEN rtrim(${scope}, replace(${scope}, ':', '')) ELSE ${scope} END`;

const facts = (prefix: string, from = "") => {
  const json = validJson(prefix), field = (path: string) => `json_extract(${json}, '$.${path}')`;
  const changedAt = `coalesce(${field("changedAt")}, '')`, createdAt = `coalesce(${field("createdAt")}, '')`;
  const mergedAt = `coalesce(${field("mergedAt")}, ${changedAt})`;
  /* Texts that an import brought stand before the rule's own earlier ones and displaced nothing. */
  const displacing = `coalesce(json_array_length(${json}, '$.versions'), 0) > coalesce(${field("importedVersions")}, 0)`;
  return `INSERT INTO role_memory_rule_facts
  SELECT substr(${prefix}row_key, 3), ${field("scope")}, ${family(field("scope"))},
    CASE WHEN ${field("state")}='active' THEN 0 WHEN ${field("state")}='merged' AND ${mergedAt}=${createdAt} THEN 2 ELSE 1 END,
    ${createdAt},
    /* The wording in force began when the last displaced one was saved, and that one's id names it. */
    CASE WHEN ${displacing} THEN coalesce((SELECT json_extract(displaced.value_json, '$.changedAt')
      FROM state_rows displaced WHERE displaced.collection='role_memory' AND json_valid(displaced.value_json)
        AND displaced.row_key='r:' || ${field("versions[#-1]")}), ${changedAt}) ELSE ${createdAt} END,
    CASE ${field("state")} WHEN 'active' THEN '' WHEN 'merged' THEN ${mergedAt} ELSE coalesce(${field("departures[#-1].at")}, ${changedAt}) END,
    CASE WHEN ${displacing} THEN ${field("versions[#-1]")} ELSE '' END, coalesce(json_array_length(${json}, '$.hints'), 0) > 0, ${field("privateSince")}, ${field("check.wording")},
    coalesce(${field("check.through")}, ''), ${field("check.reports")}, NULL, 0, NULL, 0
  ${from} WHERE ${ruleRows(prefix)} AND ${field("kind")}='rule' AND ${field("versionOf")} IS NULL AND ${field("scope")} IS NOT NULL`;
};

/** A report the curator's last decision did not cover. Two reports of one
 * millisecond are told apart by the requests that gave them. */
export const openReport = (rule: string, report: string) => `(${report}.at >= ${rule}.covered_at
    AND NOT (${report}.at = ${rule}.covered_at AND ${report}.row_key IN (SELECT value FROM json_each(coalesce(${rule}.covered_reports, '[]')))))`;
/** When a rule was last reported, as one step along the reports' own order. */
export const latestReport = (rule: string, misled: 0 | 1) => `(SELECT given.at FROM role_memory_rule_usage given WHERE given.rule_id=${rule} AND given.misled=${misled} ORDER BY given.at DESC LIMIT 1)`;
/* "Worth a check", for the one rule: since when its wording waits for a
   decision, and the reports that came after the last one. A wait that an edit
   carried over is the older of the two. Only a rule in use is marked. The
   open reports are kept as a number: they are counted anew only when the
   decision that covers the older ones is another one. */
const mark = (rule: string) => `UPDATE role_memory_rule_uses SET (covered_at, covered_reports, open)=(SELECT f.covered_at, f.covered_reports,
        (SELECT count(*) FROM role_memory_rule_usage report WHERE report.rule_id=f.rule_id AND report.misled=1 AND ${openReport("f", "report")}) FROM role_memory_rule_facts f WHERE f.rule_id=role_memory_rule_uses.rule_id)
        WHERE rule_id=${rule} AND EXISTS (SELECT 1 FROM role_memory_rule_facts f WHERE f.rule_id=role_memory_rule_uses.rule_id
          AND (f.covered_at IS NOT role_memory_rule_uses.covered_at OR f.covered_reports IS NOT role_memory_rule_uses.covered_reports));
      UPDATE role_memory_rule_facts SET
      private_at=CASE WHEN private_since IS NOT NULL THEN private_since WHEN hinted AND checked_wording IS NOT wording THEN worded_at END,
      misled=coalesce((SELECT open FROM role_memory_rule_uses uses WHERE uses.rule_id=role_memory_rule_facts.rule_id), 0),
      misled_at=(SELECT CASE WHEN open > 0 THEN ${latestReport("uses.rule_id", 1)} END FROM role_memory_rule_uses uses WHERE uses.rule_id=role_memory_rule_facts.rule_id) WHERE rule_id=${rule};
      UPDATE role_memory_rule_facts SET marked=(gone=${IN_USE} AND (private_at IS NOT NULL OR misled > 0)) WHERE rule_id=${rule}`;

/* A copied store can bring a rule before the wording it displaced. */
const displaced = (prefix: string) => {
  const json = validJson(prefix), owner = `json_extract(${json}, '$.versionOf')`;
  return `UPDATE role_memory_rule_facts SET worded_at=coalesce(json_extract(${json}, '$.changedAt'), worded_at)
    WHERE rule_id=${owner} AND wording=substr(${prefix}row_key, 3)`;
};

/* A report counts from when it was given: the request itself is older. */
const usage = (prefix: string, from = "") => {
  const json = validJson(prefix);
  const marks = (path: string, misled: number) => `SELECT mark.value, ${misled}, coalesce(json_extract(${json}, '$.usageAt'), json_extract(${json}, '$.at'), ''), ${prefix}row_key
    FROM ${from ? `${from} CROSS JOIN` : ""} json_each(${json}, '$.${path}') AS mark WHERE ${requestRows(prefix)} AND mark.type='text'`;
  return `INSERT INTO role_memory_rule_usage ${marks("applied", 0)} UNION ${marks("misled", 1)}`;
};

/** The lists of a history entry that name a change, in the order `lists_json` holds them. */
const LISTS = ["added", "rewritten", "archived", "restored", "created", "merged", "moved", "split", "kept", "reordered", "notes"] as const;
/* One history entry that changed a rule. `entry` is a json_each row whose
   value is the entry. An agent's `merged` names lessons that repeated a rule
   in use, which changed nothing a reader sees. A history joined from two copies
   can hold two entries of one revision and time, so the key also names the
   first rule. Entries already kept are skipped by hand: the writer's own upsert
   would override an OR IGNORE here. */
const entry = (scope: string, source: string) => {
  const field = (path: string) => `json_extract(entry.value, '$.${path}')`;
  const size = (path: string) => `coalesce(json_array_length(entry.value, '$.${path}'), 0)`;
  const lists = `json_extract(entry.value, ${LISTS.map(list => `'$.${list}'`).join(", ")})`;
  return `INSERT INTO role_memory_rule_entries SELECT * FROM (
  SELECT coalesce(${field("revisionScope")}, ${scope}) || ' ' || printf('%010d', ${field("revision")}) || ' ' || ${field("at")}
      || ' ' || substr(${lists}, instr(${lists}, '"r_') + 1, 18) AS entry_key,
    ${scope} AS scope, ${field("at")} AS at, ${field("by")} AS by, ${field("pass")} AS pass, ${lists} AS lists_json
  FROM ${source} AS entry WHERE entry.type='object' AND ${field("by")} IN ('agent', 'operator', 'curator')
    AND json_type(entry.value, '$.at')='text' AND json_type(entry.value, '$.revision')='integer'
    AND (${["added", "rewritten", "archived", "restored", "created", "moved", "split"].map(size).join(" + ")} > 0
      OR ${field("by")}='curator' AND (${size("merged")} + ${size("kept")} > 0 OR ${field("reordered")}))
  GROUP BY 1) AS found WHERE NOT EXISTS (SELECT 1 FROM role_memory_rule_entries held WHERE held.entry_key=found.entry_key)`;
};

/* The changes of one entry, a row for each rule it touched. A join words its
   target anew and a split words its parts; both belong to that change. The key
   puts an entry's changes in reading order when keys go down. */
const changes = () => {
  const list = (name: (typeof LISTS)[number]) => `json_each(NEW.lists_json, '$[${LISTS.indexOf(name)}]')`, of = (path: string) => `json_extract(item.value, '$.${path}')`;
  const targets = `SELECT json_extract(value, '$.into') FROM ${list("merged")} WHERE NEW.by='curator' AND json_type(value, '$.into')='text'`, parts = `SELECT part.value FROM ${list("split")} AS source CROSS JOIN json_each(source.value, '$.parts') AS part`;
  const read = (did: StoredChangeKind, from: (typeof LISTS)[number], rule: string, { version = "NULL", detail = "NULL", where = "1", after = 0 } = {}) =>
    `SELECT ${CHANGE_KINDS.indexOf(did)} AS did, item.key + ${after} AS place, ${rule} AS rule_id, ${version} AS version, ${detail} AS detail FROM ${list(from)} AS item WHERE ${where}`;
  const all = [
    read("joined", "merged", of("from"), { detail: of("into"), where: "NEW.by='curator'" }),
    read("reworded", "rewritten", of("id"), { version: of("version"), where: `${of("id")} NOT IN (${targets}) AND ${of("id")} NOT IN (${parts})` }),
    read("moved", "moved", of("id"), { detail: `json_array(${of("from")}, ${of("to")})` }),
    read("split", "split", of("id"), { detail: of("parts") }),
    read("added", "added", "item.value", { where: `item.value NOT IN (${parts})` }),
    read("added", "created", "item.value", { where: `item.value NOT IN (${parts})`, after: 50_000 }),
    read("restored", "restored", "item.value"), read("removed", "archived", "item.value"), read("kept", "kept", "item.value", { where: "NEW.by='curator'" }),
  ];
  const kind = `json_extract('${JSON.stringify(CHANGE_KINDS)}', '$[' || did || ']')`;
  return `INSERT INTO role_memory_rule_changes SELECT 'c ' || NEW.entry_key || ' ' || (${CHANGE_KINDS.length} - did) || printf('%06d', 999999 - place),
      ${family("NEW.scope")}, NEW.scope, NEW.at, NEW.by, NEW.pass, did, rule_id, version, detail,
      /* A call can do two things to one rule, each with its own reason. */
      (SELECT json_extract(note.value, '$.note') FROM ${list("notes")} AS note WHERE json_extract(note.value, '$.id')=rule_id
        AND coalesce(json_extract(note.value, '$.did'), ${kind})=${kind} ORDER BY json_extract(note.value, '$.did') IS NULL LIMIT 1)
    FROM (${all.join(" UNION ALL ")}) WHERE typeof(rule_id)='text'`;
};
/* A run stands in the feed once, at its latest call. */
const run = `INSERT INTO role_memory_rule_runs SELECT NEW.pass, ${family("NEW.scope")}, 'r ' || NEW.pass, NEW.at, 0
      WHERE NEW.pass IS NOT NULL AND NOT EXISTS (SELECT 1 FROM role_memory_rule_runs WHERE pass=NEW.pass AND family=${family("NEW.scope")});
      UPDATE role_memory_rule_runs SET at=max(at, NEW.at), reordered=max(reordered, coalesce(json_extract(NEW.lists_json, '$[${LISTS.indexOf("reordered")}]'), 0)) WHERE pass=NEW.pass AND family=${family("NEW.scope")}`;

/* The rules a run touched, each once for a kind of change, with the family the
   rule is of now (`home`) and the families whose entries told of it. A level's
   entry repeats the run's joins and removals, a rule can change twice, and a
   project shows a rule only when both are its own, so the counts beside them
   keep the two apart: a run of any size is counted by reading a few of them. */
const touched = `INSERT INTO role_memory_rule_run_rules SELECT NEW.pass, NEW.did, NEW.rule_id, coalesce((SELECT family FROM role_memory_rule_facts WHERE rule_id=NEW.rule_id), ''), json_array(NEW.family)
      WHERE NOT EXISTS (SELECT 1 FROM role_memory_rule_run_rules held WHERE held.pass=NEW.pass AND held.did=NEW.did AND held.rule_id=NEW.rule_id);
      UPDATE role_memory_rule_run_rules SET families=(SELECT json_group_array(value) FROM (SELECT value FROM json_each(families) UNION SELECT NEW.family ORDER BY 1))
        WHERE pass=NEW.pass AND did=NEW.did AND rule_id=NEW.rule_id AND NOT EXISTS (SELECT 1 FROM json_each(families) WHERE value=NEW.family)`;
const RUN_COUNT = ["pass", "did", "home", "families"];
const runCount = (row: string, step: 1 | -1) => { const same = RUN_COUNT.map(name => `${name}=${row}.${name}`).join(" AND ");
  return step > 0 ? `INSERT INTO role_memory_rule_run_counts SELECT ${RUN_COUNT.map(name => `${row}.${name}`).join(", ")}, 0 WHERE NOT EXISTS (SELECT 1 FROM role_memory_rule_run_counts WHERE ${same});
      UPDATE role_memory_rule_run_counts SET count=count+1 WHERE ${same}`
    : `UPDATE role_memory_rule_run_counts SET count=count-1 WHERE ${same};
      DELETE FROM role_memory_rule_run_counts WHERE ${same} AND count=0`; };
/* A rule that moved, came later than its history or is gone. Its runs are looked for on both sides of its family, so a write that leaves it there finds none. */
const rehome = (rule: string) => { const home = `coalesce((SELECT family FROM role_memory_rule_facts WHERE rule_id=${rule}), '')`;
  return ["<", ">"].map(side => `UPDATE role_memory_rule_run_rules SET home=${home} WHERE rule_id=${rule} AND home${side}${home}`).join(";\n      "); };

/* When a curator last read a level. The level's own row says it too, beside a history that can hold megabytes. */
const level = (prefix: string, from = "") => `INSERT INTO role_memory_rule_levels
  SELECT substr(${prefix}row_key, 3), coalesce(json_extract(${validJson(prefix)}, '$.curatedAt'), '') ${from} WHERE ${scopeRows(prefix)}`;
const historyRows = (prefix = "") => `${prefix}collection='role_memory_history' AND ${prefix}row_key >= 'h:' AND ${prefix}row_key < 'h;'`;
const one = (value: string) => `json_each(json_array(${value}))`;

const table = (name: string, columns: string) => ({ [name]: `CREATE TABLE IF NOT EXISTS ${name} (${columns}) WITHOUT ROWID` });
const index = (name: string, on: string) => ({ [name]: `CREATE INDEX IF NOT EXISTS ${name} ON ${on}` });
const trigger = (name: string, when: string, body: string) => ({ [name]: `CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${when} BEGIN ${body}; END` });
/* The number of rules at a level and, under an empty scope, in its family: a level can hold thousands that left. */
const counted = (scope: string) => `INSERT INTO role_memory_rule_counts SELECT NEW.family, ${scope}, NEW.gone, 0
        WHERE NOT EXISTS (SELECT 1 FROM role_memory_rule_counts WHERE family=NEW.family AND scope=${scope} AND gone=NEW.gone)`;
/* A report changes a rule's numbers and not its level, so the level says how many times that happened. */
const signal = (row: string) => `INSERT INTO role_memory_rule_signals SELECT scope, 0 FROM role_memory_rule_facts WHERE rule_id=${row}.rule_id
        AND NOT EXISTS (SELECT 1 FROM role_memory_rule_signals held WHERE held.scope=role_memory_rule_facts.scope);
      UPDATE role_memory_rule_signals SET used=used+1 WHERE scope=(SELECT scope FROM role_memory_rule_facts WHERE rule_id=${row}.rule_id)`;

const reported = (row: string, step: 1 | -1) => `UPDATE role_memory_rule_uses SET applied=applied+(${step})*(${row}.misled=0), misled=misled+(${step})*(${row}.misled=1),
        open=open+(${step})*(${row}.misled=1 AND ${openReport("role_memory_rule_uses", row)}) WHERE rule_id=${row}.rule_id`;

const projection: Record<string, string> = {
  ...table("role_memory_rule_facts", `rule_id TEXT PRIMARY KEY, scope TEXT NOT NULL, family TEXT NOT NULL, gone INTEGER NOT NULL, created_at TEXT NOT NULL, worded_at TEXT NOT NULL,
    left_at TEXT NOT NULL, wording TEXT NOT NULL, hinted INTEGER NOT NULL, private_since TEXT, checked_wording TEXT, covered_at TEXT NOT NULL, covered_reports TEXT,
    private_at TEXT, misled INTEGER NOT NULL, misled_at TEXT, marked INTEGER NOT NULL`),
  ...Object.fromEntries((["scope", "family"] as const).flatMap(range => [
    ...Object.entries(index(`role_memory_rule_facts_${range}`, `role_memory_rule_facts(${range}, gone, created_at, rule_id)`)),
    ...Object.entries(index(`role_memory_rule_facts_${range}_left`, `role_memory_rule_facts(${range}, gone, left_at, rule_id)`)),
    ...Object.entries(index(`role_memory_rule_facts_${range}_worded`, `role_memory_rule_facts(${range}, gone, worded_at, created_at)`)),
    ...Object.entries(index(`role_memory_rule_facts_${range}_marked`, `role_memory_rule_facts(${range}, created_at, rule_id) WHERE marked=1`)),
  ])),
  ...trigger("role_memory_rule_facts_insert", `INSERT ON state_rows WHEN ${ruleRows("NEW.")}`, `DELETE FROM role_memory_rule_facts WHERE rule_id=substr(NEW.row_key, 3);
      ${facts("NEW.")};
      ${displaced("NEW.")};
      ${mark("substr(NEW.row_key, 3)")};
      ${mark(`json_extract(${validJson("NEW.")}, '$.versionOf')`)};
      ${rehome("substr(NEW.row_key, 3)")}`),
  ...trigger("role_memory_rule_facts_update", `UPDATE ON state_rows WHEN (${ruleRows("OLD.")}) OR (${ruleRows("NEW.")})`, `DELETE FROM role_memory_rule_facts WHERE rule_id=substr(OLD.row_key, 3) AND ${ruleRows("OLD.")};
      ${facts("NEW.")};
      ${mark("substr(NEW.row_key, 3)")};
      ${rehome("substr(OLD.row_key, 3)")}`),
  ...trigger("role_memory_rule_facts_delete", `DELETE ON state_rows WHEN ${ruleRows("OLD.")}`, `DELETE FROM role_memory_rule_facts WHERE rule_id=substr(OLD.row_key, 3);
      ${rehome("substr(OLD.row_key, 3)")}`),
  ...table("role_memory_rule_counts", "family TEXT, scope TEXT, gone INTEGER, count INTEGER NOT NULL, PRIMARY KEY(family, scope, gone)"),
  ...trigger("role_memory_rule_counts_add", "INSERT ON role_memory_rule_facts", `${counted("NEW.scope")};
      ${counted("''")};
      UPDATE role_memory_rule_counts SET count=count+1 WHERE family=NEW.family AND scope IN ('', NEW.scope) AND gone=NEW.gone`),
  ...trigger("role_memory_rule_counts_take", "DELETE ON role_memory_rule_facts", "UPDATE role_memory_rule_counts SET count=count-1 WHERE family=OLD.family AND scope IN ('', OLD.scope) AND gone=OLD.gone"),
  ...table("role_memory_rule_usage", "rule_id TEXT, misled INTEGER, at TEXT, row_key TEXT, PRIMARY KEY(rule_id, misled, at, row_key)"),
  ...index("role_memory_rule_usage_request", "role_memory_rule_usage(row_key)"),
  ...table("role_memory_rule_signals", "scope TEXT PRIMARY KEY, used INTEGER NOT NULL"),
  /* How often a rule was reported, and how many of the reports that it misled still wait. A shared rule can be in every report there is, so no reader and no writer counts them. */
  ...table("role_memory_rule_uses", "rule_id TEXT PRIMARY KEY, applied INTEGER NOT NULL, misled INTEGER NOT NULL, open INTEGER NOT NULL, covered_at TEXT NOT NULL, covered_reports TEXT"),
  ...trigger("role_memory_rule_usage_given", "INSERT ON role_memory_rule_usage", `INSERT INTO role_memory_rule_uses SELECT NEW.rule_id, 0, 0, 0, coalesce(max(f.covered_at), ''), max(f.covered_reports) FROM role_memory_rule_facts f
        WHERE f.rule_id=NEW.rule_id HAVING NOT EXISTS (SELECT 1 FROM role_memory_rule_uses held WHERE held.rule_id=NEW.rule_id);
      ${reported("NEW", 1)};
      ${mark("NEW.rule_id")};
      ${signal("NEW")}`),
  ...trigger("role_memory_rule_usage_taken", "DELETE ON role_memory_rule_usage", `${reported("OLD", -1)};
      DELETE FROM role_memory_rule_uses WHERE rule_id=OLD.rule_id AND applied=0 AND misled=0;
      ${mark("OLD.rule_id")};
      ${signal("OLD")}`),
  ...trigger("role_memory_rule_usage_insert", `INSERT ON state_rows WHEN ${requestRows("NEW.")}`, `DELETE FROM role_memory_rule_usage WHERE row_key=NEW.row_key;
      ${usage("NEW.")}`),
  ...trigger("role_memory_rule_usage_update", `UPDATE ON state_rows WHEN (${requestRows("OLD.")}) OR (${requestRows("NEW.")})`, `DELETE FROM role_memory_rule_usage WHERE row_key=OLD.row_key;
      ${usage("NEW.")}`),
  ...trigger("role_memory_rule_usage_delete", `DELETE ON state_rows WHEN ${requestRows("OLD.")}`, "DELETE FROM role_memory_rule_usage WHERE row_key=OLD.row_key"),
  ...table("role_memory_rule_levels", "scope TEXT PRIMARY KEY, curated_at TEXT NOT NULL"),
  ...trigger("role_memory_rule_levels_delete", `DELETE ON state_rows WHEN ${scopeRows("OLD.")}`, "DELETE FROM role_memory_rule_levels WHERE scope=substr(OLD.row_key, 3)"),
  /* The changes people can read back: one row per history entry, which the
     next table spells out by rule. A later mark on an entry (an undone run) is
     read from the run itself, so a row never changes. Writers append one entry
     per write, so an update reads only the last one and a long history in the
     scope row is not walked again. */
  ...table("role_memory_rule_entries", "entry_key TEXT PRIMARY KEY, scope TEXT NOT NULL, at TEXT NOT NULL, by TEXT NOT NULL, pass TEXT, lists_json TEXT NOT NULL"),
  ...table("role_memory_rule_changes", `change_key TEXT PRIMARY KEY, family TEXT NOT NULL, scope TEXT NOT NULL, at TEXT NOT NULL, by TEXT NOT NULL, pass TEXT,
    did INTEGER NOT NULL, rule_id TEXT NOT NULL, version TEXT, detail TEXT, note TEXT`),
  ...index("role_memory_rule_changes_all", "role_memory_rule_changes(family, at, change_key) WHERE pass IS NULL"),
  ...index("role_memory_rule_changes_kind", "role_memory_rule_changes(family, did, at, change_key) WHERE pass IS NULL"),
  ...index("role_memory_rule_changes_run", "role_memory_rule_changes(pass, did, rule_id, at, change_key, family) WHERE pass IS NOT NULL"),
  ...index("role_memory_rule_changes_version", "role_memory_rule_changes(version) WHERE version IS NOT NULL"),
  ...table("role_memory_rule_runs", "pass TEXT, family TEXT, run_key TEXT NOT NULL, at TEXT NOT NULL, reordered INTEGER NOT NULL, PRIMARY KEY(pass, family)"),
  ...index("role_memory_rule_runs_family", "role_memory_rule_runs(family, at, run_key)"),
  ...table("role_memory_rule_run_rules", "pass TEXT, did INTEGER, rule_id TEXT, home TEXT NOT NULL, families TEXT NOT NULL, PRIMARY KEY(pass, did, rule_id)"),
  ...index("role_memory_rule_run_rules_home", "role_memory_rule_run_rules(pass, did, home, families, rule_id)"),
  ...index("role_memory_rule_run_rules_rule", "role_memory_rule_run_rules(rule_id, home)"),
  ...table("role_memory_rule_run_counts", `${RUN_COUNT.map(name => `${name} ${name === "did" ? "INTEGER" : "TEXT"}`).join(", ")}, count INTEGER NOT NULL, PRIMARY KEY(${RUN_COUNT.join(", ")})`),
  ...trigger("role_memory_rule_run_rules_add", "INSERT ON role_memory_rule_run_rules", runCount("NEW", 1)),
  ...trigger("role_memory_rule_run_rules_change", "UPDATE ON role_memory_rule_run_rules", `${runCount("OLD", -1)};
      ${runCount("NEW", 1)}`),
  ...trigger("role_memory_rule_changes_run_rule", "INSERT ON role_memory_rule_changes WHEN NEW.pass IS NOT NULL", touched),
  ...trigger("role_memory_rule_entries_told", "INSERT ON role_memory_rule_entries", `${changes()};
      ${run}`),
  ...trigger("role_memory_rule_entries_insert", `INSERT ON state_rows WHEN ${scopeRows("NEW.")}`, `DELETE FROM role_memory_rule_levels WHERE scope=substr(NEW.row_key, 3);
      ${level("NEW.")};
      ${entry("substr(NEW.row_key, 3)", `json_each(${validJson("NEW.")}, '$.history')`)}`),
  ...trigger("role_memory_rule_entries_update", `UPDATE ON state_rows WHEN ${scopeRows("NEW.")}`, `DELETE FROM role_memory_rule_levels WHERE scope=substr(NEW.row_key, 3);
      ${level("NEW.")};
      ${entry("substr(NEW.row_key, 3)", one(`json_extract(${validJson("NEW.")}, '$.history[#-1]')`))}`),
  ...trigger("role_memory_rule_entries_moved", `INSERT ON state_rows WHEN ${historyRows("NEW.")}`,
    entry(`json_extract(${validJson("NEW.")}, '$.scope')`, one(`json_extract(${validJson("NEW.")}, '$.entry')`))),
};
export const ruleFactsSchema = Object.values(projection);
const TABLES = Object.keys(projection).filter(name => projection[name]!.startsWith("CREATE TABLE"));

export function backfillRuleFacts(db: Database, prior: ReadonlySet<string>) {
  if (Object.keys(projection).every(name => prior.has(name))) return;
  /* The reports are counted once for each rule here, so what counts them one by one stands aside meanwhile. */
  const given = "role_memory_rule_usage_given";
  db.exec(`${TABLES.map(name => `DELETE FROM ${name}`).join(";\n    ")};
    ${level("s.", "FROM state_rows AS s")};
    ${facts("s.", "FROM state_rows AS s")};
    DROP TRIGGER ${given};
    ${usage("s.", "state_rows AS s")};
    ${projection[given]};
    INSERT INTO role_memory_rule_uses SELECT report.rule_id, sum(report.misled=0), sum(report.misled=1), sum(report.misled=1 AND ${openReport("covers", "report")}), covers.covered_at, covers.covered_reports
      FROM role_memory_rule_usage report JOIN (SELECT u.rule_id, coalesce(f.covered_at, '') AS covered_at, f.covered_reports FROM (SELECT DISTINCT rule_id FROM role_memory_rule_usage) u
        LEFT JOIN role_memory_rule_facts f ON f.rule_id=u.rule_id) covers ON covers.rule_id=report.rule_id GROUP BY report.rule_id;
    ${mark("rule_id")};
    DELETE FROM role_memory_rule_signals;
    ${entry("substr(s.row_key, 3)", `(SELECT row_key, value_json FROM state_rows WHERE ${scopeRows()}) AS s CROSS JOIN json_each(${validJson("s.")}, '$.history')`)};
    ${entry(`json_extract(${validJson("s.")}, '$.scope')`, `(SELECT row_key, value_json FROM state_rows WHERE ${historyRows()}) AS s CROSS JOIN ${one(`json_extract(${validJson("s.")}, '$.entry')`)}`)};`);
}
