import type { FeedEngine } from "./tools";

/** Proper nouns, the same in every language. */
export const ENGINE_LABEL: Record<FeedEngine, string> = {
  claude: "Claude",
  codex: "Codex",
  copilot: "Copilot",
  openclaw: "OpenClaw",
  antigravity: "Antigravity",
  opencode: "OpenCode",
};
