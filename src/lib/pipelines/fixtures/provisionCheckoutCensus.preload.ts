import { promises as fs, readFileSync } from "node:fs";

// Keep the real process identity and checkout checks for the fixture's children.
// Other processes on the gate host can exit between census reads.
export function limitCheckoutCensus(pidFile: string): () => void {
  const readdir = fs.readdir;
  fs.readdir = (async (directory, options) => {
    if (directory === "/proc" && options === undefined) {
      return readFileSync(pidFile, "utf8").split("\n").filter(Boolean);
    }
    return Reflect.apply(readdir, fs, [directory, options]);
  }) as typeof readdir;
  return () => { fs.readdir = readdir; };
}

const pidFile = process.env.LLV_FIXTURE_CENSUS_PIDS;
if (pidFile && process.argv[2] === "prepare" && process.argv[1]?.endsWith("/provisionToolchain.worker.ts")) {
  limitCheckoutCensus(pidFile);
}
