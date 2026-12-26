import { requestWorkspaceScope, workspaceDenied, WorkspaceRefusal, workspaceRoute } from "@/lib/team/workspaceRoute";
import { conversationProjectOf } from "@/lib/team/conversationProjects";
import { memberAccounts } from "@/lib/team/memberAccounts";
import { NextRequest, NextResponse } from "next/server";

import { resumeSpecFor, resumeSpecForSession, type AgentEngine, type ResumeSpecOptions } from "@/lib/agent/cli";
import { attachTargetPath, resolveAttachCommand, resolveLaunchAttachCommand, type AttachCommand, type AttachResolution, type LaunchAttachDeps } from "@/lib/agent/attachCommand";
import { launchedWorkerFromRecords } from "@/lib/agent/launchedWorker";
import { agentRegistry, identityMaterializationFence } from "@/lib/agent/registry";
import { deliveryFence } from "@/lib/accounts/migration/coordinator";
import { accountIdFromPath } from "@/lib/accounts/badge";
import { listClaudeAccounts } from "@/lib/accounts/claude";
import { listCodexAccounts } from "@/lib/accounts/codex";
import { cachedFileScan } from "@/lib/scanner/scanCache";
import { pathAllowed } from "@/lib/scanner/roots";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import type { FileEntry, ApiError } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/* Registry-first ownership (issue #891, phase 0): the durable generation or
   receipt record names the owning account; the path-layout regex remains only
   as recovery for artifacts the registry never saw. */
function registryFirstAccountIdForPath(pathname: string): string {
  const registry = agentRegistry();
  return registry.transcriptAccountId("claude", pathname)
    ?? registry.transcriptAccountId("codex", pathname)
    ?? accountIdFromPath(pathname);
}

/** Best-effort account id → human label; falls back to the id itself. */
function accountLabelFor(engine: AgentEngine, accountId: string): string {
  try {
    const accounts = engine === "claude" ? listClaudeAccounts() : listCodexAccounts();
    return accounts.find((account) => account.id === accountId)?.label ?? accountId;
  } catch {
    return accountId;
  }
}

/** Account id → managed home for composing a launch's resume command. */
function homeForAccount(engine: AgentEngine, accountId: string): string | null {
  try {
    const accounts = engine === "claude" ? listClaudeAccounts() : listCodexAccounts();
    return accounts.find((account) => account.id === accountId)?.home ?? null;
  } catch {
    return null;
  }
}

function jsonFor(resolution: AttachResolution): NextResponse<AttachCommand | ApiError> {
  return resolution.ok
    ? NextResponse.json(resolution.value, { headers: { "Cache-Control": "no-store" } })
    : NextResponse.json({ error: resolution.error }, { status: resolution.status, headers: { "Cache-Control": "no-store" } });
}

/** Both the receipt fallback and the scanned transcript compose shell text.
 * Filter the inputs before the CLI embeds a launcher in a trusted denial hook
 * or an account home in the environment. A refusal must stop receipt fallback. */
function attachResolvers(req: NextRequest, path: string, files: FileEntry[]): Pick<LaunchAttachDeps, "resolveByPath" | "resumeSpecForSession" | "homeForAccount"> {
  const registry = agentRegistry();
  const scope = requestWorkspaceScope(req);
  const member = scope && !scope.owner ? scope : null;
  const project = member && conversationProjectOf(path);
  const accounts = member && memberAccounts(project);
  if (member && member.access(project) === "none") throw new WorkspaceRefusal();

  const visibleOptions = (options?: ResumeSpecOptions) => {
    const worker = options?.launchedWorker;
    if (!member || !worker?.launcherConversationId || member.access(conversationProjectOf(worker.launcherConversationId)) !== "none") return options;
    return { ...options, launchedWorker: { ...worker, launcherConversationId: null } };
  };
  const listedHome = (engine: AgentEngine, id: string) => {
    if (accounts && !accounts.shows(engine, id)) throw new WorkspaceRefusal();
    return homeForAccount(engine, id);
  };
  return {
    homeForAccount: listedHome,
    resumeSpecForSession: (engine, id, cwd, home, options) => resumeSpecForSession(engine, id, cwd, home, visibleOptions(options)),
    resolveByPath: target => resolveAttachCommand(target, {
      files,
      resumeSpecFor: (root, transcript, options) => {
        if (!member) return resumeSpecFor(root, transcript, options);
        // A materialized launch or a subagent may resolve to another path.
        const actual = transcript === path ? project : conversationProjectOf(transcript);
        const engine = root === "codex-sessions" ? "codex" : "claude";
        const id = options?.accountId ?? "";
        if (member.access(actual) === "none" || (actual !== project && !memberAccounts(actual).shows(engine, id))) throw new WorkspaceRefusal();
        const home = listedHome(engine, id);
        const spec = resumeSpecFor(root, transcript, visibleOptions(options));
        // A transcript can resolve by real path to a different account home.
        if (spec && (!home || home !== (spec.codexPublication?.home ?? spec.claudeTerminalPolicy?.home))) throw new WorkspaceRefusal();
        return spec;
      },
      accountIdForPath: registryFirstAccountIdForPath,
      accountLabelFor,
      launchProfileForPath: p => registry.launchProfileForPath(p),
      launchedWorkerForPath: p => launchedWorkerFromRecords(registry.conversationForPath(p), null, p),
    }),
  };
}

