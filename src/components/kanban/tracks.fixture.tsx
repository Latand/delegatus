import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { MobileShell, MobileBarTitle } from "@/components/mobile/MobileShell";
import { MobileBoardDock } from "@/components/mobile/MobileBoard";
import { BarPanelToggles, BarMoreMenu } from "@/components/ProjectBar";
import { ProjectList } from "@/components/navigation/ProjectList";
import { readFleet } from "@/components/navigation/fleet";
import { MobileKanban } from "@/components/mobile/MobileKanban";
import { WorkLinksProvider } from "@/components/workLinks/workLinksContext";
import { laneRouteKey } from "@/lib/attention/routeTypes";
import { taskPicture } from "@/lib/done/taskPicture";
import { RUNTIME_PLANE_ABSENT } from "@/lib/runtime/flags";
import { setLocale } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";
import { KanbanBoard } from "./KanbanBoard";
import { frame, SHOTS } from "./trackPictures.fixture";
import { plainShops } from "./trackPlain.fixture";
import { NOW_MS, SHOPS, type Attempt } from "./trackShop.fixture";

const phone = window.innerWidth < 600;
const uk = localStorage.getItem("llv_lang") !== "en";
setLocale(uk ? "uk" : "en");
document.documentElement.dataset.theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
const title = uk ? "Крамниця квітів" : "Flower shop";
const params = new URLSearchParams(location.search);
if (params.has("plain")) plainShops(uk);
const route = params.get("route");
if (route) {
  const asked = SHOPS.find(shop => shop.task.id === "asked")!;
  const lane = asked.lanes[0]!.pipeline;
  const key = laneRouteKey(lane, "lane-decision");
  if (route === "seat") lane.attentionRoute = { key, owner: "seat", seat: "conversation_seat" };
  if (route === "dismissed") lane.dismissedAt = new Date(NOW_MS).toISOString();
  if (route === "form") {
    const source = SHOPS.find(shop => shop.task.id === "colour")!.task.prototypeReviews![0]!;
    asked.task.prototypeReviews = [{ ...source, id: "escalation", title: "Layout", taskId: asked.task.id }];
    lane.attentionRoute = { key, owner: "form", form: { taskId: asked.task.id, reviewId: "escalation" } };
  }
}
const reads: string[] = [];
const posts: unknown[] = [];
Object.assign(window, { trackEvidence: { reads, posts } });
const tasks = SHOPS.map(({ task }, i) => {
  const waiting = task.prototypeReviews?.find(round => !round.decision);
  if (waiting) task.prototypeReview = { latestReviewId: waiting.id, waitingReviewId: waiting.id, title: waiting.title, firstQuestion: waiting.questions?.[0]?.text, createdAt: waiting.createdAt, rounds: 1, asks: "questions" };
  task.updatedAt = new Date(NOW_MS - i * 1000).toISOString();
  return task;
});
const lanes = SHOPS.flatMap(shop => shop.lanes);
const logs = new Map<string, string>();
const files: FileEntry[] = [];
for (const { pipeline, quiet } of lanes) for (const run of pipeline.runs) for (const attempt of run.attempts as Attempt[]) {
  if (!attempt.agentPath) continue;
  const engine = attempt.effectiveRole.engine;
  const lines = (attempt.said ?? []).map(({ text, at }) => JSON.stringify(engine === "codex"
    ? { timestamp: at, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } }
    : { timestamp: at, type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } })).join("\n") + "\n";
  logs.set(attempt.agentPath, lines);
  const live = !attempt.completedAt && pipeline.state === "running";
  files.push({ path: attempt.agentPath, conversationId: attempt.conversationId, project: "flowers", engine, fmt: engine, kind: "session",
    name: pipeline.id, title: pipeline.task, size: new TextEncoder().encode(lines).length,
    root: "claude-projects", mtime: attempt.completedAt ? Date.parse(attempt.completedAt) / 1000 : NOW_MS / 1000 - quiet * 60,
    activity: live ? "live" : "idle", proc: live ? "running" : null, pid: null, parent: null, model: null, pendingQuestion: null, waitingInput: null,
    lastTurn: { startedAt: Date.parse(attempt.startedAt!), endedAt: attempt.completedAt ? Date.parse(attempt.completedAt) : null } } as FileEntry);
}
const links = Object.fromEntries(SHOPS.flatMap(shop => Object.entries(shop.links).map(([id, link]) => [id, { links: [link], noPr: false }])));
const decisions = tasks.flatMap(task => (task.prototypeReviews ?? []).filter(r => !r.decision).map(r => ({
  ...r, taskId: task.id, variants: r.variants.map(v => ({ ...v, frames: v.frames.map(f => ({ ...f, image: { ...f.image, url: frame(f.image.id).src, available: true } })) })),
})));
const boardTasks = tasks.map(({ prototypeReviews: _rounds, ...task }) => task);
const server = window.fetch.bind(window);
const changed = new EventTarget();
(window as Window).fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href);
  const path = url.pathname;
  if (path === "/api/task-icons" || !path.startsWith("/api/")) return server(input, init);
  if (path === "/api/runtime/snapshot") return Response.json({ code: RUNTIME_PLANE_ABSENT }, { status: 503 });
  if (path === "/api/logs") {
    const { reqs } = JSON.parse(String(init?.body)) as { reqs: { id: string; path: string; offset: number }[] };
    return Response.json({ chunks: Object.fromEntries(reqs.map(req => {
      const data = logs.get(req.path) ?? "", size = new TextEncoder().encode(data).length;
      return [req.id, { data: req.offset >= size ? "" : data, start: 0, offset: size, size }];
    })) });
  }
  if (path === "/api/projects/decisions") {
    if (init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)));
      decisions.splice(0);
    }
    return Response.json({ project: "flowers", decisions });
  }
  const [, , kind, id, part] = path.split("/");
  if (kind === "pipelines") {
    const lane = lanes.find(l => l.pipeline.id === id);
    if (!lane) return Response.json({}, { status: 404 });
    if (part === "changes") {
      const summary = SHOPS.find(shop => shop.changes[id!])?.changes[id!];
      return summary ? Response.json({ summary: { ...summary, total: summary.files, files: [] } }) : Response.json({}, { status: 404 });
    }
    if (init?.method === "PATCH") {
      const patch = JSON.parse(String(init.body));
      posts.push(patch);
      const paused = patch.action === "pause";
      const prior = lane.pipeline.state === "needs_decision" ? "needs_decision" : "running";
      lane.pipeline = { ...lane.pipeline, state: paused ? "paused" : lane.pipeline.pausedState ?? "running",
        pausedAt: paused ? new Date(NOW_MS).toISOString() : null, pausedState: paused ? prior : null };
      changed.dispatchEvent(new Event("change"));
    }
    return Response.json({ pipeline: lane.pipeline, revision: "1" });
  }
  const shop = SHOPS.find(s => s.task.id === id);
  if (kind === "tasks" && shop) {
    const { task } = shop;
    if (part === "decisions") {
      const forms = (task.prototypeReviews ?? []).flatMap(r => !r.decision ? [] : [{
        kind: "form", ...r.source, question: r.questions![0]!.text, choice: r.questions![0]!.options[r.decision.answers![0]!.options[0]!]!.label,
        author: r.decision.decidedBy?.kind, at: r.decision.at,
      }]);
      const answers = shop.lanes.flatMap(l => (l.pipeline.decisionAnswers ?? []).map(a => ({ ...a, kind: "stage", pipelineId: l.pipeline.id, author: "seat", choice: a.answer })));
      return Response.json({ decisions: [...forms, ...answers] });
    }
    if (part === "picture") {
      if (url.searchParams.has("stages")) {
        const frames = shop.lanes.flatMap(({ pipeline }) => pipeline.runs.flatMap(r => r.attempts.flatMap(a => (a.verdict?.frames ?? []).map(f => {
          const key = f.path.replace(/\.png$/, "");
          return { pipelineId: pipeline.id, stageId: r.stageId, attempt: a.n, src: key === "call-phone" || key === "price-whole" ? frame(key).src : SHOTS[key]?.done?.src ?? SHOTS[key]?.pill?.src ?? frame(key).src };
        }))));
        return Response.json({ frames });
      }
      const pic = taskPicture(shop.lanes.map(l => l.pipeline));
      const shot = pic && SHOTS[pic.frame.path.replace(/\.png$/, "")];
      return Response.json({ picture: pic && { ...pic, src: shot?.[task.status === "done" ? "done" : phone ? "bead" : "pill"]?.src } });
    }
    if (part === "album") {
      reads.push(url.search);
      if (params.has("album") && id === "wedding") {
        const image = (stageId: string, n: number) => ({
          source: { stage: { pipelineId: "date", stageId, attempt: 1 } }, src: frame("call-phone").src + "#" + n,
        });
        if (!url.searchParams.has("cursor")) return Response.json({
          items: Array.from({ length: 200 }, (_, i) => image(i ? "code" : "fix", i)), nextCursor: "200",
        });
        return Response.json({ items: [image("plan", 200), image("plan", 200)], nextCursor: null });
      }
      return Response.json({ items: [] });
    }
  }
  return Response.json({}, { status: 404 });
};
// Empty tasks off the board contribute to the existing hidden tray.
const older = Array.from({ length: 713 }, (_, i) => ({
  ...tasks.find(task => task.id === "price")!, id: "archive-" + i, board: "hidden" as const,
  doneAt: new Date(NOW_MS - (i + 1) * 86400000).toISOString(),
}));
const common = { tracks: true, project: "flowers", groups: [], manual: [], files, flows: [], tasks: boardTasks, allTasks: [...boardTasks, ...older], drafts: [], now: NOW_MS / 1000, seatRefs: null };
const noop = () => {};
function Room() {
  const [pipelines, change] = useState(() => lanes.map(l => l.pipeline));
  useEffect(() => {
    const refresh = () => change(lanes.map(lane => lane.pipeline));
    changed.addEventListener("change", refresh);
    return () => changed.removeEventListener("change", refresh);
  }, []);
  return <WorkLinksProvider value={{ pipelines: links, tasks: {} }}>
    {phone ? <MobileShell screen="board" title={<MobileBarTitle>{title}</MobileBarTitle>} titleOpens="projects" onOpenSearch={noop}
      dock={<MobileBoardDock tracks project="flowers" onTell={noop} />}>
      <MobileKanban {...common} pipelines={pipelines} attention={[]} projectName={title} onOpenTask={noop} onOpenPipeline={noop} onOpenConversation={noop} onTellOrchestrator={noop} />
    </MobileShell>
      : <div className="flex h-full min-h-0">
        <aside className="flex w-[188px] shrink-0 flex-col border-r border-border bg-sunken">
          <ProjectList summaries={[title, "Облік кави", "Сайт майстерні", "Переклад книги", "Домашній архів"].map((displayName, i) => ({
            displayName, project: i ? "example-" + i : "flowers", liveCount: i ? 0 : files.length, attentionCount: 0,
            conversations: i ? 0 : files.length, smt: NOW_MS / 1000 - i, catalogOnly: false,
          }))} places={new Map()} roots={new Map()} selected="flowers" now={NOW_MS / 1000} fleet={readFleet(files, NOW_MS / 1000, [], pipelines)}
            archived={new Set()} busy={new Set()} crowned={new Set()} loaded catalogFailures={0} creating={false} setCreating={noop} onSelect={noop} />
        </aside>
        <KanbanBoard {...common} pipelines={pipelines} loaded catalogFailures={0} selection={new Set()}
          barTrail={(_, extra) => <>
            <BarPanelToggles project="flowers" tracks orchestrator={{ open: false, onToggle: noop }} />
            <BarMoreMenu rows={close => <>{extra.createRows(close)}{extra.menuRows(close)}</>} />
          </>} />
      </div>}
  </WorkLinksProvider>;
}
createRoot(document.getElementById("root")!).render(<Room />);
