import { namedProjectDirectory, ProjectNameRefusal, resolveNamedProject } from "@/lib/projects/nameResolution";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import type { OwnerInstruction } from "./profile";
import { ownerRequesterTrigger, type ExternalRelayRequest } from "./protocol";
import { nameWords, wordsNameSpelling } from "./spokenProjects";

export type OwnerForward = { project: string; messages: string[] };

function forwardDestination(text: string): string | undefined {
  const command = text.trim().replace(/^(?:@[\w]+\s+)+/u, "");
  const english = /^(?:please\s+)?(?:forward|send|pass)(?:\s+(?:this|it|the request))?\s+to\s+([^:\r\n?!]+?)[.!]?$/iu;
  const slavic = /^(?:будь ласка[\s,]+)?(?:передай|перешли|надішли|закинь)(?:\s+(?:це|это|запит))?(?:\s+(?:у|в|до))?\s+([^:\r\n?!]+?)[.!]?$/iu;
  return (english.exec(command)?.[1] ?? slavic.exec(command)?.[1])?.trim();
}

function spokenForwardProject(named: string, directory: ReturnType<typeof namedProjectDirectory>): string | undefined {
  if (!/^[\p{L}\p{M}\p{N}\s._-]+$/u.test(named)) return;
  const words = nameWords(named);
  const projects = new Set<string>();
  for (const [spelling, candidates] of directory.names) {
    const fit = wordsNameSpelling(words, spelling);
    if (!fit || (fit === "full" ? words.length !== nameWords(spelling).length : words.length !== 1)) continue;
    for (const project of candidates) if (directory.active.has(project) && !isLegatusProject(project)) projects.add(project);
  }
  if (projects.size === 1) return projects.values().next().value;
}

/** Match the entire destination against the project directory so an explicit
 * body, a question or a bare approval stays on the ordinary owner path. */
export function ownerForwardContext(request: ExternalRelayRequest, owner: OwnerInstruction, pairedProject: string | null): OwnerForward | undefined {
  if (owner.entry?.tier !== "owner" || owner.bridgeReport) return;
  const trigger = ownerRequesterTrigger(request.input);
  if (!trigger || trigger.id !== owner.messageId) return;
  const named = forwardDestination(owner.text);
  if (!named) return;
  const instruction = owner.requestText?.trim();
  if (instruction && (forwardDestination(instruction) ?? instruction).toLowerCase() !== named.toLowerCase()) return;
  const directory = namedProjectDirectory({}, pairedProject ? [pairedProject] : []);
  let project: string | undefined;
  try {
    project = resolveNamedProject(/^(?:delegatus|делегатус[уа]?)$/iu.test(named) && pairedProject ? pairedProject : named, directory, true);
  } catch (error) {
    if (!(error instanceof ProjectNameRefusal)) throw error;
    if (error.details.code === "unknown_project") project = spokenForwardProject(named, directory);
  }
  if (!project || isLegatusProject(project)) return;
  return { project, messages: forwardedChatMessages(request, trigger) };
}

export function forwardedChatMessages(request: ExternalRelayRequest, trigger: NonNullable<ReturnType<typeof ownerRequesterTrigger>>): string[] {
  // The service supplies this one permitted window oldest first. Quote and
  // external reply metadata never contribute message text or sender identity.
  const prior = request.input.conversation.slice(0, request.input.conversation.indexOf(trigger));
  const boundary = prior.findLastIndex(row => !row.author.self && row.author.key === trigger.author.key);
  if (boundary < 0) return [];
  const rows = prior.slice(boundary + 1);
  const speaker = (row: typeof trigger) => row.author.self ? null : row.author.key;
  const parent = rows.find(row => row.id === trigger.reply_to);
  const speakers = new Set(rows.map(speaker));
  const other = parent ? speaker(parent) : speakers.size === 1 ? speakers.values().next().value : undefined;
  return rows.filter(row => speaker(row) === other && row.text.trim()).map(row => row.text);
}
