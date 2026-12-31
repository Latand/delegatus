import { expect, test } from "bun:test";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";
import { buildPipeline } from "@/lib/pipelines/store";
import { emptyRepositoryEntry, forgeViewOf, type ForgeCacheFile } from "./cache";
import { ForgeAppWriteRefused, forgeWriter } from "./appWrite";
import { creationIssueLinks, deliveredIssues, issueDeliveryHoldsArchive, issueDeliverySeatSignals, sweepIssueDelivery, type IssueDeliveryPorts } from "./issueDelivery";
import { editStoredWorkLinks, type StoredWorkLink } from "./workLinks";

const REPO = "acme/widgets";
const AT = "2026-11-01T12:00:00.000Z";
const NOW = Date.parse(AT) + 1000;
const link = (number = 3900, part = false): StoredWorkLink => ({ repository: REPO, number, kind: "issue", addedAt: AT, addedBy: "agent", ...(part ? { part: true } : {}) });
function lane(id = "lane", number = 3909): Pipeline {
  const p = buildPipeline({ id, task: "#3900 Deliver widget controls", taskIds: ["outcome"], project: "fixture", repoDir: "fixture", stages: [], srcPath: null, srcConversationId: null, now: AT });
  p.state = "completed"; p.closedAt = AT; p.workLinks = [link()];
  p.delivery = { target: { repository: "fixture", remote: `https://github.com/${REPO}.git`, branch: `refs/heads/${p.branch}`, pr: number }, disposition: "owner", publish: "disabled", ownerId: id, epoch: 1, active: false, journal: [] };
  p.merge = { state: "merged", mergedAt: AT, repository: REPO, prNumber: number } as Pipeline["merge"];
  return p;
}
function fixture(lanes = [lane()]) {
  let now = NOW;
  const data: ForgeCacheFile = { schemaVersion: 1, repositories: { [REPO]: emptyRepositoryEntry() } };
  const writes: string[][] = [], reads: string[][] = [];
  const comments: Array<{ body: string; created_at: string }> = [];
  // What the board tasks hold. The sweep has no port for it (#4928); it is
  // offered here so the tests below go red if task links are ever read again.
  const tasks: BoardTask[] = [];
  const issue = { state: "open", state_reason: null as string | null, pull_request: undefined as unknown };
  const primary = { number: 3909, state: "closed", merged_at: AT as string | null, merge_commit_sha: "c".repeat(40), base: { ref: "main", repo: { default_branch: "main" } }, title: "Deliver widget controls", head: { ref: "pipeline/lane", sha: "a".repeat(40) } };
  let closer: { number: number; repository: { nameWithOwner: string } } | null = null;
  const ports: IssueDeliveryPorts & { loadTasks(ids: ReadonlySet<string>): BoardTask[] } = {
    now: () => now, since: () => "2026-11-01T00:00:00.000Z", loadPipelines: () => lanes, loadTasks: ids => tasks.filter(t => ids.has(t.id)),
    repositoryOf: p => p.delivery ? REPO : null, pullRequestOf: p => p.delivery?.target.pr ? { repository: REPO, number: p.delivery.target.pr } : null,
    cache: () => ({ data, view: forgeViewOf(data) }), inspectTitle: async () => true,
    mutate: async (id, change) => { const p = lanes.find(p => p.id === id); return p ? change(p) : false; },
    run: async args => {
      reads.push(args);
      const route = args[1]!;
      if (route === "graphql") return JSON.stringify({ data: { repository: { issue: { timelineItems: { nodes: [{ closer }] } } } } });
      if (route.includes("/compare/")) return JSON.stringify({ base_commit: { sha: primary.merge_commit_sha }, merge_base_commit: { sha: "d".repeat(40) } });
      if (route.includes("/commits/") && route.endsWith("/pulls?per_page=100")) return JSON.stringify([]);
      if (route.includes("/pulls/")) return JSON.stringify(primary);
      if (route.includes("/comments?")) return JSON.stringify(comments);
      if (/\/issues\/\d+$/.test(route)) return JSON.stringify(issue);
      throw new Error(`Unexpected read ${route}`);
    },
    write: async (args, _repo, before) => {
      before?.(); writes.push(args);
      const values = args.filter((_, i) => args[i - 1] === "-f");
      const body = values.find(v => v.startsWith("body="));
      if (body) comments.push({ body: body.slice(5), created_at: AT });
      if (values.includes("state=closed")) { issue.state = "closed"; issue.state_reason = "completed"; }
      if (values.includes("state=open")) issue.state = "open";
      return "{}";
    },
  };
  return { lanes, ports, data, reads, writes, issue, primary, comments, tasks, sweep: () => sweepIssueDelivery(ports), advance: () => { now += 600_000; }, closer: (number: number) => { closer = { number, repository: { nameWithOwner: REPO } }; } };
}

test("reported title closes the delivered issue as completed once, independently of PR body", async () => {
  const f = fixture();
  f.lanes[0]!.workLinks = creationIssueLinks(f.lanes[0]!, { repository: REPO, cache: forgeViewOf(f.data), lanes: [] });
  await f.sweep();
  expect(f.comments.map(c => c.body)).toEqual(["Landed in #3909."]);
  expect(f.writes.at(-1)).toContain("state_reason=completed");
  expect(f.lanes[0]!.issueDelivery).toMatchObject([{ number: 3900, state: "closed", mode: "close", pr: 3909 }]);
  const calls = f.reads.length; f.issue.state = "open"; await f.sweep();
  expect(f.reads.length).toBe(calls); expect(f.writes).toHaveLength(2); expect(f.issue.state).toBe("open");
});

