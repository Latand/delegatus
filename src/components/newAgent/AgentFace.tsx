import type { CSSProperties } from "react";

import { RoleAvatar } from "@/components/brand/RoleAvatar";
import { EngineMark } from "@/components/EngineMark";
import type { StartContext } from "@/lib/agent/startContext";

/** The engines a clean agent runs on: the others cannot leave the memory out. */
export type CleanEngine = "claude" | "codex";
export const cleanEngineOf = (engine: string): CleanEngine => (engine === "codex" ? "codex" : "claude");

/** The engine as the feed draws it for an agent with no costume, at any size. */
export function EngineFace({ engine, size }: { engine: CleanEngine; size: number }) {
  return (
    <span
      data-engine-face={engine}
      className="flex shrink-0 items-center justify-center rounded-full text-[color:var(--engine-fill-ink)]"
      style={{ width: size, height: size, backgroundColor: `var(--color-${engine})`, "--engine-mark-cut": `var(--color-${engine})` } as CSSProperties}
    >
      <span className="flex" style={{ transform: `scale(${(size * 0.58) / 24})` }}><EngineMark engine={engine} size={24} tone="inherit" /></span>
    </span>
  );
}

/** Who answers: Delegatus in the tuxedo with our memory, the bare engine in a
    clean start, and the role's costume with the engine's mark at its foot once
    a role is in. */
export function AgentFace({ context: { clean, role }, engine, size }: { context: Pick<StartContext, "clean" | "role">; engine: string; size: number }) {
  if (!clean) return <RoleAvatar role="neutral" size={size} />;
  const bare = cleanEngineOf(engine);
  if (!role) return <EngineFace engine={bare} size={size} />;
  return (
    <span className="relative flex shrink-0" style={{ width: size, height: size }}>
      <RoleAvatar role={role} size={size} />
      <span className="absolute -bottom-0.5 -right-1 rounded-full border-2 border-raised"><EngineFace engine={bare} size={Math.round(size * 0.36)} /></span>
    </span>
  );
}
