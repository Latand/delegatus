import type { NextRequest } from "next/server";
import { publishLivePOST } from "@/lib/livePrototype/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: NextRequest) { return publishLivePOST(request); }
