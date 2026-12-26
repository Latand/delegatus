"use client";

import { createContext, useEffect, useMemo, useRef, type ReactNode } from "react";

import type { DiagramHost } from "./diagramHost";

/*
 * One diagram render frame per conversation view
 * (docs/investigations/intelligent-ui.md, section 3, item 1). The feed
 * provides the scope; the host and its frame are created when the first
 * diagram needs them and discarded when the reader leaves the conversation,
 * so a frame only ever sees one conversation's diagram text. The host module
 * itself arrives with the diagram chunk, through `create`.
 */

export type DiagramHostFactory = (create: () => DiagramHost) => DiagramHost;

export const DiagramHostContext = createContext<DiagramHostFactory | null>(null);

let pageHost: DiagramHost | null = null;
/** For a diagram drawn outside any feed scope. */
export const sharedDiagramHost: DiagramHostFactory = (create) => (pageHost ??= create());

export function DiagramFrameScope({ scope, children }: { scope: string; children: ReactNode }) {
  const held = useRef<DiagramHost | null>(null);
  const get = useMemo<DiagramHostFactory>(() => (create) => (held.current ??= create()), []);
  useEffect(() => () => {
    held.current?.dispose();
    held.current = null;
  }, [scope]);
  return <DiagramHostContext.Provider value={get}>{children}</DiagramHostContext.Provider>;
}
