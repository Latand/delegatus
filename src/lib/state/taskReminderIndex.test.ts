import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initializeStateCollections } from "./sqliteStateStore";
import { taskListSeekSql } from "./taskListIndexes";
import { OVERDUE_TASK_KEYS_SQL, waitingPages } from "./taskReminderIndex";

// Python exposes the SQLite VM progress counter. Count the production
// statements, including rejected rows, temporary sorts and empty seeks.
test.skipIf(process.platform !== "linux")("distinct deadlines and sparse service queues have bounded SQLite work", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "reminder-work-"));
  const file = path.join(root, "state.sqlite");
  try {
    initializeStateCollections(file, [{ collection: "tasks", migrationId: "work", schemaVersion: 1,
      key: (row: { id: string }) => row.id, loadRecords: () => [] }]);
    const sql = { due: OVERDUE_TASK_KEYS_SQL, hold: waitingPages.hold, wrap: waitingPages.wrap,
      waiting: waitingPages.waiting, head: taskListSeekSql(false, "head"),
      tied: taskListSeekSql(false, "tied"), older: taskListSeekSql(false, "older") };
    const script = `
import datetime, json, sqlite3, sys
db = sqlite3.connect(sys.argv[1])
sql = json.loads(sys.argv[2])
project, now = 'legatus:local', 1798113600000
def iso(ms):
    return datetime.datetime.fromtimestamp(ms / 1000, datetime.timezone.utc).isoformat(timespec='milliseconds')
at = iso(now-360000000)
due = now-1800000
def add(key, deadline, until=None, owner=project):
    task = dict(id=key, project=owner, status='inbox', chosen=True, createdAt=at, updatedAt=at, dueAt=iso(deadline))
    if until is not None:
        task['hold'] = dict(kind='postponed', by='agent', since=at, until=iso(until))
    db.execute("""INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active,task_due_ms,task_hold_ms)
        VALUES ('tasks',?,?,1,1,0,?,?)""", ('t:'+key,json.dumps(task),deadline,until))
def measure(name, params, expected):
    if name not in ('head','tied','older'):
        params = {str(i+1):v for i,v in enumerate(params)}
    steps = [0]
    def increment():
        steps[0] += 1
        return 0
    db.set_progress_handler(increment, 1)
    rows = db.execute(sql[name], params).fetchall()
    db.set_progress_handler(None, 0)
    assert [r[0] for r in rows] == expected, (name, rows[:3], expected[:3])
    return steps[0]
counts = {}
for size in [500,5000]:
    db.execute("DELETE FROM state_rows WHERE collection='tasks'")
    for i in range(size):
        add(f'd{i:05}',due,now-(i+1)*60000)
    args = [json.dumps([project]),json.dumps(['']),now,'[]',51,'null','[]']
    def check(name, value):
        counts.setdefault(name, []).append(value)
    check('due',measure('due',args,[f't:d{i:05}' for i in range(51)]))
    args[5] = json.dumps([1,due,f't:d{size-11:05}'])
    check('sweep',measure('due',args,[f't:d{i:05}' for i in [*range(25),*range(size-10,size)]]))
    holds = [project,json.dumps(['']),now,'[]',now-360000001,'',51]
    check('overdue holds',measure('hold',holds,[]))
    for i in range(size):
        add(f'h{i:05}',now+600000000,now+(i+1)*60000)
        add(f'w{i:05}',due)
    waiting = [project,json.dumps(['']),now,'[]',iso(now-3600000)]
    check('future',measure('hold',holds,[]))
    check('waiting',measure('waiting',waiting,[]))
    add('z-hold',now+1,now)
    add('z-wait',now+1)
    check('elapsed',measure('hold',holds,['t:z-hold']))
    check('wrap',measure('wrap',holds[:4]+[now,'',51],['t:z-hold']))
    check('unstarted',measure('waiting',waiting,['t:z-wait']))
    for expected in [[], ['a']]:
        if expected: add('a',due,None,'ordinary')
        for phase,bounds in [('head',['']),('tied',[at,'zz']),('older',[iso(now),''])]:
            check(phase+str(len(expected)),measure(phase,['inbox',*bounds,65],expected))
print(json.dumps(counts))
`;
    const result = Bun.spawnSync(["python3", "-c", script, file, JSON.stringify(sql)]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const counts = JSON.parse(result.stdout.toString()) as Record<string, [number, number]>;
    for (const [name, [small, large]] of Object.entries(counts)) {
      expect(large, name + " " + JSON.stringify(counts)).toBeLessThan(small + 1000);
      expect(large, name).toBeLessThan(50000);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 60_000);
