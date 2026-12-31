import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { statePath } from "../configDir";

const inventoryRoot = (original: string) => statePath("attempt-protection", createHash("sha256").update(original).digest("hex"));
export const attemptProtectionFile = (directory: string, original = directory) => path.join(inventoryRoot(original), directory === original ? "root.sqlite" : "quarantine.sqlite");

export function attemptProtectionExists(directory: string, original = directory) {
  return fs.existsSync(attemptProtectionFile(directory, original));
}

export function forgetAttemptProtection(directory: string, original = directory) {
  if (directory === original) fs.rmSync(inventoryRoot(original), { recursive: true, force: true });
  else fs.rmSync(attemptProtectionFile(directory, original), { force: true });
}
