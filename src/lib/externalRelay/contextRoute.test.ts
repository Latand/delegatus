import { expect, test } from "bun:test";
import type { LinkedContext, LinkedPeer } from "@/lib/links/linked";
import { chooseRelayRoute, routeEvidence, ROUTE_HISTORY_LIMIT, ROUTE_WEIGHTS, routeLabelsShown, type RoutePorts } from "./contextRoute";

// Invented projects and installs only.
const labels = new Map([["repo-atlas", "Atlas Compose"], ["repo-beacon", "Beacon"], ["repo-cobalt", "Cobalt"]]);
const directory = { names: new Map<string, Set<string>>(), labels, canonical: (project: string) => project };
const allowed = new Set(["repo-atlas", "repo-beacon"]);
const peer = (install: string, label: string, projects: string[], side: "peer" | "grant" = "peer"): LinkedPeer =>
  ({ key: `${side}:${install}`, side, id: `${install}-link`, install, prefix: install.slice(0, 4), label, projects: new Set(projects) });
const linked = (links: LinkedPeer[]): LinkedContext => ({ self: { id: "install-here", prefix: "here" }, all: new Set(links.flatMap(link => [...link.projects])),
  links, labels: new Map(links.map(link => [link.install, link.label])) });
const ports = (links: LinkedPeer[] = [], reachable: Record<string, boolean | null> = {}): RoutePorts => ({
  linked: () => linked(links), selfLabel: () => "Home desk", peerReachable: id => reachable[id] ?? null,
});
type Row = { id: string; text: string; reply_to?: string; quote?: string };
const input = (rows: Row[], respondTo: string, requestText: string | null = null) => ({
  respond_to: respondTo, request_text: requestText,
  conversation: rows.map(row => ({ id: row.id, text: row.text, reply_to: row.reply_to ?? null, ...(row.quote ? { quote: { text: row.quote } } : {}) })),
});

test("the reply chain outweighs history, and the trigger's own words outweigh both", () => {
  const rows: Row[] = [
    { id: "h1", text: "Beacon is quiet" }, { id: "h2", text: "Beacon again" },
    { id: "work", text: "Atlas report totals are wrong" },
    { id: "ask", text: "please pass this on", reply_to: "work" },
  ];
  const evidence = routeEvidence(input(rows, "ask"));
  expect(evidence).toEqual([
    { text: "please pass this on", weight: ROUTE_WEIGHTS.trigger },
    { text: "Atlas report totals are wrong", weight: ROUTE_WEIGHTS.chain },
    { text: "Beacon again", weight: ROUTE_WEIGHTS.history },
    { text: "Beacon is quiet", weight: ROUTE_WEIGHTS.history },
  ]);
  expect(chooseRelayRoute(evidence, directory, allowed, ports())).toMatchObject({ project: "repo-atlas", basis: "context", candidates: 2 });
  const named = routeEvidence(input([...rows, { id: "ask2", text: "send to Beacon", reply_to: "work" }], "ask2"));
  expect(chooseRelayRoute(named, directory, allowed, ports())).toMatchObject({ project: "repo-beacon", basis: "named" });
});

test("a quote on the trigger counts as context", () => {
  const evidence = routeEvidence(input([{ id: "t", text: "fix this", quote: "Beacon deploy failed" }], "t"));
  expect(evidence).toContainEqual({ text: "Beacon deploy failed", weight: ROUTE_WEIGHTS.quote });
  expect(chooseRelayRoute(evidence, directory, allowed, ports())?.project).toBe("repo-beacon");
});

test("history beyond the bound is not read", () => {
  const old = { id: "old", text: "Beacon long ago" };
  const filler = Array.from({ length: ROUTE_HISTORY_LIMIT }, (_, index) => ({ id: `f${index}`, text: "nothing here" }));
  const evidence = routeEvidence(input([old, ...filler, { id: "t", text: "fix it" }], "t"));
  expect(evidence.some(item => item.text === old.text)).toBe(false);
  expect(chooseRelayRoute(evidence, directory, allowed, ports())).toMatchObject({ project: "repo-atlas", basis: "default" });
});

test("with no evidence the choice is deterministic and independent of candidate order", () => {
  const evidence = routeEvidence(input([{ id: "t", text: "do the thing" }], "t"));
  const forward = chooseRelayRoute(evidence, directory, new Set(["repo-atlas", "repo-beacon"]), ports());
  const reverse = chooseRelayRoute(evidence, directory, new Set(["repo-beacon", "repo-atlas"]), ports());
  expect(forward).toEqual(reverse);
  expect(forward).toMatchObject({ project: "repo-atlas", label: "Atlas Compose", basis: "default" });
});

test("only eligible projects are chosen, and nothing is chosen when none is eligible", () => {
  const evidence = routeEvidence(input([{ id: "t", text: "Cobalt needs a fix" }], "t"));
  expect(chooseRelayRoute(evidence, directory, allowed, ports())?.project).not.toBe("repo-cobalt");
  expect(chooseRelayRoute(evidence, directory, new Set(), ports())).toBeNull();
});

test("linked installs that share the project are listed; unshared projects and installs are withheld", () => {
  const links = [
    peer("install-studio", "Studio box", ["repo-atlas"]),
    peer("install-lab", "Lab rack", ["repo-cobalt"]),
    peer("install-down", "Night server", ["repo-atlas"]),
    peer("install-studio", "Studio box", ["repo-atlas"], "grant"),
  ];
  const evidence = routeEvidence(input([{ id: "t", text: "Atlas on the Studio box is stuck" }], "t"));
  const route = chooseRelayRoute(evidence, directory, allowed, ports(links, { "install-studio-link": true, "install-down-link": false }));
  expect(route?.project).toBe("repo-atlas");
  // The chat named a linked install's label: it is kept as context, while this install receives the request.
  expect(route?.install).toEqual({ id: "install-here", label: "Home desk", here: true, reachable: true });
  expect(route?.mentioned).toEqual({ id: "install-studio", label: "Studio box", here: false, reachable: true });
  expect(route?.installs).toEqual([
    { id: "install-here", label: "Home desk", here: true, reachable: true },
    { id: "install-down", label: "Night server", here: false, reachable: false },
    { id: "install-studio", label: "Studio box", here: false, reachable: true },
  ]);
  expect(JSON.stringify(route)).not.toContain("Lab rack");
  const plain = chooseRelayRoute(routeEvidence(input([{ id: "t", text: "Atlas is stuck" }], "t")), directory, allowed, ports(links));
  expect(plain?.install).toMatchObject({ here: true, label: "Home desk" });
  expect(plain?.mentioned).toBeNull();
});

test("a group sees only labels its own messages already contain; a private chat sees all", () => {
  const conversation = [{ text: "the Atlas Compose report" }, { text: "hello" }];
  expect([...routeLabelsShown(false, conversation, ["Atlas Compose", "Home desk"])]).toEqual(["Atlas Compose"]);
  expect([...routeLabelsShown(true, conversation, ["Atlas Compose", "Home desk"])]).toEqual(["Atlas Compose", "Home desk"]);
});