test.each(["#3900 Build", "acme/widgets#3900 Build", "Issue #3900: Build", "Build (#3900)"])("creation accepts first-line issue reference %s", title => {
  const f = fixture(); f.lanes[0]!.task = `${title}\nDetails #7`;
  expect(creationIssueLinks(f.lanes[0]!, { repository: REPO, cache: forgeViewOf(f.data), lanes: [] })).toMatchObject([{ number: 3900 }]);
});
test.each(["PR #3900 Build", "Build #3900 controls", "Build\n#3900", "other/widgets#3900 Build"])("creation ignores %s", title => {
  const f = fixture(); f.lanes[0]!.task = title;
  expect(creationIssueLinks(f.lanes[0]!, { repository: REPO, cache: forgeViewOf(f.data), lanes: [] })).toEqual([]);
});
function cached(f: ReturnType<typeof fixture>, n: number, state: "open" | "merged" | "closed", title = "Widget work", head = "pipeline/lane") {
  f.data.repositories[REPO]!.prs[String(n)] = { url: `https://github.com/${REPO}/pull/${n}`, state, headRefName: head, createdAt: AT, checkedAt: AT, closes: [], title, ...(state === "merged" ? { mergedAt: AT } : {}) };
}
test.each([false, true])("creation copies the recorded same-task predecessor with a warm cache=%s", warm => {
  const source = lane("source", 3845); source.workLinks = [link(7, true)];
  const unrelated = lane("unrelated", 3846); unrelated.workLinks = [link(8)];
  const next = lane("next"); next.task = "#3845 successor"; next.createdAt = new Date(NOW).toISOString();
  const f = fixture([unrelated, source, next]); if (warm) cached(f, 3845, "merged");
  const opts = { repository: REPO, cache: forgeViewOf(f.data), lanes: f.lanes };
  expect(creationIssueLinks(next, opts)).toEqual([link(7, true)]);
  source.taskIds = ["other"]; expect(creationIssueLinks(next, opts)).toEqual(warm ? [] : [
    { ...link(3845), kind: null, addedAt: next.createdAt },
  ]);
  expect(creationIssueLinks(next, { ...opts, predecessorId: "source" })).toEqual([link(7, true)]);
});
test.each([
  { warm: false, predecessor: true }, { warm: true, predecessor: true },
  { warm: false, predecessor: false }, { warm: true, predecessor: false },
])("legacy issue intent depends on its predecessor ($predecessor) with a warm cache=$warm", async ({ warm, predecessor }) => {
  const current = lane();
  current.task = predecessor ? "#3845: Continue widget work" : "#3909: Deliver widget controls";
  const source = lane("source", 3845);
  source.createdAt = "2026-11-01T10:00:00.000Z";
  source.workLinks = [];
  const later = lane("later");
  later.createdAt = new Date(NOW).toISOString();
  later.workLinks = [];
  const f = fixture(predecessor ? [source, current] : [current, later]);
  if (warm) cached(f, predecessor ? 3845 : 3909, "merged");
  await f.sweep();
  expect(f.issue.state).toBe(predecessor ? "open" : "closed");
  expect(f.comments.map(c => c.body)).toEqual([predecessor
    ? "Part of this issue landed in #3909: Deliver widget controls" : "Landed in #3909."]);
  expect(current.issueDelivery).toMatchObject([{ mode: predecessor ? "part" : "close", state: predecessor ? "noted" : "closed" }]);
  const io = [f.reads.length, f.writes.length];
  await f.sweep();
  expect([f.reads.length, f.writes.length]).toEqual(io);
});
test.each(["attached", "ambiguous", "other-repository", "untyped"] as const)(
  "a legacy successor settles its own PR with %s predecessor evidence", async evidence => {
    const current = lane();
    current.task = "#3845: Continue widget work";
    const source = lane("source", 3845);
    source.createdAt = "2026-11-01T10:00:00.000Z";
    source.delivery = undefined;
    source.merge = undefined;
    source.workLinks = [{
      ...link(3845),
      repository: evidence === "other-repository" ? "other/widgets" : REPO,
      kind: evidence === "untyped" ? null : "pr",
    }];
    if (evidence === "ambiguous") source.workLinks.push({ ...link(3846), kind: "pr" });
    const f = fixture([source, current]);
    const partial = evidence === "attached";
    await f.sweep();
    expect(current.issueDelivery).toMatchObject([{ pr: 3909, mode: partial ? "part" : "close", state: partial ? "noted" : "closed" }]);
    expect(f.issue.state).toBe(partial ? "open" : "closed");
    const route = `repos/${REPO}/issues/3900`;
    const note = partial ? "Part of this issue landed in #3909: Deliver widget controls" : "Landed in #3909.";
    expect(f.writes).toEqual([
      ["api", `${route}/comments`, "--method", "POST", "-f", `body=${note}`],
      ...(partial ? [] : [["api", route, "--method", "PATCH", "-f", "state=closed", "-f", "state_reason=completed"]]),
    ]);
    const io = [f.reads.length, f.writes.length];
    await f.sweep();
    expect([f.reads.length, f.writes.length]).toEqual(io);
  },
);
test("a landed legacy predecessor with an attached PR is fenced by its partial successor", async () => {
  const predecessor = lane("legacy", 3845);
  predecessor.workLinks = [link(3900), { ...link(3845), kind: "pr" }];
  predecessor.delivery = undefined;
  predecessor.merge = undefined;
  const successor = lane("successor", 3909);
  successor.task = "#3845 Continue widget work";
  successor.taskIds = [...predecessor.taskIds];
  successor.createdAt = new Date(NOW + 1_000).toISOString();
  successor.delivery!.target.branch = `refs/heads/${predecessor.branch}`;
  successor.delivery!.target.repository = REPO;
  successor.delivery!.epoch = 2;
  successor.delivery!.journal = [{ at: AT, kind: "claim", epoch: 2, ownerId: successor.id, reason: "target claimed", conversationId: null }];
  successor.workLinks = [link(3900, true)];
  const f = fixture([predecessor, successor]);
  cached(f, 3845, "merged", "Legacy implementation");
  f.ports.repositoryOf = () => REPO;
  f.ports.pullRequestOf = p => p.id === predecessor.id
    ? { repository: REPO, number: 3845 }
    : p.delivery?.target.pr ? { repository: REPO, number: p.delivery.target.pr } : null;
  const run = f.ports.run;
  f.ports.run = async args => {
    if (args[1] === `repos/${REPO}/pulls/3845`) return JSON.stringify({ ...f.primary, number: 3845, title: "Legacy implementation" });
    return run(args);
  };

  await f.sweep();

  expect(f.issue.state).toBe("open");
  expect(f.writes).toEqual([["api", `repos/${REPO}/issues/3900/comments`, "--method", "POST", "-f",
    "body=Part of this issue landed in #3909: Deliver widget controls"]]);
  expect(predecessor.issueDelivery).toMatchObject([{ mode: "close", state: "skipped" }]);
  expect(successor.issueDelivery).toMatchObject([{ mode: "part", state: "noted" }]);
});
test.each(["pr", "404"])("uncached title that resolves to %s is skipped without writes", async kind => {
  const f = fixture(); f.lanes[0]!.workLinks![0]!.kind = null;
  if (kind === "pr") f.issue.pull_request = {};
  else { const run = f.ports.run; f.ports.run = args => args[1]!.endsWith("/issues/3900") ? Promise.reject(new Error("HTTP 404")) : run(args); }
  await f.sweep(); expect(f.writes).toEqual([]); expect(f.lanes[0]!.issueDelivery).toMatchObject([{ state: "skipped", reason: "not-an-issue" }]);
});
/** The base fixture answers every issue route with one object; these tests need
 * each repository's own issues. `mergeWith` is GitHub's part of a merge: it
 * closes exactly what the PR body names with a closing keyword. */
