import fs from "node:fs";
import path from "node:path";

/** Entry points fold the preload's public aliases into the legacy keys at import.
 * Keep both pointed at the fixture and restore each original value separately. */
export function setTestAccountHomes(homes: { codex: string; claude?: string; codexCommandDir?: string }) {
  const values: Record<string, string> = { LLV_CODEX_HOME: homes.codex, DELEGATUS_CODEX_HOME: homes.codex };
  if (homes.claude) values.LLV_CLAUDE_HOME = values.DELEGATUS_CLAUDE_HOME = homes.claude;
  if (homes.codexCommandDir) {
    // Stage admission checks CLI presence. These fixtures never run an agent.
    const bin = homes.codexCommandDir;
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "codex"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    values.PATH = [bin, process.env.PATH].filter(Boolean).join(path.delimiter);
  }
  const previous = Object.keys(values).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, values);
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}
