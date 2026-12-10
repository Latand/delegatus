import { readFileSync } from "node:fs";

function packageFiles(inventory: string, label: string): Set<string> {
  const files = new Set<string>();
  for (const entry of inventory.split(/\r?\n/)) {
    if (entry === "" || entry === "package/") continue;
    const parts = entry.replace(/\/$/, "").split("/");
    if (parts[0] !== "package" || parts.length < 2 ||
        parts.some(part => part === "" || part === "." || part === "..") ||
        entry.includes("\\")) {
      throw new Error(`Invalid path in ${label} inventory: ${JSON.stringify(entry)}`);
    }
    files.add(parts.slice(1).join("/"));
  }
  if (!files.has("package.json")) {
    throw new Error(`The ${label} inventory is missing package/package.json`);
  }
  return files;
}

// CI and prepare can use different webpack chunk IDs, content hashes and
// Next build IDs. Each exception must consume one unmatched prepared path.
const nextOutput = "dist/standalone/.next/";
const repositoryPath = /(?:^|\/)(?:workflow-source|\.git)(?:\/|$)/;

function normalizedBuildPath(path: string): string | null {
  if (/^server\/chunks\/\d+\.js$/.test(path)) {
    return path.replace(/\d+(?=\.js$)/, "<chunk-id>");
  }
  const clientChunk = path.match(/^(static\/chunks\/(?:[\w.()[\]@%-]+\/)*[\w.-]+?)([-.])([a-f0-9]{16})(\.js)$/);
  if (clientChunk) return `${clientChunk[1]}${clientChunk[2]}<content-hash>${clientChunk[4]}`;
  const manifest = path.match(/^static\/[\w-]{21}\/(_(?:build|ssg)Manifest\.js)$/);
  if (manifest) return `static/<build-id>/${manifest[1]}`;
  return null;
}

export function verifyPackInventory(prepareInventory: string, packedInventory: string): void {
  const prepared = packageFiles(prepareInventory, "prepare archive");
  const packed = packageFiles(packedInventory, "packed archive");
  const failures: string[] = [];
  const unmatchedPrepared = new Set(prepared);
  for (const path of packed) unmatchedPrepared.delete(path);
  const preparedBuildPaths = new Map<string, string[]>();
  for (const path of unmatchedPrepared) {
    if (!path.startsWith(nextOutput)) continue;
    const normalized = normalizedBuildPath(path.slice(nextOutput.length));
    if (!normalized) continue;
    const matches = preparedBuildPaths.get(normalized) ?? [];
    matches.push(path);
    preparedBuildPaths.set(normalized, matches);
  }

  for (const path of [...packed].sort()) {
    if (repositoryPath.test(path)) {
      failures.push(`Nested repository checkout path: ${JSON.stringify(path)}`);
    } else if (!prepared.has(path)) {
      const normalized = path.startsWith(nextOutput)
        ? normalizedBuildPath(path.slice(nextOutput.length))
        : null;
      const counterpart = normalized ? preparedBuildPaths.get(normalized)?.shift() : undefined;
      if (counterpart) unmatchedPrepared.delete(counterpart);
      else failures.push(`Path absent from the prepare archive: ${JSON.stringify(path)}`);
    }
  }

  if (failures.length > 0) throw new Error(failures.join("\n"));
}

if (import.meta.main) {
  try {
    const [preparePath, packedPath] = process.argv.slice(2);
    if (!preparePath || !packedPath) {
      throw new Error("Usage: verify-pack-inventory.ts <prepare inventory> <packed inventory>");
    }
    verifyPackInventory(readFileSync(preparePath, "utf8"), readFileSync(packedPath, "utf8"));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
