import { expect, test } from "bun:test";
import type { AgentRegistry } from "@/lib/agent/registry";
import { maintenancePoll, maintenanceWorkerRoles, scheduleMaintenance } from "./viewer";

for (const paged of [true, false]) test("maintenance runs after startup and each completed minute, paged " + paged, async () => {
  const registry = { usesPagedInventory: () => paged,
    engineRoutingSnapshot: () => ({ claude: { revision: 1 }, codex: { revision: 1 } }) } as unknown as AgentRegistry;
  const calls: string[] = [];
  const job = (name: string) => async () => { calls.push(name); return undefined as never; };
  const ports = {
    scan: () => ({ complete: true, files: [], projectCatalog: [] }),
    reconcileControllerTasks: job("tasks"), syncCompatibilityRouting: job("routing"),
    handoffs: job("handoffs"), files: job("files"), reconcileAccountLogins: job("logins"),
    reconcileHeadlessReviewers: job("headless"), publishPagedReaperReport: job("report"),
    reconcileReaperRegistry: job("registry"), runReaperCycle: job("cycle"),
  };
  for (const role of ["catalog", "reaper"] as const) {
    const queue: Array<{ run: () => void; delay: number }> = [];
    const stop = scheduleMaintenance({ poll: maintenancePoll(registry, role, ports) }, (run, delay) => {
      queue.push({ run, delay });
      return () => { queue.pop(); };
    });
    const expected = role === "catalog" ? ["routing", "tasks", "handoffs", "files"]
      : ["headless", "logins", ...paged ? ["report", "registry"] : ["cycle"]];
    for (const delay of [1000, 60_000]) {
      const next = queue.shift()!;
      expect(next.delay).toBe(delay);
      next.run();
      await new Promise(resolve => setImmediate(resolve));
      expect(calls.splice(0)).toEqual(expected);
    }
    stop();
    expect(queue).toHaveLength(0);
  }
});

test("a harness that asks for no provider probes gets no limits sampler, and every other sidecar still runs", () => {
  expect(maintenanceWorkerRoles({})).toEqual(["catalog", "reaper", "quota"]);
  expect(maintenanceWorkerRoles({ LLV_ACCOUNT_CONTROLLER_DISABLED: "1" })).toEqual(["catalog", "reaper", "quota"]);
  expect(maintenanceWorkerRoles({ LLV_ACCOUNT_CONTROLLER_DISABLED: "1", LLV_ACCOUNT_QUOTA_DISABLED: "1" })).toEqual(["catalog", "reaper"]);
});
