import { NextRequest, NextResponse } from "next/server";

import { withAccountMutationLockAsync } from "@/lib/accounts/accountMutation";
import { accountProjectOverrides } from "@/lib/accounts/accountOverrides";
import { activeClaudeAccountId, listClaudeAccounts } from "@/lib/accounts/claude";
import { activeCodexAccountId, listCodexAccounts } from "@/lib/accounts/codex";
import { projectCeilingView, selectProjectAccount } from "@/lib/accounts/projectSelection";
import {
  accountProjectRows,
  carrierConversations,
  carryingAccountIds,
  projectEngineAccounts,
  type BoundAccount,
} from "@/lib/accounts/projectAccountsView";
import {
  AccountProjectBindingsUnreadableError,
  accountProjectBindings,
  bindAccountToProject,
  setAccountProjectBinding,
  unbindAccountFromProject,
  type BindingEngine,
  type ProjectAccountRole,
} from "@/lib/accounts/projectBindings";
import { agentRegistry } from "@/lib/agent/registry";
import { headCwd } from "@/lib/agent/transcript";
import { canonicalProject, projectAliasSnapshot } from "@/lib/projects/aliases";
import { projectForCwd } from "@/lib/scanner/describe";
import { rejectCrossOrigin } from "@/lib/sameOrigin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

const ENGINES: readonly BindingEngine[] = ["claude", "codex"];

function accountsFor(engine: BindingEngine): BoundAccount[] {
  return (engine === "claude" ? listClaudeAccounts() : listCodexAccounts())
    .map((account) => ({ accountId: account.id, label: account.label }));
}

function projectView(project: string, bindings = accountProjectBindings()) {
  const carrying = carrierConversations(agentRegistry().busyAccountCarriers(), (transcript) => {
    const cwd = headCwd(transcript);
    return cwd ? projectForCwd(cwd) : null;
  });
  // A peer may reroute or update quota while a transcript head is being read.
  const facts = agentRegistry().projectAccountSelectionFacts();
  const now = Date.now();
  const displayNames = projectAliasSnapshot().displayNames;
  /* Deliberate choices of an account outside this project's pool. Read once for
     both engines, and rendered beside the pool rather than instead of it: the
     pool is what the Viewer selects from on its own, and this is what somebody
     decided to do anyway. */
  const overrides = accountProjectOverrides({ project });
  return {
    project,
    projectName: displayNames[project] ?? project,
    engines: Object.fromEntries(ENGINES.map((engine) => {
      const catalog = engine === "claude" ? listClaudeAccounts() : listCodexAccounts();
      const selected = selectProjectAccount({
        project,
        engine,
        accounts: catalog,
        observations: Object.values(facts.quotaObservations[engine]),
        bindings,
        preferredId: facts.engineRouting[engine].activeAccountId ?? (engine === "claude" ? activeClaudeAccountId() : activeCodexAccountId()),
        now,
      });
      const ceilingView = projectCeilingView({
        project,
        engine,
        accounts: catalog,
        observations: Object.values(facts.quotaObservations[engine]),
        bindings,
        now,
        ceilingsIgnored: selected.kind === "available" && selected.ceilingsIgnored === true,
      });
      return [engine, {
        ...projectEngineAccounts(
          project,
          engine,
          accountsFor(engine),
          bindings,
          carryingAccountIds(carrying, project, engine),
          overrides,
        ),
        nextChosenAccountId: selected.kind === "available" ? selected.accountId : null,
        /* Weekly ceilings: the effective value per allowed account, the ones
           over it on their latest reading, and whether the next pick ignores
           ceilings because every allowed account is over. */
        ceilings: ceilingView.ceilings,
        overCeiling: ceilingView.overCeiling,
        ceilingsIgnored: ceilingView.ceilingsIgnored,
      }];
    })),
    bindings: bindings.filter((binding) => binding.project === project),
  };
}

