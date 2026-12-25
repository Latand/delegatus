import { controllerCommitIdentityEnv } from "./controllerCommitIdentity";
import { agentHistoryGuardEnv, type AgentEnvironment } from "./agentHistoryGuard";
import { agentForgeWriteEnv } from "./agentForgeCredentials";
import { agentLessonPublicationEnv } from "@/lib/memory/roleStore";
import { DELEGATUS_COAUTHOR, GIT_CONFIG_IDENTITY, REPOSITORY_IDENTITY, validRepositoryAuthorName, type RepositoryCommitIdentity } from "./repositoryCommitIdentity";
import { COMMIT_ACCOUNT_REFUSAL, isOwnerNoreplyAddress } from "./forgeCommitAccount";
import { COMMIT_EMAIL_SETTING_REFUSAL } from "@/lib/operator/settings";
import { GATE_CHECK_LAUNCH_ROOT_ENV, GATE_CHECK_ROOT_ENV, GATE_CHECK_ROOT_IDENTITY_ENV } from "../runtime/gateCheckRecord";
import type { GateCheckRoot } from "../runtime/gateCheckTool";
import { installedGateAdmissionEnv } from "../runtime/agentSignalSandbox";
import path from "node:path";
import { appDirIn } from "../../../bin/appDir.mjs";
import { PACKAGE_CACHE_KEYS } from "@/lib/packageCacheEnv";

/** Publication settings belong to the launching process, before child-env
    filtering. Git identity variables from that process never choose an agent's
    identity. Invalid settings refuse the launch without logging their values. */
export function agentPublicationIdentityEnv(source: AgentEnvironment): Record<string, string | undefined> {
  const binding = source[REPOSITORY_IDENTITY];
  if (binding !== undefined) {
    let identity: { name: string; email: string } | null = null;
    let refusal: string | undefined;
    if (binding !== GIT_CONFIG_IDENTITY) {
      let repository: RepositoryCommitIdentity | undefined;
      try { repository = JSON.parse(binding); }
      catch { throw new Error("Invalid repository Git identity (values withheld)"); }
      const name = repository?.env?.GIT_AUTHOR_NAME, email = repository?.env?.GIT_AUTHOR_EMAIL;
      const defaults = controllerCommitIdentityEnv();
      const refused = repository?.refusal === COMMIT_ACCOUNT_REFUSAL || repository?.refusal === COMMIT_EMAIL_SETTING_REFUSAL;
      if (repository?.policy !== "repository"
        || (repository.coauthor !== undefined && repository.coauthor !== DELEGATUS_COAUTHOR)
        || (repository.refusal !== undefined && !refused)
        || typeof name !== "string" || typeof email !== "string"
        || (refused ? name !== defaults.GIT_AUTHOR_NAME || email !== defaults.GIT_AUTHOR_EMAIL || repository.coauthor !== undefined
          : !validRepositoryAuthorName(name) || !isOwnerNoreplyAddress(email))
        || repository.env.GIT_COMMITTER_NAME !== name || repository.env.GIT_COMMITTER_EMAIL !== email) {
        throw new Error("Invalid repository Git identity (values withheld)");
      }
      identity = { name, email };
      refusal = repository.refusal;
    }
    const forge = agentForgeWriteEnv(source);
    const configRoot = source.XDG_CONFIG_HOME || (source.HOME ? path.join(source.HOME, ".config") : null);
    const settingsState = source.LLV_STATE_DIR || process.env.LLV_STATE_DIR || (configRoot ? path.join(appDirIn(configRoot), "state") : undefined);
    const guard = agentHistoryGuardEnv({ ...source, ...forge }, identity, {
      refusal,
      coauthor: DELEGATUS_COAUTHOR,
      verifyCommitter: identity !== null,
      settingFile: settingsState ? path.join(settingsState, "operator-settings.json") : undefined,
    });
    return { GIT_AUTHOR_NAME: identity?.name, GIT_AUTHOR_EMAIL: identity?.email,
      GIT_COMMITTER_NAME: identity?.name, GIT_COMMITTER_EMAIL: identity?.email, [REPOSITORY_IDENTITY]: binding,
      ...agentLessonPublicationEnv(), ...forge, ...guard, ...installedGateAdmissionEnv({ ...source, ...forge, ...guard }) };
  }
  const defaults = controllerCommitIdentityEnv();
  const configuredName = source.DELEGATUS_PUBLICATION_NAME ?? source.LLV_PUBLICATION_NAME ?? defaults.GIT_AUTHOR_NAME!;
  const name = configuredName.trim();
  const email = source.DELEGATUS_PUBLICATION_EMAIL ?? source.LLV_PUBLICATION_EMAIL ?? defaults.GIT_AUTHOR_EMAIL!;
  if (!name || configuredName.length > 80 || /[\x00-\x1f\x7f<>@/\\]/.test(configuredName)
    || !/^(?:noreply|no-reply)@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/i.test(email)
    // The publication gate requires graph proof for the forge merge composer.
    || email.toLowerCase() === ["noreply", "github.com"].join("@")) {
    throw new Error("Invalid agent publication identity: use a machine name and a no-reply role mailbox");
  }
  /* Writes to a declared App repository go out as the App. Its Git entries
     come first: the history guard appends its own after them and has to stay
     the last one. */
  const forge = agentForgeWriteEnv(source);
  const guard = agentHistoryGuardEnv({ ...source, ...forge }, { name, email });
  return {
    GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email,
    /* The pre-push privacy gate refuses a push that carries a stored
       role-memory lesson (src/lib/memory/roleStore.ts). */
    ...agentLessonPublicationEnv(),
    ...forge,
    ...guard,
    ...installedGateAdmissionEnv({ ...source, ...forge, ...guard }),
  };
}

