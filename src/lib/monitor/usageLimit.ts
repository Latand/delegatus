import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { statePath } from "@/lib/configDir";
import { canonicalProject } from "@/lib/projects/aliases";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const directory = (project: string) => statePath("usage-limits", digest(canonicalProject(project)));

export function usageLimitDetail(task: string, label: string, reset: number | null): string {
  const at = reset && Number.isFinite(new Date(reset * 1000).getTime()) ? new Date(reset * 1000).toISOString() : null;
  return `Usage limit reached on ${label}. ${task} stopped.${at ? ` Reset at ${at}.` : ""} Keep the work stopped until the operator asks to continue.`;
}

/** A terminal turn or stage attempt owns one notice across provider replay and Viewer restarts. */
export async function queueUsageLimit(project: string, incident: string, text: string): Promise<void> {
  const root = directory(project);
  const key = digest(incident);
  const pending = path.join(root, "pending", key);
  const acknowledged = await fs.stat(path.join(root, key)).then(() => true, error => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  if (acknowledged) return;
  await fs.mkdir(path.dirname(pending), { recursive: true, mode: 0o700 });
  const temp = path.join(root, randomUUID());
  try {
    await fs.writeFile(temp, JSON.stringify({ key, text }), { mode: 0o600, flag: "wx" });
    try { await fs.link(temp, pending); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  } finally { await fs.rm(temp, { force: true }); }
}

/** A failed send keeps its original delivery key. A restart between admission
 * and acknowledgement reconciles that same message through the delivery store. */
export async function deliverUsageLimits(project: string, send: (key: string, text: string) => Promise<boolean>) {
  const root = directory(project);
  const pending = path.join(root, "pending");
  const dir = await fs.opendir(pending).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!dir) return;
  let left = 8;
  for await (const entry of dir) {
    if (!left--) break;
    const key = entry.name;
    if (!/^[a-f0-9]{64}$/.test(key)) continue;
    const file = path.join(pending, key);
    try {
      const row = JSON.parse(await fs.readFile(file, "utf8"));
      if (row?.key !== key || typeof row.text !== "string" || !row.text) throw new Error("invalid limit notice");
      const receipt = path.join(root, key);
      const sent = await fs.stat(receipt).then(() => true, error => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
      if (!sent) {
        if (!await send(`usage-limit-${key}`, row.text)) continue;
        await fs.writeFile(receipt, "", { mode: 0o600 });
      }
      await fs.rm(file, { force: true });
    } catch (error) {
      console.error("[seat tick] usage limit notice pending", error instanceof Error ? error.name : "unknown");
    }
  }
}