/**
 * Resolve a `spawn:<launchId>` launch window. The placeholder path is
 * synthetic, so the durable receipt supplies the finalized identity while the
 * scanner catches up.
 */
function resolveLaunchPath(req: NextRequest, path: string, files: FileEntry[]): NextResponse<AttachCommand | ApiError> {
  const registry = agentRegistry();
  const launchId = path.slice("spawn:".length);
  const snapshot = registry.readOnlySnapshot();
  const receipt = snapshot.receipts[launchId] ?? null;
  const conversation = receipt ? snapshot.conversations[receipt.conversationId] ?? null : null;
  const materializationFence = identityMaterializationFence(snapshot);
  /* Migration fence: the same hold the transcript path honours. */
  if (conversation && deliveryFence(conversation) === "held") {
    return NextResponse.json(
      { error: "account migration in progress — the attach command is available once it completes" },
      { status: 409, headers: { "Cache-Control": "no-store" } },
    );
  }
  const generationPath = conversation?.generations.at(-1)?.path ?? receipt?.artifactPath ?? null;
  const materializedPath = generationPath && pathAllowed(generationPath) && files.some((file) => file.path === generationPath)
    ? generationPath
    : null;
  /* The receipt records the launch as requested; the conversation's current
     generation records what it runs on now (an applied reconfigure lands
     there, never on the receipt). Prefer the live profile so this flow and the
     transcript-path flow compose the same command (#663). */
  const liveProfile = conversation?.generations.at(-1)?.launchProfile ?? null;
  return jsonFor(resolveLaunchAttachCommand({
    receipt: receipt
      ? {
        ...receipt,
        /* A successor receipt carries no launcher; the conversation keeps it. */
        launcher: conversation?.launcher ?? receipt.launcher,
        cwd: liveProfile?.cwd || receipt.cwd,
        launchProfile: liveProfile ?? receipt.launchProfile,
      }
      : null,
    materializationFence,
    materializedPath,
    ...attachResolvers(req, path, files),
    accountLabelFor,
  }));
}

/**
 * `GET /api/attach-command?path=…` — compose the resume/attach command for a
 * conversation instantly from data already in the registry (issue #247 item 2).
 * Pure lookup: no spawning, no viewer-side pane. Works on live, finished, and
 * dead-host conversations alike (the dead-host escape hatch, §5/§6).
 */
async function workspaceGET(req: NextRequest): Promise<NextResponse<AttachCommand | ApiError>> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;

  const path = req.nextUrl.searchParams.get("path") ?? "";
  if (!path) {
    return NextResponse.json({ error: "a valid transcript path is required" }, { status: 400, headers: { "Cache-Control": "no-store" } });
  }

  try {
    const registry = agentRegistry();
    const materialization = identityMaterializationFence(registry.readOnlySnapshot());
    /* A launch window uses the synthetic `spawn:<launchId>` path. Resolve it
       through the durable receipt so provisional identity remains fenced. */
    if (path.startsWith("spawn:")) {
      const files = (await cachedFileScan()).snapshot.files;
      return resolveLaunchPath(req, path, files);
    }
    if (!materialization.allowsPath(path)) {
      return NextResponse.json(
        { error: "the attach command is not available until the transcript materializes" },
        { status: 409, headers: { "Cache-Control": "no-store" } },
      );
    }
    if (!pathAllowed(path)) {
      return NextResponse.json({ error: "a valid transcript path is required" }, { status: 400, headers: { "Cache-Control": "no-store" } });
    }
    /* Account-migration fence: a composed command captures the account's
       CLAUDE_CONFIG_DIR/CODEX_HOME at click time, and mid-migration those
       directories are being moved — composing would hand the user a path in
       transit. Same fence the delivery path consults; refuse during a hold.
       The command is composed for the RESOLVED attach target — a Claude
       subagent resumes through its ROOT session — so the fence checks the
       target's conversation too, or a held root's command would leak out via
       its subagent path (#257). */
    /* Instant by construction (#561): the command is composed from data the
       viewer already holds — the account home, the resume session id, and the
       conversation's recorded cwd. Reading the shared scan snapshot instead of
       launching a private full-corpus scan removes the multi-second wait the
       operator saw; the snapshot is the same one the board is rendering. */
    const files = (await cachedFileScan(undefined, path)).snapshot.files;
    const fencePaths = new Set([path]);
    const targetPath = attachTargetPath(path, files);
    if (targetPath) fencePaths.add(targetPath);
    for (const candidate of fencePaths) {
      const conversation = registry.conversationForPath(candidate);
      if (conversation && deliveryFence(conversation) === "held") {
        return NextResponse.json(
          { error: "account migration in progress — the attach command is available once it completes" },
          { status: 409, headers: { "Cache-Control": "no-store" } },
        );
      }
    }
    return jsonFor(attachResolvers(req, path, files).resolveByPath(path));
  } catch (error) {
    if (error instanceof WorkspaceRefusal) return workspaceDenied();
    const scope = requestWorkspaceScope(req);
    const message = scope && !scope.owner ? "attach command unavailable" : error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export const GET = workspaceRoute("/api/attach-command", workspaceGET);