export function agentCodexPublicationPolicy(policy: unknown, source: AgentEnvironment, gateRoot?: GateCheckRoot | null,
  cacheEnvironment: AgentEnvironment = source): Record<string, unknown> {
  const identity = agentPublicationIdentityEnv(source);
  const packageCaches = Object.fromEntries(PACKAGE_CACHE_KEYS
    .flatMap(key => cacheEnvironment[key] === undefined ? [] : [[key, cacheEnvironment[key]]]));
  const shellBindings = source.LLV_GATE_CPU_PRIORITY_SOURCE === undefined
    ? {} : { LLV_GATE_CPU_PRIORITY_SOURCE: source.LLV_GATE_CPU_PRIORITY_SOURCE };
  const storage = Object.fromEntries(["TMPDIR", "LLV_EVIDENCE_DIR"].flatMap(key => source[key] === undefined ? [] : [[key, source[key]]]));
  const gateBindings = gateRoot ? {
    [GATE_CHECK_LAUNCH_ROOT_ENV]: gateRoot.root,
    [GATE_CHECK_ROOT_ENV]: gateRoot.physicalRoot,
    [GATE_CHECK_ROOT_IDENTITY_ENV]: gateRoot.rootDirectoryIdentity,
  } : {};
  const set = { ...Object.fromEntries(Object.entries(identity).filter(([, value]) => value !== undefined)),
    ...packageCaches, ...shellBindings, ...storage, ...gateBindings };
  const configured = policy && typeof policy === "object" && !Array.isArray(policy)
    ? policy as Record<string, unknown> : {};
  const override: Record<string, unknown> = { set };
  const included = configured.include_only;
  const filters = configured.filters;
  if (included != null && (!Array.isArray(included) || included.some((name) => typeof name !== "string"))) {
    throw new Error("Codex shell policy could not be read safely");
  }
  if (filters != null) {
    if (typeof filters !== "object" || Array.isArray(filters)
      || Object.values(filters).some((value) => value !== "include" && value !== "exclude")
      || included != null || configured.exclude != null) throw new Error("Codex shell policy could not be read safely");
    // Includes filter after `set`; add the protected fields to an existing
    // inclusion bound. Exclusions run before `set` and remain untouched.
    if (Object.values(filters).includes("include")) {
      override.filters = Object.fromEntries(Object.keys(set).map((key) => [key, "include"]));
    }
  } else if (Array.isArray(included) && included.length) {
    override.include_only = [...new Set([...included, ...Object.keys(set)])];
  }
  return override;
}

export function agentCodexPublicationArgs(policy: unknown, source: AgentEnvironment): string[] {
  return Object.entries(agentCodexPublicationPolicy(policy, source)).flatMap(([field, value]) =>
    Array.isArray(value) ? ["-c", `shell_environment_policy.${field}=${JSON.stringify(value)}`]
      : Object.entries(value as Record<string, unknown>).flatMap(([key, item]) =>
        ["-c", `shell_environment_policy.${field}.${key}=${JSON.stringify(item)}`]));
}
