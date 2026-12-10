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
// Next build IDs. Only these generated JavaScript paths may differ.
const allowedBuildPaths = [
  /^server\/chunks\/\d+\.js$/,
  /^static\/chunks\/(?:[\w.()[\]@%-]+\/)*[\w.-]+[.-][a-f0-9]{16}\.js$/,
  /^static\/[\w-]{21}\/_(?:build|ssg)Manifest\.js$/,
];
const nextOutput = "dist/standalone/.next/";
const repositoryPath = /(?:^|\/)(?:workflow-source|\.git)(?:\/|$)/;

export function verifyPackInventory(prepareInventory: string, packedInventory: string): void {
  const prepared = packageFiles(prepareInventory, "prepare archive");
  const packed = packageFiles(packedInventory, "packed archive");
  const failures: string[] = [];

  for (const path of [...packed].sort()) {
    if (repositoryPath.test(path)) {
      failures.push(`Nested repository checkout path: ${JSON.stringify(path)}`);
    } else if (!prepared.has(path) && !(path.startsWith(nextOutput) &&
      allowedBuildPaths.some(pattern => pattern.test(path.slice(nextOutput.length))))) {
      failures.push(`Path absent from the prepare archive: ${JSON.stringify(path)}`);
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
