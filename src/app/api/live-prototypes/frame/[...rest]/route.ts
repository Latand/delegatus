import type { NextRequest } from "next/server";
import { liveFrameRefusal } from "@/lib/livePrototype/framePolicy";
import { liveFrameGET } from "@/lib/livePrototype/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: NextRequest) { return liveFrameGET(request); }
export function HEAD(request: NextRequest) { return liveFrameGET(request); }
export function OPTIONS() { return liveFrameRefusal(405); }
