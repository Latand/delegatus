// Restartable API for the board driver. Keep the sessions and tasks on disk
// across starts, and give the scanner an empty, deterministic inventory.
import { NextRequest } from "next/server";
import { GET as files, HEAD } from "@/app/api/files/route";
import { GET as team } from "@/app/api/team/route";
import { GET as workspaces } from "@/app/api/team/workspaces/route";
import { POST } from "@/app/api/tasks/route";
import { PATCH } from "@/app/api/tasks/[id]/route";
import { setFileScanRunnerForTests } from "@/lib/scanner/scanCache";

setFileScanRunnerForTests(async () => ({ files: [], projectCatalog: [{ project: "atlas", conversations: 0, smt: 1 }], complete: true }));
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const req = new NextRequest(request);
    const path = req.nextUrl.pathname;
    if (path === "/api/team") return team(req);
    if (path === "/api/team/workspaces") return workspaces(req);
    if (path === "/api/files") return request.method === "HEAD" ? HEAD(req) : files(req);
    if (path === "/api/tasks" && request.method === "POST") return POST(req);
    if (path.startsWith("/api/tasks/") && request.method === "PATCH") {
      return PATCH(req, { params: Promise.resolve({ id: path.split("/").at(-1)! }) });
    }
    return new Response(null, { status: 404 });
  },
});
process.send?.(server.url.origin);
