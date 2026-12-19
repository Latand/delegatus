import "@/lib/state/owner/tool";
import { agentRegistry } from "@/lib/agent/registry";
import { MCP_PROBE_READ_ONLY_ENV } from "@/lib/stateOwnership";

if (import.meta.main) {
  const args = process.argv.slice(2);
  const apply = args.length === 1 && args[0] === "--apply";
  if (args.length && !apply && !(args.length === 1 && args[0] === "--dry-run")) {
    throw new Error("usage: bun scripts/reconcile-launch-setup.ts [--dry-run | --apply]");
  }
  if (!apply) process.env[MCP_PROBE_READ_ONLY_ENV] = "1";
  const registry = agentRegistry();
  try {
    await registry.repairUnverifiedLaunchSetups(apply, result => console.log(JSON.stringify(result)));
  } finally { registry.close(); }
}
