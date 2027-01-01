import { waitForStateLock } from "@/lib/state/lockWait";
import { NextRequest, NextResponse } from "next/server";

import { ROLE_DEFAULTS } from "@/lib/roles/defaults";
import { ENGINE_MODELS, validateLaunchModel } from "@/lib/agent/models";
import { effortScale } from "@/lib/agent/efforts";
import { ROLE_VARIANT_DEFAULTS } from "@/lib/roles/paramConfig";
import { listCodexAccounts } from "@/lib/accounts/codex";
import { askCliForModeOffer } from "@/lib/accounts/codexPersistent";
import { roleLaunchModes, roleModeRefusal } from "@/lib/roles/mcpMapping";
import { OPERATOR_SETTINGS_WRITER, RoleAuditError } from "@/lib/roles/audit";
import { changeProjectRoleMapping, changeRoleMapping, loadRoleRegistrySnapshot, loadRoleRegistrySnapshotOrDefaults, parseRoleMappingPatch, RoleStoreError, ROLE_OVERRIDES_SCHEMA_VERSION } from "@/lib/roles/store";
import type { RoleRegistrySnapshot } from "@/lib/roles/types";
import { rejectCrossOrigin } from "@/lib/sameOrigin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** What a row is without the caller's own change: the shipped value, or, for a
    project's rows, the machine's row under them. */
function baseRoles(snapshot: RoleRegistrySnapshot) {
  if (!snapshot.project) return new Map(ROLE_DEFAULTS.map((role) => [role.id, { config: role.config, promptScaffold: role.promptScaffold,
    ...(role.id in ROLE_VARIANT_DEFAULTS ? { variants: ROLE_VARIANT_DEFAULTS[role.id as keyof typeof ROLE_VARIANT_DEFAULTS] } : {}) }]));
  const machine = snapshot.health.state === "healthy" ? loadRoleRegistrySnapshot().roles : snapshot.roles;
  return new Map(machine.map((role) => [role.id, { config: role.config, promptScaffold: role.promptScaffold, ...(role.variants ? { variants: role.variants } : {}) }]));
}

function catalog(snapshot: RoleRegistrySnapshot) {
  const { roles } = snapshot;
  const base = baseRoles(snapshot);
  /* A mode is offered beside a model's ladder, never as one of its steps. */
  const modes = roleLaunchModes(snapshot.project ?? null);
  return {
    /* A project's catalog: its effective roles, and which rows are its own with their ends. */
    ...(snapshot.project ? { project: snapshot.project, projectRows: snapshot.projectRows ?? {} } : {}),
    /* Newest schema of the overrides file this build reads and writes. */
    schemaVersion: ROLE_OVERRIDES_SCHEMA_VERSION,
    revision: snapshot.revision,
    health: snapshot.health,
    /* The launch catalogue and per-model reasoning ladders also drive the
       maintainer picker. Role runtimes stay in the same registry row. */
    launchChoices: (["claude", "codex", "antigravity"] as const).map(engine => ({
      engine,
      models: ENGINE_MODELS[engine].map(model => ({ ...model, efforts: effortScale(engine, model.id)!, ...(engine === "codex" && modes[model.id] ? { modes: modes[model.id] } : {}) })),
    })),
    /* promptPreview duplicates promptScaffold under the name the draft pane
       reads; `shipped` is the runtime and prompt text before this install's
       mapping, so the mapping editor can tell "default" from "changed". */
    roles: roles.map((role) => ({
      ...role,
      promptPreview: role.promptScaffold,
      shipped: base.get(role.id)!,
    })),
    /* Rows a retirement set back to the default that the operator has not
       touched since (docs/design/model-sizing-tiers.md §5); a machine notice. */
    resets: snapshot.project ? [] : snapshot.resets ?? [],
  };
}

const projectOf = (value: unknown): string | null => typeof value === "string" && value.trim() && value.trim().length <= 256 ? value.trim() : null;

/** The machine's mapping, or with `?project=` the one that project's launches read. */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const named = req.nextUrl.searchParams.get("project");
  const project = projectOf(named);
  if (named !== null && !project) return NextResponse.json({ error: "project is required" }, { status: 400 });
  await askCliForModeOffer(listCodexAccounts());
  return NextResponse.json(await waitForStateLock("roles.read", () => catalog(loadRoleRegistrySnapshotOrDefaults(project ?? ""))));
}

