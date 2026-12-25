import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { explicitLaunchProfileSandbox, launchProfileCodexSandbox, type LaunchProfile } from "@/lib/accounts/migration/contracts";
import { guardedDiskCleanerProfile } from "@/lib/agent/cleanerLaunchPolicy";
import type { AgentRegistry, AgentRegistryEntry } from "@/lib/agent/registry";

export type CodexReconnectAccess = {
  cwd: string;
  approvalPolicy: string;
  approvalsReviewer?: "user" | "auto_review" | "sessionFlags";
} & (
  | { sandbox: "danger-full-access" | "workspace-write" | "read-only"; cleaner?: true }
  | { permissionProfile: string; parent: ":workspace" | ":read-only"; cleaner?: true }
);

const missingPolicy = "Cannot resume Codex because the original access settings are missing or invalid.";

export function assertCodexLaunchProfile(profile: LaunchProfile | undefined, cwd = profile?.cwd): asserts profile is LaunchProfile {
  if (!profile || typeof profile.cwd !== "string" || !path.isAbsolute(profile.cwd) || profile.cwd !== cwd
    || (profile.sandbox == null && profile.readOnly == null)
    || (profile.codexApprovalsReviewer !== undefined && profile.codexApprovalsReviewer !== "user"
      && (profile.codexApprovalsReviewer !== "auto_review" || !profile.allowSubagents))
    || (profile.sandbox != null && explicitLaunchProfileSandbox(profile) === null)
    || (profile.readOnly != null && typeof profile.readOnly !== "boolean")
    || (profile.ownerRelayHandoffOnly != null && typeof profile.ownerRelayHandoffOnly !== "boolean")
    || (profile.allowSubagents != null && typeof profile.allowSubagents !== "boolean")
    || (profile.permissionMode != null && !["never", "on-request", "untrusted"].includes(profile.permissionMode))) {
    throw new CodexReconnectPolicyError(missingPolicy);
  }
}

export function codexResumeReviewer(profile: LaunchProfile): LaunchProfile["codexApprovalsReviewer"] {
  if (!profile.allowSubagents) return "user";
  if (!profile.permissionMode || profile.permissionMode === "never") return undefined;
  if (!profile.codexApprovalsReviewer) {
    throw new CodexReconnectPolicyError("Cannot resume Codex because the original approval reviewer is missing.");
  }
  return profile.codexApprovalsReviewer;
}

export function assertSameCodexAccess(original: LaunchProfile, candidate: LaunchProfile): void {
  assertCodexLaunchProfile(original);
  assertCodexLaunchProfile(candidate, original.cwd);
  if (launchProfileCodexSandbox(original) !== launchProfileCodexSandbox(candidate)
    || (original.permissionMode ?? "never") !== (candidate.permissionMode ?? "never")
    || original.allowSubagents !== candidate.allowSubagents
    || original.codexApprovalsReviewer !== candidate.codexApprovalsReviewer
    || !!original.ownerRelayHandoffOnly !== !!candidate.ownerRelayHandoffOnly
    || (original.agentMemoryRoleParams?.mode === "disk") !== (candidate.agentMemoryRoleParams?.mode === "disk")) {
    throw new CodexReconnectPolicyError("Cannot resume Codex because the saved access settings disagree.");
  }
}

/** Migration writes the successor profile directly on the host entry. A
 * transcript scan can supply a cwd on the generation without any launch. */
export function codexHostLaunchProfile(registry: AgentRegistry, entry: AgentRegistryEntry, current = entry.launchProfile): LaunchProfile {
  const receipt = registry.spawnReceiptForHost(entry.key);
  if (receipt && (receipt.engine !== "codex" || (receipt.key && receipt.key.sessionId !== entry.key.sessionId)
    || (receipt.artifactPath && receipt.artifactPath !== entry.artifactPath))) throw new CodexReconnectPolicyError(missingPolicy);
  // Normalization supplies a cwd even when a legacy receipt had no profile.
  // Only an explicit sandbox or a recorded legacy readOnly bit proves access.
  const recorded = receipt?.launchProfile;
  const profile = recorded?.sandbox != null || recorded?.readOnly != null ? recorded : entry.launchProfile;
  if (profile && entry.launchProfile && profile !== entry.launchProfile) assertSameCodexAccess(profile, entry.launchProfile);
  assertCodexLaunchProfile(profile, entry.cwd);
  // Model, tier and connector grants on the current host can have changed.
  return {
    ...(current ?? profile),
    cwd: profile.cwd, sandbox: profile.sandbox, readOnly: profile.readOnly,
    codexApprovalsReviewer: profile.codexApprovalsReviewer,
    permissionMode: profile.permissionMode, allowSubagents: profile.allowSubagents,
    ownerRelayHandoffOnly: profile.ownerRelayHandoffOnly, agentMemoryRoleParams: profile.agentMemoryRoleParams,
  };
}