/**
 * The whole relation, read back from the record (#1279). `?project=` narrows to
 * one project's view — which accounts it may use and which are carrying its
 * work — and without it the answer is every binding plus, per engine, the
 * projects each account is bound to.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const requested = request.nextUrl.searchParams.get("project")?.trim();
    if (requested) {
      return NextResponse.json(projectView(canonicalProject(requested)), { headers });
    }
    const bindings = accountProjectBindings();
    const displayNames = projectAliasSnapshot().displayNames;
    return NextResponse.json({
      bindings,
      accounts: Object.fromEntries(ENGINES.map((engine) => [
        engine,
        accountsFor(engine).map((account) => ({
          ...account,
          projects: accountProjectRows(engine, account.accountId, bindings, displayNames),
        })),
      ])),
    }, { headers });
  } catch (error) {
    /* A damaged record answers with what is wrong with it. An empty relation
       here would read as "nothing is restricted", which is the panel showing
       every account allowed on a project that reserved one. */
    if (error instanceof AccountProjectBindingsUnreadableError) return unreadableResponse(error);
    throw error;
  }
}

const FAILURE_STATUS: Record<string, number> = {
  INVALID_ENGINE: 400,
  INVALID_ACCOUNT: 400,
  INVALID_PROJECT: 400,
  INVALID_ROLE: 400,
  INVALID_CEILING: 400,
  /* Refused on the merits: «Не брати» on the last allowed account. */
  LAST_ACCOUNT: 409,
  /* The record on disk needs the operator, and until it gets them no project
     selects an account. A conflict rather than a server fault: the request was
     well formed and the state it addresses is the thing that is wrong. */
  RECORD_UNREADABLE: 409,
  /* Nothing was refused and nothing was written; the same request works on
     retry, which is what 503 tells a caller. */
  BUSY: 503,
  STORE_ERROR: 500,
  NOT_CONFIRMED: 500,
};

/** The one answer for a damaged record: its message, and never a view built
    from a record this process could not read. */
function unreadableResponse(error: AccountProjectBindingsUnreadableError): NextResponse {
  return NextResponse.json(
    { error: "RECORD_UNREADABLE", message: error.message, bindings: [] },
    { status: 409, headers },
  );
}

/**
 * `action: "add" | "remove" | "set"`. `set` takes `role` (primary, fallback or
 * off) and `ceiling` (an integer 1–100, or null for the default) for one
 * account in one transaction. What comes back is the record re-read after the
 * write — never an echo of the request — so a caller can tell a binding that
 * landed from an action that answered `ok` and changed nothing.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(request);
  if (rejection) { rejection.headers.set("Cache-Control", "no-store"); return rejection; }
  let payload: unknown = null;
  try {
    payload = await request.json();
  } catch {
    // fall through to the shape check
  }
  const record = payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : null;
  const action = record?.action;
  if (action !== "add" && action !== "remove" && action !== "set") {
    return NextResponse.json({ error: "INVALID_REQUEST", message: "action must be add, remove or set" }, { status: 400, headers });
  }
  const project = typeof record?.project === "string" ? record.project.trim() : "";
  if (!project || project.length > 256) {
    return NextResponse.json({ error: "INVALID_PROJECT", message: "project is required" }, { status: 400, headers });
  }
  const canonical = canonicalProject(project);
  // Catalog and transcript discovery can start a subprocess or read history.
  // The confirming view uses this mutation's returned bindings throughout.
  try {
    const result = await withAccountMutationLockAsync(() => action === "add"
      ? bindAccountToProject(record?.engine, record?.accountId, canonical)
      : action === "set"
        ? setAccountProjectBinding(record?.engine, record?.accountId, canonical, {
          ...(record && "role" in record ? { role: record.role as ProjectAccountRole } : {}),
          ...(record && "ceiling" in record ? { ceiling: record.ceiling as number | null } : {}),
        }, record?.engine === "claude" || record?.engine === "codex" ? accountsFor(record.engine).map((account) => account.accountId) : [])
        : unbindAccountFromProject(record?.engine, record?.accountId, canonical));
    if (!result.ok) {
      return NextResponse.json(
        { error: result.code, message: result.message, bindings: result.bindings },
        { status: FAILURE_STATUS[result.code] ?? 400, headers },
      );
    }
    return NextResponse.json({
      ok: true,
      changed: result.changed,
      bindings: result.bindings,
      // Keep the committed binding result while preparing its display outside the lease.
      project: projectView(canonical, result.bindings),
    }, { headers });
  } catch (error) {
    if (error instanceof AccountProjectBindingsUnreadableError) return unreadableResponse(error);
    throw error;
  }
}
