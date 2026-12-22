import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { spawnCapabilityDigest } from "@/lib/agent/callerClaims";
import { agentRegistry } from "@/lib/agent/registry";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import type { NextRequest } from "next/server";

// Native task notifications never enter Viewer delivery. Admit each new
// invocation here, including tools in a turn that survived an interrupt.
export async function POST(request: NextRequest) {
  const rejection = rejectCrossOrigin(request);
  if (rejection) return rejection;
  const capability = request.headers.get(VIEWER_SPAWN_CAPABILITY_HEADER);
  if (!capability || !/^[\w-]{43}$/.test(capability)) return Response.json({ admitted: false }, { status: 403 });
  const digest = spawnCapabilityDigest(capability);
  const registry = agentRegistry();
  const id = registry.conversationIdForSpawnCapabilityDigest(digest);
  if (!id) return Response.json({ admitted: false }, { status: 403 });
  const error = registry.executionRefusal(id, digest);
  return error ? Response.json({ admitted: false, error }, { status: 409 }) : Response.json({ admitted: true });
}