export function codexReconnectAccess(registry: AgentRegistry, entry: AgentRegistryEntry): CodexReconnectAccess {
  const profile = codexHostLaunchProfile(registry, entry);
  const approvalPolicy = profile.permissionMode ?? "never";
  const access = {
    cwd: profile.cwd,
    approvalPolicy,
    approvalsReviewer: !profile.allowSubagents ? "user" as const : approvalPolicy === "never" ? undefined : profile.codexApprovalsReviewer ?? "sessionFlags" as const,
  };
  if (profile.agentMemoryRoleParams?.mode === "disk") {
    const conversation = registry.conversationForPath(entry.artifactPath);
    const receipt = (conversation && registry.diskCleanerReceiptForConversation(conversation.id))
      ?? registry.spawnReceiptForHost(entry.key);
    if (!guardedDiskCleanerProfile(profile) || receipt?.agentRole !== "cleaner" || !receipt.cleanerSandbox) {
      throw new CodexReconnectPolicyError("Codex reconnect cleaner launch access authorization is unavailable");
    }
    return receipt.cleanerSandbox.mode === "unsandboxed"
      ? { ...access, sandbox: "danger-full-access", cleaner: true }
      : { ...access, permissionProfile: "llv-cleaner-", parent: ":read-only", cleaner: true };
  }
  switch (launchProfileCodexSandbox(profile)) {
    case "read-only": return { ...access, permissionProfile: "llv-read-only-stage", parent: ":read-only" };
    case "workspace-write": return { ...access, permissionProfile: "llv-stage", parent: ":workspace" };
    default: return { ...access, sandbox: "danger-full-access" };
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export class CodexReconnectPolicyError extends Error {
  constructor(message = "Cannot resume Codex because its access settings could not be verified.") {
    super(message);
    this.name = "CodexReconnectPolicyError";
  }
}

/** The surviving app-server still holds the CLI flags produced by launch
    materialization, including the original scratch and evidence paths.
    A verified flags layer without a named profile preserves legacy sandboxes. */
export function retainedCodexLaunchAccess(access: CodexReconnectAccess, configRead: unknown, launchTempRoot?: string) {
  if (access.cleaner && !launchTempRoot) throw new CodexReconnectPolicyError();
  const cwd = access.cleaner ? path.join(path.dirname(launchTempRoot!), "cwd") : path.resolve(access.cwd);
  const reply = object(configRead);
  const layers = reply?.layers;
  const flags = Array.isArray(layers) ? layers.filter(layer => object(object(layer)?.name)?.type === "sessionFlags") : [];
  const cli = flags.length === 1 ? object(object(flags[0])?.config) : undefined;
  // The account configuration can change while the native listener survives.
  // Read the value pinned by the original process, including its human fallback.
  if (access.approvalsReviewer && access.approvalsReviewer !== "sessionFlags" && cli?.approvals_reviewer != null
    && (cli.approvals_reviewer === "guardian_subagent" ? "auto_review" : cli.approvals_reviewer) !== access.approvalsReviewer) {
    throw new CodexReconnectPolicyError();
  }
  const pinned = access.approvalsReviewer === "sessionFlags" ? cli?.approvals_reviewer : access.approvalsReviewer;
  const reviewer = pinned === "guardian_subagent" ? "auto_review" : pinned;
  if (access.approvalsReviewer && reviewer !== "user" && reviewer !== "auto_review") throw new CodexReconnectPolicyError();
  const base = { cwd, approvalPolicy: access.approvalPolicy, approvalsReviewer: reviewer, cleaner: access.cleaner };
  if ("sandbox" in access) return { ...base, sandbox: access.sandbox };
  if (!reply || !cli) throw new CodexReconnectPolicyError();
  const id = cli.default_permissions;
  if (id === undefined && cli.permissions === undefined && !access.cleaner) {
    const config = object(reply.config);
    const workspace = object(config?.sandbox_workspace_write);
    if (!config || (access.parent === ":workspace" && workspace && (workspace.network_access === true
      || (Array.isArray(workspace.writable_roots) && workspace.writable_roots.length > 0)))) {
      throw new CodexReconnectPolicyError();
    }
    return { ...base, sandbox: access.parent === ":workspace" ? "workspace-write" as const : "read-only" as const };
  }
  if (typeof id !== "string" || (access.cleaner
    ? !/^llv-cleaner-[0-9a-f-]{36}$/.test(id)
    : id !== access.permissionProfile)) throw new CodexReconnectPolicyError();

  return { ...base, ...verifiedNamedProfile(id, access.parent, cli, reply) };
}

function verifiedNamedProfile(id: string, parent: ":workspace" | ":read-only", cli: Record<string, unknown>, reply: Record<string, unknown>) {
  // Codex fills absent profile and filesystem fields with null. Compare
  // every concrete field so a recursive config merge cannot grant extra access.
  const concrete = (value: unknown) => Object.fromEntries(
    Object.entries(object(value) ?? {}).filter(([, item]) => item !== null),
  );
  const normalize = (value: unknown) => ({
    ...concrete(value), filesystem: concrete(object(value)?.filesystem),
  });
  const launch = normalize(object(cli.permissions)?.[id]);
  const effective = normalize(object(object(reply.config)?.permissions)?.[id]);
  const roots = Object.keys(launch.filesystem).sort();
  if (!roots.length || roots.length > 2
    || roots.some(root => !path.isAbsolute(root) || launch.filesystem[root] !== "write")
    || !isDeepStrictEqual(launch, { extends: parent, filesystem: launch.filesystem })
    || !isDeepStrictEqual(effective, launch)) throw new CodexReconnectPolicyError();
  return { permissions: id, parent, roots };
}

/** Compare the effective configuration with the exact CLI grant we generated.
 * A target account may have merged additional roots into the same profile. */
export function newProcessCodexAccess(options: {
  cwd: string; permissionProfile?: string; permissionProfileConfig?: string; sandbox?: string; cleanerDiskWorkspace?: boolean;
}, configRead: unknown, approvalPolicy: string, approvalsReviewer: string | null) {
  const base = { cwd: options.cwd, approvalPolicy, approvalsReviewer, cleaner: options.cleanerDiskWorkspace };
  const id = options.permissionProfile;
  if (!id) {
    const sandbox = options.sandbox ?? "read-only";
    if (!["danger-full-access", "workspace-write", "read-only"].includes(sandbox)) throw new CodexReconnectPolicyError();
    return { ...base, sandbox };
  }
  const reply = object(configRead);
  if (!reply || !options.permissionProfileConfig) throw new CodexReconnectPolicyError();
  let cli: Record<string, unknown>;
  try { cli = Bun.TOML.parse(options.permissionProfileConfig) as Record<string, unknown>; }
  catch { throw new CodexReconnectPolicyError(); }
  return { ...base, ...verifiedNamedProfile(id, id === "llv-stage" ? ":workspace" : ":read-only", cli, reply) };
}

type RetainedAccess = ReturnType<typeof retainedCodexLaunchAccess | typeof newProcessCodexAccess>;

export function assertResumedCodexAccess(access: RetainedAccess, result: unknown): void {
  const response = object(result);
  const sandbox = object(response?.sandbox);
  const profile = object(response?.activePermissionProfile);
  const named = "permissions" in access;
  const workspace = named || access.sandbox === "workspace-write";
  const unrestricted = !named && access.sandbox === "danger-full-access";
  // For :read-only Codex projects TMPDIR as writable only when it
  // already falls inside a granted root. Both layouts keep /tmp excluded.
  const readOnlyParent = named && access.parent === ":read-only";
  if (!response || !sandbox || response.approvalPolicy !== access.approvalPolicy
    || (access.approvalsReviewer && response.approvalsReviewer !== access.approvalsReviewer)
    || (named ? !profile || profile.id !== access.permissions || profile.extends !== access.parent : response.activePermissionProfile != null)
    || sandbox.type !== (unrestricted ? "dangerFullAccess" : workspace ? "workspaceWrite" : "readOnly")
    || (!unrestricted && sandbox.networkAccess !== false)
    || (workspace && (typeof sandbox.excludeTmpdirEnvVar !== "boolean"
      || (!readOnlyParent && sandbox.excludeTmpdirEnvVar) || sandbox.excludeSlashTmp !== readOnlyParent
      || !Array.isArray(sandbox.writableRoots) || sandbox.writableRoots.some(root => typeof root !== "string")
      || !isDeepStrictEqual([...sandbox.writableRoots].sort(), named ? access.roots : [])))
    || ((!unrestricted || access.cleaner) && (response.cwd !== access.cwd || !isDeepStrictEqual(response.runtimeWorkspaceRoots, [access.cwd])))) {
    throw new CodexReconnectPolicyError();
  }
}
