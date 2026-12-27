/** A memory reader never acquires the named role's tools, identity or prompt. */
export const MEMORY_ROLES = ["builder", "architect", "cleaner", "prod-auditor", "deployer", "merger", "visual-critic"] as const;

export interface StartContext {
  clean: boolean;
  repository: boolean;
  role: typeof MEMORY_ROLES[number] | null;
  rules: string[];
}

export function parseStartContext(value: unknown): StartContext {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("startContext must be an object");
  const { clean, repository = false, role = null, rules = [] } = value as Record<string, unknown>;
  if (Object.keys(value).some(key => !["clean", "repository", "role", "rules"].includes(key))
    || typeof clean !== "boolean" || typeof repository !== "boolean") throw Error("Invalid startContext fields");
  if (role !== null && !MEMORY_ROLES.some(id => role === id)) throw Error("Invalid memory role");
  if (!clean && (repository || role)) throw Error("Repository and role choices require clean mode");
  if (!Array.isArray(rules) || rules.length > 10 || rules.some(text =>
    typeof text !== "string" || !text.trim() || text.length > 1000 || /[\p{Cc}\p{Cs}]/u.test(text.replace(/[\n\r\t]/g, "")))) {
    throw Error("Supply up to ten nonempty rules of at most 1000 characters each");
  }
  return { clean, repository, role: role as StartContext["role"], rules: rules.map(text => text.trim()) };
}

export function contextForStart(body: {
  startContext?: unknown; engine?: unknown; role?: unknown; roleParams?: unknown;
  src?: unknown; parent?: unknown; parentConversationId?: unknown;
}): StartContext | undefined {
  if (body.startContext === undefined) return;
  const context = parseStartContext(body.startContext);
  if (context.clean && body.engine !== "claude" && body.engine !== "codex") {
    throw Error("Clean mode requires Claude or Codex. Copilot and Antigravity cannot isolate account instructions.");
  }
  if (body.role != null || body.roleParams != null || body.src != null || body.parent != null || body.parentConversationId != null) {
    throw Error("startContext requires a direct start without a role preset or parent");
  }
  return context;
}

/** Stored on the launch alone. Keep private role text in its existing store. */
export interface ContextDelivery {
  rules: Array<{ id: string; hash: string }>;
  engineMemory: boolean;
}
