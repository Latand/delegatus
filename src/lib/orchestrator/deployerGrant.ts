import viewerPackageManifest from "../../../package.json";
import { validExplicitProject, type ViewerConversationId } from "@/lib/accounts/migration/contracts";
import { spawnCapabilityDigest } from "@/lib/agent/callerClaims";
import type { AgentRegistry } from "@/lib/agent/registry";
import { storedOperatorRoot } from "@/lib/memory/operatorMemory";
import { viewerRepositoryProjects } from "@/lib/projects/viewerRepository";
import { projectForCwd } from "@/lib/scanner/describe";
import { authorizedManagerSeats } from "./authority";
import { productionManagerAuthoritySources } from "./managerAuthoritySources";
import { canonicalOrchestratorProject } from "./seats";

export const DEPLOYER_GRANT_TTL_MS = 6 * 60 * 60 * 1_000;

interface ConversationDeployerLauncher {
  kind: "seat" | "operator-session";
  conversationId: ViewerConversationId;
}

export type DeployerLauncher = ConversationDeployerLauncher | { kind: "update-panel"; updateId: string };

export function validUpdateId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,96}$/.test(value);
}

export interface DeployerGrant {
  project: string;
  revision: string;
  grantedBy: DeployerLauncher;
  issuedAt: string;
  expiresAt: string;
}

export type DeployerGrantApproval = Pick<DeployerGrant, "project" | "revision" | "grantedBy">;

/** The release's repository identity comes from its configured or bundled
    remote. Resolve project aliases and recognize both names of a renamed
    repository before a clone records its alias. */
export function viewerOwnProjects(): string[] {
  const configured = process.env.LLV_VIEWER_CANONICAL_REMOTE?.trim();
  const remote = configured || viewerPackageManifest.repository.url.trim();
  return [...new Set(viewerRepositoryProjects(remote, process.cwd()).map(canonicalOrchestratorProject))];
}

export function deployerLauncherFrom(value: unknown): DeployerLauncher | null {
  if (!value || typeof value !== "object") return null;
  const launcher = value as Partial<ConversationDeployerLauncher> & { updateId?: unknown };
  if ((value as { kind?: unknown }).kind === "update-panel") {
    return validUpdateId(launcher.updateId) ? { kind: "update-panel", updateId: launcher.updateId } : null;
  }
  if ((launcher.kind !== "seat" && launcher.kind !== "operator-session")
    || typeof launcher.conversationId !== "string"
    || !/^conversation_[A-Za-z0-9_-]{1,128}$/.test(launcher.conversationId)) return null;
  return { kind: launcher.kind, conversationId: launcher.conversationId };
}

export function normalizeDeployerGrant(value: unknown): DeployerGrant | null {
  if (!value || typeof value !== "object") return null;
  const { project, revision, grantedBy, issuedAt, expiresAt } = value as Partial<DeployerGrant>;
  const launcher = deployerLauncherFrom(grantedBy);
  if (typeof project !== "string" || validExplicitProject(project) !== project || !launcher
    || typeof revision !== "string" || !/^[0-9a-f]{40}$/.test(revision)
    || typeof issuedAt !== "string" || typeof expiresAt !== "string"
    || Date.parse(expiresAt) - Date.parse(issuedAt) !== DEPLOYER_GRANT_TTL_MS) return null;
  return { project, revision, grantedBy: launcher, issuedAt, expiresAt };
}

/** The spawn route calls this only for a fresh, MCP-tagged request. */
export function attestDeployerGrant(
  registry: AgentRegistry,
  launcherClaim: unknown,
  role: string | undefined,
  params: Readonly<Record<string, unknown>> | undefined,
  cwd: string,
  explicitProject: string | null,
): DeployerGrantApproval | null {
  const grantedBy = deployerLauncherFrom(launcherClaim);
  if (!grantedBy || grantedBy.kind === "update-panel") return null;
  const target = deployerTarget(role, params, cwd, explicitProject);
  if (!target) return null;
  const { project } = target;
  try {
    const conversationId = registry.canonicalConversationId(grantedBy.conversationId);
    const authorized = grantedBy.kind === "seat"
      ? authorizedManagerSeats(productionManagerAuthoritySources(registry), conversationId)
        .some(seat => seat.project === project)
      : storedOperatorRoot(registry.conversation(conversationId), registry.conversationMemberships(conversationId));
    return authorized ? { ...target, grantedBy: { kind: grantedBy.kind, conversationId } } : null;
  } catch {
    // Unavailable project or launcher evidence leaves the launch ungranted.
    return null;
  }
}

function deployerTarget(role: string | undefined, params: Readonly<Record<string, unknown>> | undefined,
  cwd: string, explicitProject: string | null): Pick<DeployerGrantApproval, "project" | "revision"> | null {
  const sha = params?.sha;
  if (role !== "deployer" || params?.mode !== "deploy" || typeof sha !== "string" || !/^[0-9a-f]{40}$/i.test(sha)) return null;
  try {
    const cwdProject = projectForCwd(cwd);
    if (!cwdProject) return null;
    const project = canonicalOrchestratorProject(cwdProject);
    if ((explicitProject && canonicalOrchestratorProject(explicitProject) !== project) || !viewerOwnProjects().includes(project)) return null;
    return { project, revision: sha.toLowerCase() };
  } catch {
    return null;
  }
}

export function attestUpdatePanelGrant(approval: DeployerGrantApproval | null, ...args: Parameters<typeof deployerTarget>): DeployerGrantApproval | null {
  if (!approval || approval.grantedBy.kind !== "update-panel" || !validUpdateId(approval.grantedBy.updateId)) return null;
  const target = deployerTarget(...args);
  if (!target || target.revision !== approval.revision || target.project !== approval.project) return null;
  return { ...target, grantedBy: approval.grantedBy };
}

export function deployerGrantForCapability(registry: AgentRegistry, capability: string | undefined, conversationId: string) {
  if (!capability || !/^[A-Za-z0-9_-]{43}$/.test(capability) || !conversationId.startsWith("conversation_")) return null;
  const launch = registry.deployerLaunchForDigest(spawnCapabilityDigest(capability), conversationId as ViewerConversationId);
  return launch ? { ...launch, grant: normalizeDeployerGrant(launch.grant) } : null;
}
