import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { findAgentBinary } from "../../../bin/agent-binaries.mjs";

const execFileAsync = promisify(execFile);

type GithubCliExecFile = (
  file: string,
  args: string[],
  options: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv; maxBuffer?: number },
) => Promise<{ stdout: string; stderr: string }>;

/** Keep the caller's PATH precedence and credential environment, including GH_CONFIG_DIR. */
export async function runGithubCliRead(
  args: string[],
  options: { cwd?: string; timeout: number; env?: NodeJS.ProcessEnv; maxBuffer?: number },
  { platform = process.platform, execFile, findBinary = findAgentBinary }:
    { platform?: NodeJS.Platform; execFile?: GithubCliExecFile; findBinary?: typeof findAgentBinary } = {},
): Promise<string> {
  const execute: GithubCliExecFile = execFile ?? ((file, cliArgs, execOptions) =>
    execFileAsync(file, cliArgs, execOptions));
  try {
    return (await execute("gh", args, options)).stdout;
  } catch (error) {
    if (platform !== "darwin" || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // A launch agent may have only system directories on PATH. Use the same
    // install locations as the agent CLIs, including both Homebrew prefixes.
    const binary = findBinary("gh", { platform, home: options.env?.HOME, envPath: "" });
    if (!binary) throw error;
    return (await execute(binary, args, options)).stdout;
  }
}