function separateIssues(f: ReturnType<typeof fixture>) {
  const closed = new Set<string>();
  const { run, write } = f.ports;
  const issueOf = (route: string) => /^repos\/(.+)\/issues\/(\d+)$/.exec(route);
  f.ports.run = async args => {
    const issue = issueOf(args[1]!);
    if (!issue) return run(args);
    f.reads.push(args);
    return JSON.stringify(closed.has(`${issue[1]}#${issue[2]}`) ? { state: "closed", state_reason: "completed" } : { state: "open" });
  };
  f.ports.write = async (args, repository, before) => {
    const result = await write(args, repository, before);
    const issue = issueOf(args[1]!);
    if (issue && args.includes("state=closed")) closed.add(`${issue[1]}#${issue[2]}`);
    return result;
  };
  return {
    state: (reference: string) => closed.has(reference) ? "closed" : "open",
    mergeWith: (body: string) => {
      const references = [...body.matchAll(/\bCloses ([\w.-]+\/[\w.-]+)?#(\d+)/g)].map(([, repository = REPO, number]) => ({ repository, number: Number(number) }));
      cached(f, 3909, "merged");
      f.data.repositories[REPO]!.prs["3909"]!.closes = references.filter(r => r.repository === REPO).map(r => r.number);
      for (const reference of references) closed.add(`${reference.repository}#${reference.number}`);
    },
  };
}
test.each([
  { through: "a lane link", attached: true, body: "", target: `${REPO}#3901` },
  { through: "a closing keyword", attached: false, body: "Closes #3901", target: `${REPO}#3901` },
  // The same number as the local epic, in another repository.
  { through: "a closing keyword for another repository", attached: false, body: "Closes other/widgets#3900", target: "other/widgets#3900" },
])("a merge delivering a sub-issue through $through leaves the task's epic and sibling issue alone", async ({ attached, body, target }) => {
  const f = fixture(); f.lanes[0]!.task = "Deliver the first slice"; f.lanes[0]!.workLinks = attached ? [link(3901)] : [];
  f.tasks.push({ id: "outcome", workLinks: [link(3900), link(3901), link(3902)] } as BoardTask);
  const issues = separateIssues(f);
  issues.mergeWith(body);
  await f.sweep();
  expect(issues.state(target)).toBe("closed");
  expect([3900, 3902].map(number => issues.state(`${REPO}#${number}`))).toEqual(["open", "open"]);
  // The sweep adds nothing to what the keyword closed.
  expect(f.writes.map(args => args[1])).toEqual(attached ? [`repos/${REPO}/issues/3901/comments`, `repos/${REPO}/issues/3901`] : []);
  expect([...new Set(f.reads.flatMap(args => /\/issues\/(\d+)/.exec(args[1]!)?.[1] ?? []))]).toEqual(attached ? ["3901"] : []);
  expect(f.lanes[0]!.issueDelivery?.map(row => row.number) ?? []).toEqual(attached ? [3901] : []);
});
test("merging one lane leaves the issue of its sibling on the same task open", async () => {
  const first = lane("first", 3909), second = lane("second", 3910);
  first.workLinks = [link(3901)]; second.workLinks = [link(3902)]; delete second.merge;
  const f = fixture([first, second]);
  f.tasks.push({ id: "outcome", workLinks: [link(3901), link(3902)] } as BoardTask);
  separateIssues(f);
  await f.sweep();
  expect(f.writes.map(args => args[1])).toEqual([`repos/${REPO}/issues/3901/comments`, `repos/${REPO}/issues/3901`]);
  expect(second.issueDelivery).toBeUndefined();
});
test("a lane's partial link is never closed and its full link still closes, on the delivery repository only", async () => {
  const f = fixture();
  f.lanes[0]!.workLinks = [link(3901, true), { ...link(3902), part: false }, { ...link(3903), repository: "other/widgets" }];
  f.tasks.push({ id: "outcome", workLinks: [link(3901), link(3903)] } as BoardTask);
  separateIssues(f);
  await f.sweep();
  expect(f.writes.filter(args => args.includes("state=closed")).map(args => args[1])).toEqual([`repos/${REPO}/issues/3902`]);
  expect(f.comments.map(c => c.body).sort()).toEqual(["Landed in #3909.", "Part of this issue landed in #3909: Deliver widget controls"]);
  expect(f.reads.filter(args => args[1]!.includes("3903"))).toEqual([]);
  expect(deliveredIssues(f.lanes[0]!, REPO, forgeViewOf(f.data)).map(l => l.number)).toEqual([3901, 3902]);
});
test("an issue somebody reopened is not closed again by the next lane of the same task", async () => {
  const first = lane("first", 3909);
  const f = fixture([first]);
  f.tasks.push({ id: "outcome", workLinks: [link()] } as BoardTask);
  await f.sweep(); expect(f.issue.state).toBe("closed");
  f.issue.state = "open";
  const next = lane("next", 3910); next.task = "Deliver the next slice"; next.workLinks = [];
  f.lanes.push(next);
  const io = [f.reads.length, f.writes.length];
  await f.sweep();
  expect([f.reads.length, f.writes.length]).toEqual(io);
  expect(f.issue.state).toBe("open");
  expect(next.issueDelivery).toBeUndefined();
});
test.each(["pending", "refused"] as const)("a %s task-level receipt from before the change is dropped without a write, and a close already made stays", async state => {
  const f = fixture(); const p = f.lanes[0]!; p.task = "Deliver the first slice"; p.workLinks = [];
  f.tasks.push({ id: "outcome", workLinks: [link(), link(3901)] } as BoardTask);
  const made = { repository: REPO, number: 3901, mode: "close" as const, pr: 3909, at: AT, state: "closed" as const };
  p.issueDelivery = [{ repository: REPO, number: 3900, mode: "close", pr: 3909, at: AT, state, failures: state === "refused" ? 3 : 1, reason: "github-unavailable", retryAt: AT }, made];
  expect(issueDeliverySeatSignals(f.lanes, "fixture")).toHaveLength(state === "refused" ? 1 : 0);
  await f.sweep(); f.advance(); await f.sweep();
  expect(f.reads).toEqual([]); expect(f.writes).toEqual([]); expect(f.issue.state).toBe("open");
  expect(p.issueDelivery).toEqual([made]);
  expect(issueDeliverySeatSignals(f.lanes, "fixture")).toEqual([]);
  expect(issueDeliveryHoldsArchive(p, NOW)).toBe(false);
  // Attaching it to the lane afterwards is a delivery like any other.
  p.workLinks = [link()];
  await f.sweep();
  expect(f.issue.state).toBe("closed");
});
test("attach-link partial flag sets, preserves, clears and reports changes", () => {
  const meta = { now: AT, addedBy: "agent" as const };
  const edit = (links: StoredWorkLink[], part?: boolean) => editStoredWorkLinks(links, [{ ...link(), part }], [], meta);
  const added = edit([], true); expect(added).toMatchObject({ changed: true, links: [{ part: true }] });
  if (!added.ok) throw new Error("Attach refused");
  expect(edit(added.links)).toMatchObject({ changed: false, links: [{ part: true }] });
  const cleared = edit(added.links, false); expect(cleared).toMatchObject({ changed: true });
  if (!cleared.ok) throw new Error("Clear refused");
  expect(cleared.links[0]?.part).toBe(false);
  expect(edit([link()], false)).toMatchObject({ changed: true, links: [{ part: false }] });
  expect(edit([], false)).toMatchObject({ changed: true, links: [{ part: false }] });
  expect(edit(cleared.links)).toMatchObject({ changed: false, links: [{ part: false }] });
});
test("a successor's change to partial during credential acquisition prevents closure", async () => {
  const f = fixture();
  const p = f.lanes[0]!;
  p.delivery!.epoch = 2;
  p.workLinks = [{ ...link(), part: false }];
  const write = f.ports.write;
  f.ports.write = async (args, repository, before) => {
    await Promise.resolve();
    p.workLinks![0]!.part = true;
    return write(args, repository, before);
  };
  await f.sweep();
  expect(f.writes).toEqual([]);
  expect(p.issueDelivery).toMatchObject([{ mode: "close", state: "pending" }]);
  await f.sweep();
  expect(f.comments.map(c => c.body)).toEqual(["Part of this issue landed in #3909: Deliver widget controls"]);
  expect(f.writes).toHaveLength(1);
  expect(f.issue.state).toBe("open");
  expect(p.issueDelivery).toMatchObject([{ mode: "part", state: "noted" }]);
});
test("a successor claim during credential acquisition supersedes the old lane's full intent", async () => {
  const f = fixture();
  const old = f.lanes[0]!;
  old.workLinks = [{ ...link(), part: false }];
  const successor = lane("successor");
  successor.delivery!.target.branch = old.delivery!.target.branch;
  successor.delivery!.epoch = 2;
  const write = f.ports.write;
  f.ports.write = async (args, repository, before) => {
    await Promise.resolve();
    if (!f.lanes.includes(successor)) f.lanes.push(successor);
    return write(args, repository, before);
  };
  await f.sweep();
  expect(f.writes).toEqual([]);
  expect(successor.issueDelivery).toBeUndefined();
  await f.sweep();
  expect(f.writes).toHaveLength(1);
  expect(f.comments.map(c => c.body)).toEqual(["Part of this issue landed in #3909: Deliver widget controls"]);
  expect(f.issue.state).toBe("open");
  expect(successor.issueDelivery).toMatchObject([{ mode: "part", state: "noted" }]);
  expect(old.issueDelivery).toMatchObject([{ mode: "close", state: "skipped" }]);
});

test.each([
  { warm: false, before: true }, { warm: true, before: true }, { warm: false, before: false },
])("the verified carrier landing fences an earlier claim ($before) with a warm cache=$warm", async ({ warm, before }) => {
  const old = lane(), successor = lane("successor");
  const f = fixture([old, successor]);
  const workClosedAt = "2026-11-01T10:00:00.000Z";
  const claimAt = before ? "2026-11-01T11:00:00.000Z" : new Date(NOW).toISOString();
  for (const p of f.lanes) {
    p.merge = undefined;
    p.closedAt = workClosedAt;
    p.delivery!.target.branch = old.delivery!.target.branch;
  }
  successor.createdAt = claimAt;
  successor.delivery!.epoch = 2;
  successor.delivery!.journal = [{ at: claimAt, kind: "claim", epoch: 2, ownerId: successor.id, reason: "target claimed", conversationId: null }];
  cached(f, 3909, "closed");
  if (warm) cached(f, 4000, "merged", "Merge batch: #3909", "merge-batch/widgets");
  f.primary.merged_at = null;
  f.primary.base.ref = "integration/widgets";
  const run = f.ports.run;
  f.ports.run = args => args[1]!.endsWith("/pulls/4000") ? Promise.resolve(JSON.stringify({
    ...f.primary, number: 4000, merged_at: AT, base: { ref: "main", repo: { default_branch: "main" } },
    head: { ref: "merge-batch/widgets" }, title: "Merge batch: #3909",
  })) : run(args);
  f.ports.carriedLanding = async () => ({ state: "landed", batch: 4000, mergedAt: AT, commit: "c".repeat(40) });
  await f.sweep();
  expect(f.issue.state).toBe(before ? "open" : "closed");
  expect(f.writes.filter(args => args.includes("state=closed"))).toHaveLength(before ? 0 : 1);
  expect(f.comments.map(c => c.body)).toEqual([
    ...(before ? [] : ["Landed in #4000 (carrying #3909)."]),
    "Part of this issue landed in #4000 (carrying #3909): Deliver widget controls",
  ]);
  expect(old.issueDelivery).toMatchObject([{ mode: "close", state: before ? "skipped" : "closed", batch: 4000 }]);
  expect(successor.issueDelivery).toMatchObject([{ mode: "part", state: "noted", batch: 4000 }]);
  const io = [f.reads.length, f.writes.length];
  await f.sweep();
  expect([f.reads.length, f.writes.length]).toEqual(io);
});
test.each(["open", "own-close", "other-close", "full-close"])("partial delivery handles %s and deduplicates the note", async kind => {
  const f = fixture(); f.lanes[0]!.workLinks = [link(3900, true)];
  if (kind !== "open") { f.issue.state = "closed"; f.closer(kind === "other-close" ? 77 : 3909); }
  if (kind === "full-close") {
    const full = lane("full", 77); full.issueDelivery = [{ repository: REPO, number: 3900, mode: "close", pr: 77, state: "closed", at: AT }]; f.lanes.push(full);
  }
  await f.sweep(); await f.sweep();
  expect(f.comments.map(c => c.body)).toEqual(["Part of this issue landed in #3909: Deliver widget controls"]);
  expect(f.writes.filter(args => args.includes("state=open"))).toHaveLength(kind === "own-close" ? 1 : 0);
  expect(f.issue.state).toBe(["other-close", "full-close"].includes(kind) ? "closed" : "open");
});
test("partial note omits a title refused by the publication inspector", async () => {
  const f = fixture(); f.lanes[0]!.workLinks = [link(3900, true)];
  f.ports.inspectTitle = async title => (await (await import("@/lib/pipelines/stagePullRequest")).inspectPullRequestText("title", title)).ok;
  f.primary.title = "Widget ".repeat(20); await f.sweep();
  expect(f.comments[0]?.body).toBe("Part of this issue landed in #3909.");
});
test.each([
  ["cached", "merge-batch/widgets"],
  ["cached", "batch/11111111-1111-1111-1111-111111111111"],
  ["receipt", "merge-batch/widgets"],
] as const)("batch %s on %s closes both carried lanes, naming the batch", async (kind, branch) => {
  const f = fixture([lane("first", 3909), lane("second", 3910)]); f.lanes[1]!.workLinks = [link(3902)];
  f.primary.number = 4000; f.primary.head.ref = branch; f.primary.title = "Merge batch: #3909, #3910";
  if (kind === "cached") {
    for (const p of f.lanes) { delete p.merge; cached(f, p.delivery!.target.pr!, "closed"); }
    cached(f, 4000, "merged", f.primary.title, f.primary.head.ref);
  } else {
    for (const p of f.lanes) p.merge!.mergeCommit = "a".repeat(40);
    const run = f.ports.run;
    f.ports.run = async args => {
      const route = args[1]!;
      const work = /\/pulls\/(3909|3910)$/.exec(route);
      if (work) return JSON.stringify({ ...f.primary, number: Number(work[1]), base: { ref: "integration/widgets", repo: { default_branch: "main" } } });
      if (route.includes("/commits/")) return JSON.stringify([f.primary]);
      return run(args);
    };
    f.ports.carriedLanding = async (_lane, _repo, pr, _base, _head, hint) => {
      expect([3909, 3910]).toContain(pr);
      expect(hint).toMatchObject({ commit: "a".repeat(40), carrier: { number: 4000 } });
      return { state: "landed", batch: 4000, mergedAt: AT, commit: "a".repeat(40) };
    };
  }
  // Separate issue states while keeping the shared forge fixture compact.
  const run = f.ports.run; f.ports.run = args => /\/issues\/\d+$/.test(args[1]!) ? Promise.resolve(JSON.stringify({ state: f.writes.some(a => a[1] === args[1] && a.includes("state=closed")) ? "closed" : "open", state_reason: "completed" })) : run(args);
  await f.sweep();
  expect(f.comments.map(c => c.body)).toEqual(["Landed in #4000 (carrying #3909).", "Landed in #4000 (carrying #3910)."]);
  expect(f.lanes.map(p => p.issueDelivery?.[0]?.state)).toEqual(["closed", "closed"]);
});
test("partial issue closed by the batch is reopened", async () => {
  const f = fixture(); f.lanes[0]!.workLinks = [link(3900, true)]; f.issue.state = "closed"; f.closer(4000);
  cached(f, 3909, "closed"); cached(f, 4000, "merged", "Merge batch: #3909", "merge-batch/widgets");
  f.primary.head.ref = "merge-batch/widgets"; f.primary.title = "Merge batch: #3909";
  await f.sweep(); expect(f.issue.state).toBe("open"); expect(f.lanes[0]!.issueDelivery?.[0]?.state).toBe("reopened");
});
test("a human merge needs no runner merge record", async () => {
  const f = fixture(); delete f.lanes[0]!.merge; cached(f, 3909, "merged");
  await f.sweep(); expect(f.issue.state).toBe("closed");
});
test.each(["stale", "old", "other-base"])("primary landing check handles %s without a write", async kind => {
  const f = fixture(); if (kind === "stale") f.primary.merged_at = null;
  if (kind === "old") f.primary.merged_at = "2026-10-01T00:00:00Z";
  if (kind === "other-base") f.primary.base.ref = "release";
  await f.sweep(); expect(f.writes).toEqual([]);
  if (kind === "other-base") expect(f.lanes[0]!.issueDelivery?.[0]).toMatchObject({ state: "pending", failures: 0 });
});
test("old deliveries make no issue writes, and Git-only lanes make no forge calls", async () => {
  const f = fixture(); f.ports.since = () => "2026-11-02T00:00:00Z"; await f.sweep();
  expect(f.writes).toEqual([]);
  delete f.lanes[0]!.delivery; f.ports.since = () => AT;
  const reads = f.reads.length;
  expect(creationIssueLinks(f.lanes[0]!, { repository: null, cache: forgeViewOf(f.data), lanes: [] })).toEqual([]);
  await f.sweep(); expect(f.reads).toHaveLength(reads); expect(f.writes).toEqual([]);
});
test.each(["comment", "close", "reopen"])("a timed-out %s is reconciled before retry", async kind => {
  const f = fixture(); if (kind === "reopen") { f.lanes[0]!.workLinks = [link(3900, true)]; f.issue.state = "closed"; f.closer(3909); }
  const write = f.ports.write; let failed = false;
  f.ports.write = async (...args) => {
    const result = await write(...args);
    if (!failed && (kind === "comment" ? args[0][1]!.endsWith("/comments") : args[0].includes(kind === "close" ? "state=closed" : "state=open"))) { failed = true; throw new Error("timeout"); }
    return result;
  };
  await f.sweep(); expect(f.lanes[0]!.issueDelivery?.[0]).toMatchObject({ state: "pending", failures: 1 });
  f.advance(); await f.sweep();
  expect(f.comments).toHaveLength(1);
  expect(f.writes.filter(a => a.includes("state=closed"))).toHaveLength(kind === "reopen" ? 0 : 1);
  expect(f.lanes[0]!.issueDelivery?.[0]?.state).toBe(kind === "close" ? "already-closed" : kind === "comment" ? "closed" : "noted");
});
test("App refusal never falls back to a person and produces a seat signal", async () => {
  const f = fixture(); let personal = 0;
  f.ports.write = forgeWriter(async () => { personal++; return "{}"; }, async () => { throw new ForgeAppWriteRefused("grant unavailable"); }, () => true);
  await f.sweep(); expect(personal).toBe(0);
  expect(f.lanes[0]!.issueDelivery?.[0]).toMatchObject({ state: "refused", reason: "app-permission" });
  expect(issueDeliverySeatSignals(f.lanes, "fixture")).toHaveLength(1);
  expect(issueDeliverySeatSignals(f.lanes, "other")).toEqual([]);
});
test("three failures refuse, immediate retry does no I/O, archive hold has a bound", async () => {
  const f = fixture(); f.ports.run = async () => { throw new Error("offline"); };
  expect(issueDeliveryHoldsArchive(f.lanes[0]!, NOW)).toBe(true);
  for (let i = 0; i < 3; i++) { await f.sweep(); f.advance(); }
  expect(f.lanes[0]!.issueDelivery?.[0]).toMatchObject({ state: "refused", failures: 3, reason: "github-unavailable" });
  expect(issueDeliveryHoldsArchive(f.lanes[0]!, NOW)).toBe(false);
  delete f.lanes[0]!.issueDelivery;
  expect(issueDeliveryHoldsArchive(f.lanes[0]!, NOW + 31 * 86400_000)).toBe(false);
});
test("per-pass I/O is bounded to ten issues", async () => {
  const f = fixture(); f.lanes[0]!.workLinks = Array.from({ length: 15 }, (_, i) => link(100 + i));
  await f.sweep(); expect(f.lanes[0]!.issueDelivery).toHaveLength(10);
  await f.sweep(); expect(f.lanes[0]!.issueDelivery).toHaveLength(15);
});
test.each(["primary", "issue", "comments", "inspection", "credentials"])("detaching after the %s wait prevents every later write", async point => {
  const f = fixture(); if (point === "inspection") f.lanes[0]!.workLinks = [link(3900, true)];
  const detach = () => { f.lanes[0]!.workLinks = []; };
  const run = f.ports.run;
  f.ports.run = async args => {
    const result = await run(args);
    if ((point === "primary" && args[1]!.includes("/pulls/")) || (point === "issue" && args[1]!.endsWith("/issues/3900")) || (point === "comments" && args[1]!.includes("/comments?"))) detach();
    return result;
  };
  if (point === "inspection") f.ports.inspectTitle = async () => { detach(); return true; };
  if (point === "credentials") f.ports.write = async (_args, _repo, before) => { await Promise.resolve(); detach(); before?.(); throw new Error("Must not dispatch"); };
  await f.sweep(); expect(f.writes).toEqual([]);
});

test.each(["lane", "task"])("foreign repository issues on a %s never authorize a write", async source => {
  const f = fixture(); const foreign = { ...link(), repository: "other/widgets" };
  f.lanes[0]!.workLinks = source === "lane" ? [foreign] : [];
  if (source === "task") f.tasks.push({ id: "outcome", workLinks: [foreign] } as BoardTask);
  await f.sweep(); expect(f.reads).toEqual([]); expect(f.writes).toEqual([]);
});
test("canonical repository names preserve issue delivery after a rename", async () => {
  const f = fixture(); f.lanes[0]!.workLinks = [{ ...link(), repository: "acme/old-widgets" }];
  f.data.repositories["acme/old-widgets"] = { ...emptyRepositoryEntry(), canonical: REPO };
  await f.sweep(); expect(f.lanes[0]!.issueDelivery?.[0]).toMatchObject({ repository: REPO, state: "closed" });
});
test("a warm cache snapshot avoids history rescans and a replacement refines the landing", async () => {
  const f = fixture(); delete f.lanes[0]!.merge; cached(f, 3909, "open");
  let scans = 0;
  f.data.repositories[REPO]!.prs = new Proxy(f.data.repositories[REPO]!.prs, { ownKeys: object => { scans++; return Reflect.ownKeys(object); } });
  const view = forgeViewOf(f.data); f.ports.cache = () => ({ data: f.data, view });
  await f.sweep(); const first = scans; await f.sweep();
  expect(scans).toBe(first); expect(f.reads).toEqual([]);
  const data: ForgeCacheFile = { ...f.data, repositories: { [REPO]: { ...emptyRepositoryEntry(), prs: { "3909": { ...f.data.repositories[REPO]!.prs["3909"]!, state: "merged", mergedAt: AT } } } } };
  f.ports.cache = () => ({ data, view: forgeViewOf(data) });
  await f.sweep(); expect(f.issue.state).toBe("closed");
});
test("an authoritative merge settles a closed cache entry without waiting for cache replacement", async () => {
  const f = fixture(); f.lanes[0]!.merge = undefined; cached(f, 3909, "closed");
  await f.sweep(); expect(f.issue.state).toBe("closed");
});
test.each(["closer", "pending-save"])("a detached link after the %s await cannot write", async point => {
  const f = fixture();
  if (point === "closer") {
    f.lanes[0]!.workLinks = [link(3900, true)]; f.issue.state = "closed"; f.closer(3909);
    const run = f.ports.run; f.ports.run = async args => { const result = await run(args); if (args[1] === "graphql") f.lanes[0]!.workLinks = []; return result; };
  } else {
    const mutate = f.ports.mutate; f.ports.mutate = async (...args) => { const result = await mutate(...args); f.lanes[0]!.workLinks = []; return result; };
  }
  await f.sweep(); expect(f.writes).toEqual([]);
});
test.each(["closer", "readback", "comments"])("a refused %s read keeps its reason and retries without claiming delivery", async point => {
  const f = fixture();
  if (point === "closer") { f.lanes[0]!.workLinks = [link(3900, true)]; f.issue.state = "closed"; }
  const run = f.ports.run;
  f.ports.run = async args => {
    if ((point === "closer" && args[1] === "graphql") || (point === "comments" && args[1]!.includes("/comments?")) || (point === "readback" && f.issue.state === "closed")) throw new Error("unavailable");
    return run(args);
  };
  await f.sweep(); expect(f.lanes[0]!.issueDelivery?.[0]).toMatchObject({ state: "pending", failures: 1, reason: "github-unavailable" });
});

test.each(["missing", "malformed", "multiple"])("paginated comment output handles %s pages", async kind => {
  const f = fixture(); const run = f.ports.run;
  f.ports.run = async args => {
    if (!args[1]!.includes("/comments?")) return run(args);
    expect(args.slice(-3)).toEqual(["--paginate", "--jq", "@json"]);
    return kind === "missing" ? "" : kind === "malformed" ? "{}" : `[]\n${JSON.stringify([{ body: "Landed in #3909.", created_at: AT }])}\n[]\n`;
  };
  await f.sweep();
  if (kind === "multiple") {
    expect(f.lanes[0]!.issueDelivery?.[0]?.state).toBe("closed");
    expect(f.writes).toHaveLength(1); expect(f.comments).toEqual([]);
  } else {
    expect(f.lanes[0]!.issueDelivery?.[0]).toMatchObject({ state: "pending", reason: "github-unavailable" }); expect(f.writes).toEqual([]);
  }
});


test("a repository rename preserves final delivery when a person reopens the issue", async () => {
  const f = fixture(); await f.sweep(); f.issue.state = "open";
  const data: ForgeCacheFile = { ...f.data, repositories: { [REPO]: { ...f.data.repositories[REPO]!, canonical: "acme/renamed-widgets" } } };
  f.ports.cache = () => ({ data, view: forgeViewOf(data) });
  const calls = f.reads.length; await f.sweep();
  expect(f.reads).toHaveLength(calls); expect(f.writes).toHaveLength(2); expect(f.issue.state).toBe("open");
});


test.each(["git-only", "ordinary", "issue", "refresh"])("creation reads only the needed context for %s", kind => {
  const f = fixture(); const p = f.lanes[0]!;
  p.task = kind === "issue" ? "Issue #3900: Widget controls" : "Widget controls";
  const reads = { cache: 0, lanes: 0, predecessor: 0 };
  const links = creationIssueLinks(p, {
    repository: kind === "git-only" ? null : REPO,
    cache: () => { reads.cache++; return forgeViewOf(f.data); },
    lanes: () => { reads.lanes++; expect(kind).toBe("issue"); return []; },
    ...(kind === "refresh" ? { predecessorId: "prior" } : {}),
    predecessor: id => { expect(id).toBe("prior"); reads.predecessor++; return { ...p, id, workLinks: [link(3900, true)] }; },
  });
  expect(reads).toEqual({ cache: ["issue", "refresh"].includes(kind) ? 1 : 0, lanes: kind === "issue" ? 1 : 0, predecessor: kind === "refresh" ? 1 : 0 });
  expect(links).toHaveLength(["issue", "refresh"].includes(kind) ? 1 : 0);
  if (kind === "refresh") expect(links[0]?.part).toBe(true);
});

test("a batch-branch delivery waits for its merge commit to reach the default branch", async () => {
  const f = fixture(); f.primary.base.ref = "batch/widgets";
  let landed = false, reads = 0;
  f.ports.readLanding = async args => {
    reads++;
    expect(args[1]).toBe(`repos/${REPO}/compare/${"c".repeat(40)}...main?per_page=1`);
    return JSON.stringify({ base_commit: { sha: "c".repeat(40) }, merge_base_commit: { sha: (landed ? "c" : "d").repeat(40) } });
  };
  await f.sweep();
  expect(f.lanes[0]!.issueDelivery).toMatchObject([{ state: "pending", failures: 0 }]);
  expect(f.writes).toEqual([]);
  await f.sweep(); expect(reads).toBe(1);
  f.advance(); landed = true; await f.sweep();
  expect(f.issue.state).toBe("closed");
  expect(f.lanes[0]!.issueDelivery).toMatchObject([{ state: "closed" }]);
});

test("a successor claim between the work merge and observed arrival on main fences earlier closure", async () => {
  const old = lane(), successor = lane("successor");
  const claimAt = "2026-11-01T11:30:00.000Z";
  old.workLinks = [{ ...link(), part: false }];
  successor.createdAt = claimAt;
  successor.workLinks = [link(3900, true)];
  const delivery = successor.delivery!;
  delivery.target.branch = old.delivery!.target.branch;
  delivery.epoch = 2;
  delivery.journal = [{ at: claimAt, kind: "claim", epoch: 2, ownerId: successor.id, reason: "target claimed", conversationId: null }];
  const f = fixture([old, successor]);
  f.primary.base.ref = "integration/widgets";
  f.primary.merged_at = "2026-11-01T11:00:00.000Z";
  let landed = false;
  let comparisons = 0;
  f.ports.readLanding = async () => {
    comparisons++;
    return JSON.stringify({
      base_commit: { sha: f.primary.merge_commit_sha },
      merge_base_commit: { sha: landed ? f.primary.merge_commit_sha : "d".repeat(40) },
    });
  };

  await f.sweep();
  expect(comparisons).toBe(2);
  expect(f.writes).toEqual([]);
  expect(old.issueDelivery).toMatchObject([{ mode: "close", state: "pending" }]);
  expect(successor.issueDelivery).toMatchObject([{ mode: "part", state: "pending" }]);

  f.advance();
  landed = true;
  await f.sweep();
  expect(comparisons).toBe(4);
  expect(f.issue.state).toBe("open");
  expect(old.issueDelivery).toMatchObject([{ mode: "close", state: "skipped" }]);
  expect(successor.issueDelivery).toMatchObject([{ mode: "part", state: "noted" }]);
  expect(f.writes).toEqual([["api", `repos/${REPO}/issues/3900/comments`, "--method", "POST", "-f",
    "body=Part of this issue landed in #3909: Deliver widget controls"]]);
  const io = [comparisons, f.reads.length, f.writes.length];
  await f.sweep();
  expect([comparisons, f.reads.length, f.writes.length]).toEqual(io);
});

test.each(["batch/widgets", "stage/widgets", "integration/widgets", "release"])("a partial delivery through %s stays open after reaching main", async branch => {
  const f = fixture(); f.primary.base.ref = branch; f.lanes[0]!.workLinks![0]!.part = true;
  f.ports.readLanding = async () => JSON.stringify({ base_commit: { sha: "c".repeat(40) }, merge_base_commit: { sha: "c".repeat(40) } });
  await f.sweep();
  expect(f.issue.state).toBe("open"); expect(f.comments).toHaveLength(1);
  expect(f.lanes[0]!.issueDelivery).toMatchObject([{ state: "noted" }]);
});

test.each(["bad-sha", "wrong-base", "invalid-proof", "offline"])("batch landing refuses %s evidence before an issue write", async mode => {
  const f = fixture(); f.primary.base.ref = "batch/widgets";
  if (mode === "bad-sha") f.primary.merge_commit_sha = "../main";
  let reads = 0;
  f.ports.readLanding = async () => {
    reads++;
    if (mode === "offline") throw new Error("offline");
    return JSON.stringify({ base_commit: { sha: (mode === "wrong-base" ? "d" : "c").repeat(40) },
      ...(mode === "invalid-proof" ? {} : { merge_base_commit: { sha: "c".repeat(40) } }) });
  };
  await f.sweep(); expect(f.writes).toEqual([]);
  expect(f.lanes[0]!.issueDelivery).toMatchObject([{ state: "pending", failures: 1, reason: "github-unavailable" }]);
  expect(reads).toBe(mode === "bad-sha" ? 0 : 1);
});

test("detaching during the batch comparison prevents every later write", async () => {
  const f = fixture(); f.primary.base.ref = "batch/widgets";
  f.ports.readLanding = async () => {
    f.lanes[0]!.workLinks = [];
    return JSON.stringify({ base_commit: { sha: "c".repeat(40) }, merge_base_commit: { sha: "c".repeat(40) } });
  };
  await f.sweep(); expect(f.writes).toEqual([]);
});

test("a waiting batch delivery leaves the sweep free to settle a peer", async () => {
  const first = lane("waiting"), peer = lane("peer", 3910); peer.workLinks = [link(3901)];
  const f = fixture([first, peer]); f.primary.base.ref = "batch/widgets";
  const run = f.ports.run;
  f.ports.run = async args => args[1]!.endsWith("/pulls/3910")
    ? JSON.stringify({ ...f.primary, base: { ref: "main", repo: { default_branch: "main" } } }) : run(args);
  f.ports.readLanding = async () => JSON.stringify({ base_commit: { sha: "c".repeat(40) }, merge_base_commit: { sha: "d".repeat(40) } });
  await f.sweep();
  expect(first.issueDelivery).toMatchObject([{ state: "pending", failures: 0 }]);
  expect(peer.issueDelivery).toMatchObject([{ state: "closed" }]);
  expect(f.writes.every(args => args[1]!.includes("/issues/3901"))).toBe(true);
});

test("a durable pending receipt holds archival until its existing thirty-day bound", () => {
  const p = lane(); p.workLinks = [];
  p.issueDelivery = [{ repository: REPO, number: 3900, pr: 3909, mode: "close", state: "pending", at: AT }];
  expect(issueDeliveryHoldsArchive(p, Date.parse(AT) + 10 * 86400_000)).toBe(true);
  expect(issueDeliveryHoldsArchive(p, Date.parse(AT) + 31 * 86400_000)).toBe(false);
});

test.each([false, true])("a locally squashed closed PR waits for its carrier and settles partial=%s", async partial => {
  const f = fixture(); const p = f.lanes[0]!; p.merge = undefined;
  cached(f, 3909, "closed"); f.primary.merged_at = null; f.primary.base.ref = "batch/widgets";
  if (partial) { p.workLinks![0]!.part = true; f.issue.state = "closed"; f.closer(4000); }
  let merged = false, proofs = 0;
  const run = f.ports.run;
  f.ports.run = async args => args[1]!.endsWith("/pulls/4000") ? JSON.stringify({
    number: 4000, state: merged ? "closed" : "open", merged_at: merged ? AT : null,
    base: { ref: "main", repo: { default_branch: "main" } }, head: { ref: "batch/widgets" }, title: "Widget batch",
  }) : run(args);
  f.ports.carriedLanding = async (_lane, repository, pr, base, head) => {
    proofs++; expect({ repository, pr, base, head }).toEqual({ repository: REPO, pr: 3909, base: "main", head: "a".repeat(40) });
    return merged ? { state: "landed", batch: 4000, mergedAt: AT, commit: "c".repeat(40) } : { state: "waiting", batch: 4000 };
  };
  await f.sweep(); expect(p.issueDelivery).toMatchObject([{ state: "pending", batch: 4000, failures: 0 }]);
  expect(f.writes).toEqual([]);
  f.advance(); await f.sweep(); expect(proofs).toBe(1);
  f.advance(); merged = true; await f.sweep();
  expect(p.issueDelivery).toMatchObject([{ state: partial ? "reopened" : "closed", batch: 4000 }]);
  expect(f.issue.state).toBe(partial ? "open" : "closed");
  expect(f.comments).toHaveLength(1);
  expect(f.comments[0]!.body).toContain("#4000 (carrying #3909)");
});

test("closed batch probes without a receipt never spend the entire sweep on the same lanes", async () => {
  const lanes = Array.from({ length: 13 }, (_, index) => {
    const p = lane(`lane-${index}`, 4000 + index); p.merge = undefined; p.workLinks = [link(5000 + index, index === 12)]; return p;
  });
  const f = fixture(lanes); f.primary.merged_at = null; f.primary.base.ref = "batch/widgets";
  for (let index = 0; index < lanes.length; index++) cached(f, 4000 + index, "closed");
  f.ports.carriedLanding = async () => ({ state: "waiting" });
  await f.sweep(); expect(lanes.filter(p => p.issueDelivery?.length)).toHaveLength(10);
  f.advance(); await f.sweep(); expect(lanes.filter(p => p.issueDelivery?.length)).toHaveLength(13);
  expect(lanes[12]!.issueDelivery?.[0]?.mode).toBe("part");
  expect(f.writes).toEqual([]);
});

test("detaching while closed-PR patch verification waits prevents issue writes", async () => {
  const f = fixture(); f.lanes[0]!.merge = undefined; cached(f, 3909, "closed");
  f.primary.merged_at = null; f.primary.base.ref = "batch/widgets";
  f.ports.carriedLanding = async () => {
    f.lanes[0]!.workLinks = [];
    return { state: "landed", batch: 4000, mergedAt: AT, commit: "c".repeat(40) };
  };
  await f.sweep(); expect(f.writes).toEqual([]);
});

test.each(["proof", "issue", "comments", "credentials"] as const)("a reviewed head changed during %s prevents later issue writes", async point => {
  const f = fixture(); const p = f.lanes[0]!; p.merge = undefined; p.lastPassedCommit = "a".repeat(40);
  cached(f, 3909, "closed"); f.primary.merged_at = null; f.primary.base.ref = "batch/widgets";
  const run = f.ports.run;
  f.ports.run = async args => {
    if (args[1]!.endsWith("/pulls/4000")) return JSON.stringify({ number: 4000, merged_at: AT, head: { ref: "batch/widgets" }, base: { ref: "main", repo: { default_branch: "main" } } });
    const value = await run(args);
    if ((point === "issue" && args[1]!.endsWith("/issues/3900")) || (point === "comments" && args[1]!.includes("/issues/3900/comments?"))) p.lastPassedCommit = "b".repeat(40);
    return value;
  };
  f.ports.carriedLanding = async () => {
    if (point === "proof") p.lastPassedCommit = "b".repeat(40);
    return { state: "landed", batch: 4000, mergedAt: AT, commit: "c".repeat(40) };
  };
  if (point === "credentials") f.ports.write = async (_args, _repository, before) => {
    p.lastPassedCommit = "b".repeat(40); before?.(); throw new Error("Must not dispatch");
  };
  await f.sweep(); expect(f.writes).toEqual([]);
});

test("a changed reviewed head invalidates a cached open carrier", async () => {
  const f = fixture(); const p = f.lanes[0]!; p.merge = undefined; p.lastPassedCommit = "a".repeat(40);
  cached(f, 3909, "closed"); f.primary.merged_at = null; f.primary.base.ref = "batch/widgets";
  const heads: string[] = [], run = f.ports.run;
  f.ports.run = async args => args[1]!.endsWith("/pulls/4000")
    ? JSON.stringify({ state: "open", merged_at: null, head: { ref: "batch/old" } }) : run(args);
  f.ports.carriedLanding = async (_lane, _repo, _pr, _base, head) => {
    heads.push(head);
    return { state: "waiting", batch: head === "a".repeat(40) ? 4000 : 5000, commit: "c".repeat(40) };
  };
  await f.sweep(); f.advance(); p.lastPassedCommit = "b".repeat(40); await f.sweep();
  expect(heads).toEqual(["a".repeat(40), "b".repeat(40)]);
  expect(p.issueDelivery).toMatchObject([{ state: "pending", batch: 5000, batchHead: "b".repeat(40) }]);
  expect(f.writes).toEqual([]);
});

test("a declined cached carrier is replaced only by a fresh verified landing", async () => {
  const f = fixture(); const p = f.lanes[0]!; p.merge = undefined; p.lastPassedCommit = "a".repeat(40);
  cached(f, 3909, "closed"); f.primary.merged_at = null; f.primary.base.ref = "batch/widgets";
  let proofs = 0;
  const run = f.ports.run;
  f.ports.run = async args => {
    if (args[1]!.endsWith("/pulls/4000")) return JSON.stringify({ state: "closed", merged_at: null, head: { ref: "batch/declined" } });
    if (args[1]!.endsWith("/pulls/5000")) return JSON.stringify({ number: 5000, state: "closed", merged_at: AT, head: { ref: "batch/widgets" }, base: { ref: "main", repo: { default_branch: "main" } } });
    return run(args);
  };
  f.ports.carriedLanding = async () => ++proofs === 1
    ? { state: "waiting", batch: 4000, commit: "c".repeat(40) }
    : { state: "landed", batch: 5000, mergedAt: AT, commit: "d".repeat(40) };
  await f.sweep(); expect(f.writes).toEqual([]);
  f.advance(); await f.sweep();
  expect(proofs).toBe(2);
  expect(p.issueDelivery).toMatchObject([{ state: "closed", batch: 5000, batchCommit: "d".repeat(40) }]);
});

test("a merged carrier without patch proof exhausts its durable retries and raises attention", async () => {
  const f = fixture(); const p = f.lanes[0]!; p.merge = undefined; p.lastPassedCommit = "a".repeat(40);
  cached(f, 3909, "closed"); f.primary.merged_at = null; f.primary.base.ref = "batch/widgets";
  const run = f.ports.run;
  f.ports.run = async args => args[1]!.endsWith("/pulls/4000")
    ? JSON.stringify({ state: "closed", merged_at: AT, head: { ref: "batch/widgets" } }) : run(args);
  let proofs = 0;
  f.ports.carriedLanding = async () => {
    proofs++;
    return { state: "waiting", batch: 4000, commit: "c".repeat(40), unproven: true };
  };
  for (let index = 0; index < 3; index++) { await f.sweep(); f.advance(); }
  expect(p.issueDelivery).toMatchObject([{ state: "refused", reason: "github-unavailable", failures: 3 }]);
  expect(issueDeliverySeatSignals([p], "fixture")).toHaveLength(1);
  await f.sweep(); expect(proofs).toBe(3); expect(f.writes).toEqual([]);
});

test.each(["delivered", "head-changed", "carrier-changed"] as const)("an ordinary default-branch carrier binds its proof through settlement (%s)", async mode => {
  const f = fixture(), p = f.lanes[0]!; p.merge = undefined;
  cached(f, 3909, "merged");
  f.data.repositories[REPO]!.prs["3909"]!.mergedAt = "2026-10-31T13:00:00.000Z";
  f.primary.merged_at = "2026-10-31T13:00:00.000Z";
  f.primary.base.ref = "integration";
  f.lanes[0]!.workLinks = [link(3900, true)];
  f.issue.state = "closed";
  const original = f.ports.run;
  let carrierTip = "d".repeat(40);
  f.ports.run = async args => {
    const route = args[1]!;
    if (route.endsWith("/pulls/4000")) return JSON.stringify({ ...f.primary, number: 4000, merged_at: AT,
      merge_commit_sha: carrierTip,
      base: { ref: "main", repo: { default_branch: "main" } }, head: { ref: "integration/widgets" }, title: "Widget integration" });
    if (route.includes("/commits/") && route.endsWith("/pulls?per_page=100")) return JSON.stringify([
      { ...f.primary, number: 4000, merged_at: AT, base: { ref: "main", repo: { default_branch: "main" } },
        head: { ref: "integration/widgets" }, title: "Widget integration" },
    ]);
    return original(args);
  };
  let proofs = 0;
  f.ports.carriedLanding = async (_lane, repository, pr, base, head, hint) => {
    proofs++;
    expect({ repository, pr, base, head }).toEqual({ repository: REPO, pr: 3909, base: "main", head: f.primary.head.sha });
    expect(hint).toMatchObject({ commit: f.primary.merge_commit_sha, carrier: { number: 4000, merge_commit_sha: carrierTip } });
    if (mode === "head-changed") p.lastPassedCommit = "e".repeat(40);
    if (mode === "carrier-changed") carrierTip = "f".repeat(40);
    return { state: "landed", batch: 4000, mergedAt: AT, commit: f.primary.merge_commit_sha };
  };
  f.closer(4000);
  await f.sweep();
  expect(proofs).toBe(1);
  if (mode === "delivered") {
    expect(f.issue.state).toBe("open");
    expect(f.writes.filter(args => args.includes("state=open"))).toHaveLength(1);
    expect(p.issueDelivery).toMatchObject([{ state: "reopened", batch: 4000 }]);
  } else {
    expect(f.issue.state).toBe("closed");
    expect(f.writes).toEqual([]);
    expect(p.issueDelivery).toMatchObject([{ state: "pending" }]);
  }
});

test("an integration merge stays pending until its default-branch carrier lands", async () => {
  const f = fixture(), p = f.lanes[0]!; p.merge = undefined; p.closedAt = "2026-10-31T12:00:00.000Z";
  cached(f, 3909, "closed"); f.primary.merged_at = "2026-10-31T13:00:00.000Z";
  f.primary.base.ref = "integration/widgets";
  let carrierMergedAt: string | null = null;
  const run = f.ports.run;
  f.ports.run = async args => {
    const route = args[1]!;
    if (route.endsWith("/pulls/4000")) return JSON.stringify({ ...f.primary, number: 4000, merged_at: carrierMergedAt,
      state: carrierMergedAt ? "closed" : "open", base: { ref: "main", repo: { default_branch: "main" } },
      head: { ref: "integration/widgets" }, title: "Widget integration" });
    if (route.includes("/commits/") && route.endsWith("/pulls?per_page=100")) return JSON.stringify([
      { number: 4000, merged_at: carrierMergedAt, state: carrierMergedAt ? "closed" : "open",
        base: { ref: "main", repo: { default_branch: "main" } }, head: { ref: "integration/widgets" }, title: "Widget integration" },
    ]);
    return run(args);
  };
  let proofs = 0;
  f.ports.carriedLanding = async () => {
    proofs++;
    return { state: "landed", batch: 4000, mergedAt: AT, commit: f.primary.merge_commit_sha };
  };
  await f.sweep();
  expect(proofs).toBe(0);
  expect(p.issueDelivery).toMatchObject([{ state: "pending" }]);
  expect(f.writes).toEqual([]);
  carrierMergedAt = AT; f.advance();
  await f.sweep();
  expect(proofs).toBe(1);
  expect(p.issueDelivery).toMatchObject([{ state: "closed", batch: 4000 }]);
  expect(f.writes.filter(args => args.includes("state=closed"))).toHaveLength(1);
});

test.each([false, true])("a carrier landing controls rollout even when its work PR closed earlier: backfill=%s", async backfill => {
  const f = fixture(), p = f.lanes[0]!; p.merge = undefined;
  p.closedAt = "2026-10-31T12:00:00.000Z"; cached(f, 3909, "closed");
  f.primary.merged_at = null; f.primary.base.ref = "integration/widgets";
  const mergedAt = backfill ? "2026-10-31T13:00:00.000Z" : AT;
  const read = f.ports.run;
  f.ports.run = async args => args[1]!.endsWith("/pulls/4000")
    ? JSON.stringify({ ...f.primary, number: 4000, merged_at: mergedAt, base: { ref: "main", repo: { default_branch: "main" } } }) : read(args);
  f.ports.carriedLanding = async () => ({ state: "landed", batch: 4000, mergedAt, commit: "c".repeat(40) });
  await f.sweep(); expect(p.issueDelivery?.[0]?.state).toBe(backfill ? "skipped" : "closed");
  expect(f.writes).toHaveLength(backfill ? 0 : 2);
  const calls = f.reads.length; await f.sweep(); expect(f.reads.length).toBe(calls);
});

test("partial issue comments omit a localized PR title", async () => {
  const p = lane(); p.workLinks = [link(3900, true)];
  const f = fixture([p]); f.primary.title = "Виправити публікацію";
  await f.sweep();
  expect(f.comments.map(c => c.body)).toEqual(["Part of this issue landed in #3909."]);
});
