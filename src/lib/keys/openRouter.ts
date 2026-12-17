import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { configFilePath } from "@/lib/configDir";

/*
 * The OpenRouter key memory's selection reads: the environment first, then a
 * file in the config directory, at the moment of the call, the way the Viewer
 * reads its other provider keys. It is never logged and never returned by a
 * route; the «Keys» catalog (`store.ts`) writes it.
 */

export const OPENROUTER_KEY_ENV = "OPENROUTER_API_KEY";

export function openRouterKeyPath(): string {
  return configFilePath("openrouter-api-key");
}

/** Read at the moment of the call, so a key dropped in works without a restart. */
export function readOpenRouterApiKey(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const fromEnv = env[OPENROUTER_KEY_ENV]?.trim();
  if (fromEnv) return fromEnv;
  try {
    return fs.readFileSync(openRouterKeyPath(), "utf8").trim() || null;
  } catch {
    return null;
  }
}

/** Atomic replacement leaves a linked old file's target untouched. */
export function writeOpenRouterApiKey(key: string): boolean {
  const filename = openRouterKeyPath();
  const temporary = filename + "." + crypto.randomUUID() + ".tmp";
  let fd: number | undefined;
  try {
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    // Remove secret-bearing leftovers from an interrupted atomic replacement.
    // Writes are synchronous in the Viewer, so another request cannot interleave.
    for (const name of fs.readdirSync(path.dirname(filename))) {
      if (/^openrouter-api-key\.[a-f0-9-]{36}\.tmp$/.test(name)) fs.unlinkSync(path.join(path.dirname(filename), name));
    }
    fd = fs.openSync(temporary, "wx", 0o600);
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, key, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, filename);
    return true;
  } catch { return false; }
  finally {
    if (fd !== undefined) fs.closeSync(fd);
    try { fs.unlinkSync(temporary); } catch { /* already renamed or not created */ }
  }
}