/**
 * The agent mapping's writer (#1876): `{ overrides: { [roleId]: { config,
 * variants, promptScaffold } } }`, where a full config sets a row and `null`
 * resets it to the shipped value; `promptScaffold` accepts only `null`, which
 * restores the shipped prompt text. It merges into the stored file, so a
 * prompt-scaffold override survives a runtime edit, and answers the merged
 * catalog so the editor re-renders from the server's truth.
 *
 * With `project` the same patch writes that project's own rows: a config sets
 * one, `null` clears it, and `until` (ISO) ends the rows this write sets.
 *
 * Every write is appended, with the operator as its actor and each row's
 * before and after, to the role audit log in the same step under the registry
 * lock; a write whose record cannot be stored is refused (503). A row moves
 * onto Antigravity (Gemini) only when `confirmAntigravity` names it (row keys
 * such as `builder` or `builder:frontend`); otherwise the whole write is refused
 * with 428 and nothing is stored.
 */
export async function PUT(req: NextRequest): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  await askCliForModeOffer(listCodexAccounts());
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "request body must be an object" }, { status: 400 });
  const expectedRevision = (body as { expectedRevision?: unknown }).expectedRevision;
  if (expectedRevision !== undefined && (typeof expectedRevision !== "string" || !expectedRevision || expectedRevision.length > 128)) {
    return NextResponse.json({ error: "expectedRevision must be a non-empty revision string" }, { status: 400 });
  }
  const confirmed = (body as { confirmAntigravity?: unknown }).confirmAntigravity;
  if (confirmed !== undefined && (!Array.isArray(confirmed) || confirmed.length > 64 || confirmed.some((row) => typeof row !== "string" || !row || row.length > 64))) {
    return NextResponse.json({ error: "confirmAntigravity must be a list of row keys such as builder or builder:frontend" }, { status: 400 });
  }
  const { project: named, until } = body as { project?: unknown; until?: unknown };
  const project = projectOf(named);
  if (named !== undefined && !project) return NextResponse.json({ error: "project is required" }, { status: 400 });
  if (until != null && (typeof until !== "string" || !Number.isFinite(Date.parse(until)))) return NextResponse.json({ error: "until must be an ISO date and time, or null" }, { status: 400 });
  if (until !== undefined && !project) return NextResponse.json({ error: "until ends a project's row; name the project" }, { status: 400 });
  const patch = parseRoleMappingPatch((body as { overrides?: unknown }).overrides);
  if (typeof patch === "string") return NextResponse.json({ error: patch }, { status: 400 });
  for (const override of Object.values(patch)) {
    for (const config of [override.config, ...Object.values(override.variants ?? {})]) {
      if (!config) continue;
      if (config.engine !== "claude" && config.engine !== "codex" && config.engine !== "antigravity") return NextResponse.json({ error: "role engine must be claude, codex or antigravity" }, { status: 400 });
      const model = validateLaunchModel(config.engine, config.model);
      if ("error" in model) return NextResponse.json({ error: model.error }, { status: 400 });
      const refusal = roleModeRefusal(config, project);
      if (refusal) return NextResponse.json({ error: refusal }, { status: 400 });
    }
  }
  try {
    return await waitForStateLock("roles.mapping", () => {
      /* The revision check, the consent check, the write and its audit record share one registry transaction. */
      const options = {
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        writer: OPERATOR_SETTINGS_WRITER,
        ...(confirmed !== undefined ? { confirmedAntigravity: confirmed as string[] } : {}),
      };
      const change = project ? changeProjectRoleMapping(project, patch, { ...options, until: until == null ? null : new Date(until as string).toISOString() })
        : changeRoleMapping(patch, options);
      if (change.state === "invalid") return NextResponse.json({ error: change.error }, { status: 400 });
      if (change.state === "stale") return NextResponse.json(catalog(change.current), { status: 409 });
      if (change.state === "antigravity_unconfirmed") {
        const rows = change.rows.map((row) => row.row);
        return NextResponse.json({
          error: `Moving ${rows.join(", ")} onto Antigravity (Gemini) needs the operator's explicit confirmation for each row. Nothing was written. Confirm the move in Settings, Agent mapping.`,
          code: "antigravity_unconfirmed",
          rows,
        }, { status: 428 });
      }
      return NextResponse.json(catalog(change.after));
    });
  } catch (error) {
    if (error instanceof RoleAuditError) {
      return NextResponse.json({ error: "The role mapping was not changed: its audit record could not be stored.", code: "role_presets_audit_unavailable" }, { status: 503 });
    }
    if (error instanceof RoleStoreError) return NextResponse.json({ error: error.message }, { status: 400 });
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
}
