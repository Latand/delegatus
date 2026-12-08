import { linkedContext, type LinkedContext } from "@/lib/links/linked";
import { readSelf } from "@/lib/links/self";
import { readPeers } from "@/lib/links/state";
import type { NamedProjectDirectory } from "@/lib/projects/nameResolution";
import { labelInWords, messageWords, spokenProjectMatches } from "./spokenProjects";

/**
 * Chooses where an owner's relay request goes when nobody named a project:
 * the request's own words first, then the messages Telegram says it replies to
 * or quotes, then a bounded slice of the chat's recent history. Each project a
 * text names scores that text's weight; the highest score wins, and equal
 * scores fall back to label order, so the same request always lands in the
 * same place. Only projects the caller may already reach are candidates, so
 * context picks a destination and never widens authority.
 *
 * Linked installs contribute their shared-project rosters: a project shared
 * with a linked install lists that install too, and a chat that names the
 * install's label makes that project likelier and is kept as `mentioned`. The
 * request still goes to this installation's designated seat, which alone may
 * relay over the link, so `install` is always this installation.
 */

export const ROUTE_WEIGHTS = { trigger: 16, quote: 8, chain: 4, history: 1 } as const;
/** Messages of earlier history read for routing, newest first. */
export const ROUTE_HISTORY_LIMIT = 20;
const CHAIN_LIMIT = 12;

export type RouteEvidence = { text: string; weight: number };
export type RouteInstall = { id: string | null;
  /** The install's own name; null for this install when it has none saved. */
  label: string | null; here: boolean;
  /** False when this install's last call to that peer failed; null when the peer calls in. */
  reachable: boolean | null };
export type RelayRoute = {
  project: string;
  label: string;
  /** The installation that receives the request: always this one. */
  install: RouteInstall;
  /** A linked installation sharing the project that the chat names, as context only; it receives nothing from this route. */
  mentioned: RouteInstall | null;
  /** Every installation that shares the project with this one, this one first. */
  installs: RouteInstall[];
  /** named: the request's own words name it; context: replies, quotes or history do; default: nothing did. */
  basis: "named" | "context" | "default";
  /** Eligible candidates the choice was made among. */
  candidates: number;
};

type LooseMessage = { id?: unknown; text?: unknown; reply_to?: unknown; quote?: unknown; external_reply_context?: unknown };
const record = (value: unknown): Record<string, unknown> | null => value && typeof value === "object" ? value as Record<string, unknown> : null;
const text = (value: unknown): string | null => typeof value === "string" && value.trim() ? value : null;

/**
 * The texts that say where this request belongs, with their weights. Accepts a
 * parsed request input or the redacted raw request a run record keeps, so both
 * the live claim and a recovered owner turn read the same evidence.
 */
export function routeEvidence(input: unknown, extra: readonly (string | null | undefined)[] = []): RouteEvidence[] {
  const value = record(input);
  const rows: LooseMessage[] = Array.isArray(value?.conversation) ? (value!.conversation as unknown[]).flatMap(row => record(row) ? [row as LooseMessage] : []) : [];
  const byId = new Map(rows.flatMap(row => typeof row.id === "string" ? [[row.id, row] as const] : []));
  const evidence: RouteEvidence[] = [];
  const add = (said: unknown, weight: number) => { const found = text(said); if (found) evidence.push({ text: found, weight }); };
  const quoted = (row: LooseMessage, weight: number) => { add(record(row.quote)?.text, weight); add(row.external_reply_context, weight); };
  for (const said of extra) add(said, ROUTE_WEIGHTS.trigger);
  add(value?.request_text, ROUTE_WEIGHTS.trigger);
  const used = new Set<LooseMessage>();
  const trigger = typeof value?.respond_to === "string" ? byId.get(value.respond_to) : undefined;
  if (trigger) {
    used.add(trigger);
    add(trigger.text, ROUTE_WEIGHTS.trigger);
    quoted(trigger, ROUTE_WEIGHTS.quote);
    let current = typeof trigger.reply_to === "string" ? byId.get(trigger.reply_to) : undefined;
    for (let depth = 0; current && !used.has(current) && depth < CHAIN_LIMIT; depth++) {
      used.add(current);
      add(current.text, ROUTE_WEIGHTS.chain);
      quoted(current, ROUTE_WEIGHTS.chain);
      current = typeof current.reply_to === "string" ? byId.get(current.reply_to) : undefined;
    }
  }
  for (const row of rows.filter(row => !used.has(row)).slice(-ROUTE_HISTORY_LIMIT).reverse()) add(row.text, ROUTE_WEIGHTS.history);
  return evidence;
}

