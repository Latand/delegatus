import type { NextRequest } from "next/server";
import { hasOperatorToken } from "@/lib/agent/operatorAuthority";
import { knownRelay } from "@/lib/externalRelay/knownRelays";
import { readRelayStore } from "@/lib/externalRelay/store";
import { machineTelegramOwner } from "@/lib/externalRelay/trustedRequesters";
import { authenticatedOwner } from "@/lib/team";
import { MEMBER_COOKIE } from "@/lib/team/sessions";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import manifest from "../../../package.json";
import { statePath } from "@/lib/configDir";
import { githubRepositoryOfRemote } from "@/lib/forge/workLinks";
import { legatusDecisionsEnabled, type LegatusSetting } from "@/lib/operator/settings";
import { writeJsonDurably } from "@/lib/state/durableJson";
import type { PrototypeReviewRound } from "@/lib/prototypeReview/types";
import { issueReportFormLanguage, issueReportOptionDigest } from "./approvalForm";
import { delegatusIssueRepository } from "./publish";
import { readIssueReportText } from "./store";

const policyFile = () => statePath("legatus-issue-report-policy.json");
export const delegatedIssueRepository = githubRepositoryOfRemote(manifest.repository.url);

interface IssueReportPolicy extends LegatusSetting {
  operatorProof: true;
  revision: string;
}

export interface LegatusReportApproval {
  digest: string;
  repository: string;
  policyRevision: string;
  /** The active designation and form receipt that authorized this decision. */
  formReadScope?: string;
}

export function issueReportPairedOwner(): string | undefined {
  try {
    const { relays } = readRelayStore();
    const owner = machineTelegramOwner(relays);
    const origin = knownRelay("celestia")!.origin;
    if (owner && /^[1-9]\d*$/.test(owner) && Number.isSafeInteger(Number(owner))
      && relays.some(relay => relay.origin === origin && relay.paused === false
        && relay.owner.namespace === "telegram" && relay.owner.id === owner)) return owner;
    return undefined;
  } catch { return undefined; }
}

/** Called after the route authorizes the browser actor. A bootstrap owner
 * session alone has no proof independent of the local installation claim. */
export function issueReportOperatorProof(request: NextRequest): boolean {
  if (hasOperatorToken(request)) return true;
  if (!request.cookies.has(MEMBER_COOKIE)) return false;
  return authenticatedOwner(request, issueReportPairedOwner());
}

export function readIssueReportPolicy(): IssueReportPolicy | null {
  try {
    const policy = JSON.parse(readFileSync(policyFile(), "utf8")) as IssueReportPolicy;
    if (policy.operatorProof !== true || typeof policy.enabled !== "boolean" || typeof policy.revision !== "string" || !policy.revision
      || !Number.isFinite(Date.parse(policy.changedAt))) return null;
    const actor = policy.changedBy;
    if (actor?.kind !== "operator" && !(actor?.kind === "member" && typeof actor.memberId === "string" && actor.memberId)) return null;
    return policy;
  } catch { return null; }
}

/** The owner route holds the installation decision-setting lock for this write. */
export function setIssueReportPolicy(enabled: boolean, changedBy: LegatusSetting["changedBy"]): IssueReportPolicy {
  const prior = readIssueReportPolicy();
  if (prior?.enabled === enabled) return prior;
  const policy: IssueReportPolicy = { operatorProof: true, enabled, changedBy, changedAt: new Date().toISOString(), revision: randomUUID() };
  writeJsonDurably(policyFile(), policy);
  return policy;
}

/** Recover the full digest from the option, then check the entire server-built
 * form against the immutable preview. Legacy previews need human approval. */
export function legatusReportApproval(round: PrototypeReviewRound, target = delegatusIssueRepository(manifest.repository.url), directory?: string): LegatusReportApproval | null {
  if (!delegatedIssueRepository || target?.toLowerCase() !== delegatedIssueRepository || round.taskId !== null || round.nativeAssociation
    || !legatusDecisionsEnabled()) return null;
  const policy = readIssueReportPolicy();
  if (!policy?.enabled) return null;
  const digest = issueReportOptionDigest(round.questions?.[0]?.options[0]?.label);
  const preview = digest && readIssueReportText(digest, directory);
  if (!preview || preview.privacyJudgment?.disposition !== "clear" || preview.hints?.length !== 0 || preview.hintWarnings?.length !== 0
    || !issueReportFormLanguage(round, preview)) return null;
  return { digest: preview.digest, repository: delegatedIssueRepository, policyRevision: policy.revision };
}

export function sameReportApproval(left: LegatusReportApproval | null | undefined, right: LegatusReportApproval | null | undefined): boolean {
  return !!left && !!right && left.digest === right.digest && left.repository === right.repository && left.policyRevision === right.policyRevision
    && left.formReadScope === right.formReadScope;
}
