import { NextRequest } from "next/server";
import { POST as cloneControl } from "@/app/api/external-relay/clone-requests/route";
import { agentRegistry } from "@/lib/agent/registry";
import { spawnCapabilityDigest } from "@/lib/agent/callerClaims";
import { handleMcpHttpRequest, setMcpHttpDependenciesForTests } from "./http";
import { createProductionViewerMcpService } from "./server";

const viewer = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(input) {
    const request = new NextRequest(input);
    if (request.nextUrl.pathname === "/api/mcp") return handleMcpHttpRequest(request);
    if (request.nextUrl.pathname === "/api/external-relay/clone-requests") return cloneControl(request);
    return new Response(null, { status: 404 });
  },
});
process.env.LLV_VIEWER_CONTROL_URL = viewer.url.origin;
const service = createProductionViewerMcpService(false, false, true);
setMcpHttpDependenciesForTests({
  service: () => service,
  conversationForCapability: capability => agentRegistry().conversationIdForSpawnCapabilityDigest(spawnCapabilityDigest(capability)),
});
console.log(viewer.url.origin);