export type RoutePorts = { linked?: () => LinkedContext; selfLabel?: () => string | null; peerReachable?: (id: string) => boolean | null };

function peerReachable(id: string): boolean | null {
  const peer = readPeers().peers.find(item => item.id === id);
  return peer ? peer.state === "active" : null;
}

const byLabel = (a: string, b: string) => a.localeCompare(b, "en", { sensitivity: "base" }) || (a < b ? -1 : a > b ? 1 : 0);

/**
 * The most likely eligible destination for this evidence, or null when no
 * project is eligible. Deterministic for the same evidence and catalog.
 */
export function chooseRelayRoute(evidence: readonly RouteEvidence[], directory: Pick<NamedProjectDirectory, "names" | "labels" | "canonical">,
  allowed: ReadonlySet<string>, ports: RoutePorts = {}): RelayRoute | null {
  if (!allowed.size) return null;
  const label = (project: string) => directory.labels.get(project) ?? project;
  const scores = new Map<string, number>();
  const namedByRequest = new Set<string>();
  for (const item of evidence) {
    for (const project of spokenProjectMatches(item.text, directory, allowed)) {
      scores.set(project, (scores.get(project) ?? 0) + item.weight);
      if (item.weight >= ROUTE_WEIGHTS.trigger) namedByRequest.add(project);
    }
  }
  let linked: LinkedContext;
  try { linked = (ports.linked ?? linkedContext)(); }
  catch { linked = { self: null, all: new Set(), links: [], labels: new Map() }; }
  const reachable = ports.peerReachable ?? peerReachable;
  const words = evidence.map(item => ({ words: messageWords(item.text), weight: item.weight }));
  const installScore = (installLabel: string) => words.reduce((sum, item) => sum + (labelInWords(item.words, installLabel) ? item.weight : 0), 0);
  const installsOf = (project: string): (RouteInstall & { score: number })[] => {
    const here: RouteInstall & { score: number } = { id: linked.self?.id ?? null, label: (ports.selfLabel ?? (() => readSelf()?.label ?? null))(),
      here: true, reachable: true, score: 0 };
    const others = new Map<string, RouteInstall & { score: number }>();
    for (const link of linked.links) {
      if (!link.projects.has(project) || link.install === here.id) continue;
      const peerState = link.side === "peer" ? reachable(link.id) : null;
      const prior = others.get(link.install);
      // One install can hold a peer and a grant row; it is reachable when either path is.
      others.set(link.install, { id: link.install, label: prior?.label ?? link.label, here: false,
        reachable: prior?.reachable === true || peerState === true ? true : prior?.reachable === false || peerState === false ? false : null,
        score: prior?.score ?? installScore(link.label) });
    }
    return [here, ...[...others.values()].sort((a, b) => byLabel(a.label ?? "", b.label ?? ""))];
  };
  const ranked = [...allowed].map(project => {
    const installs = installsOf(project);
    return { project, score: scores.get(project) ?? 0, installHint: Math.max(0, ...installs.map(install => install.score)), installs };
  }).sort((a, b) => b.score - a.score || b.installHint - a.installHint || byLabel(label(a.project), label(b.project)));
  const best = ranked[0]!;
  const mentioned = best.installs.slice(1).reduce<(RouteInstall & { score: number }) | null>((top, candidate) =>
    candidate.score > (top?.score ?? 0) ? candidate : top, null);
  const strip = (row: RouteInstall & { score: number }): RouteInstall => ({ id: row.id, label: row.label, here: row.here, reachable: row.reachable });
  return {
    project: best.project, label: label(best.project), install: strip(best.installs[0]!), mentioned: mentioned ? strip(mentioned) : null,
    installs: best.installs.map(strip),
    basis: namedByRequest.has(best.project) ? "named" : best.score > 0 ? "context" : "default",
    candidates: ranked.length,
  };
}

/** Labels a chat may show: all of them in the owner's private chat, else only a
 * label whose whole name the chat's own messages already contain. */
export function routeLabelsShown(privateChat: boolean, conversation: readonly { text?: unknown }[], labels: readonly string[]): Set<string> {
  if (privateChat) return new Set(labels);
  const words = messageWords(conversation.map(row => typeof row.text === "string" ? row.text : "").join("\n"));
  return new Set(labels.filter(item => labelInWords(words, item)));
}
