export type ProjectAccountRole = "primary" | "fallback" | "off";

export interface ProjectAccountChange {
  /** Omitted keeps the account's role. */
  role?: ProjectAccountRole;
  /** An integer 1–100; `null` returns to the default; omitted keeps it. */
  ceiling?: number | null;
}

/**
 * The accounts panel's one write for a project: an account's role and weekly
 * ceiling, posted to the binding route's `set` action. The route answers with
 * the record re-read, so `ok` here means the change is on record.
 */
export async function saveProjectAccountSetting(request: ProjectAccountChange & {
  project: string;
  engine: "claude" | "codex";
  accountId: string;
}): Promise<{ ok: true } | { ok: false; message: string | null }> {
  try {
    const response = await fetch("/api/account-project-bindings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "set", ...request }),
    });
    if (response.ok) return { ok: true };
    const body = await response.json().catch(() => null) as { message?: unknown } | null;
    return { ok: false, message: typeof body?.message === "string" ? body.message : null };
  } catch {
    return { ok: false, message: null };
  }
}
