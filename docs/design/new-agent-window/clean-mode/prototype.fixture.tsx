"use client";

/*
 * Prototype: «Новий агент» with a clean mode, in three looks (README.md).
 *
 * The page behind is the product's own sidebar (`Sidebar`) and Overview
 * (`OverviewBoard`) over invented data; the window's pieces are listed in
 * README.md. The page works by hand: pick, type, start.
 *
 *   ?look=1|2|3
 *   &state=opened|clean|role|contents|started   the five states
 *          bare                                 a clean start in the home folder
 *          usual                                the usual mode with a project picked
 *   &repo                                       the repository's instructions switched on
 *   &engine=claude|codex   &theme=light|dark
 */
import { useCallback, useState } from "react";
import { createRoot } from "react-dom/client";

import { useIsMobile } from "@/hooks/useIsMobile";
import { readFleet } from "@/components/navigation/fleet";
import { Sidebar } from "@/components/navigation/Sidebar";
import { OverviewBoard } from "@/components/OverviewBoard";
import { OVERVIEW } from "@/components/projectModel";

import { CATALOG, FILES, FIRST, LOOK, NAMES, NOW, TASKS, type Start } from "./data";
import { LookFaces } from "./look1";
import { LookHalves } from "./look2";
import { LookField } from "./look3";

const Look = { "1": LookFaces, "2": LookHalves, "3": LookField }[LOOK];
const NONE: ReadonlySet<string> = new Set();
const FLEET = readFleet(FILES, NOW, []);
const nothing = () => {};

function App() {
  const phone = useIsMobile();
  const [start, setStart] = useState<Start>(FIRST);
  const [open, setOpen] = useState(true);
  const change = useCallback((next: Partial<Start>) => setStart((current) => ({ ...current, ...next })), []);
  const shared = { files: FILES, projectCatalog: CATALOG, projectDisplayNames: NAMES, pipelines: [], workflows: [], archivedProjects: NONE, now: NOW, fleet: FLEET, loaded: true };
  const look = open ? <Look start={start} change={change} phone={phone} onClose={() => setOpen(false)} /> : null;
  if (phone) return look;
  return (
    <div className="flex h-dvh bg-canvas text-primary">
      <Sidebar {...shared} selected={OVERVIEW} legatusSelected={false} newAgentOpen={open} onNewAgent={() => setOpen(true)} onOpenLegatus={nothing} onSelect={nothing} onHide={nothing} />
      <main className="flex min-w-0 flex-1 flex-col"><OverviewBoard {...shared} tasks={TASKS} onSelectProject={nothing} /></main>
      {look}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
