import { NextRequest, NextResponse } from "next/server";

import { suggestDirectories } from "@/lib/projects/directorySuggestions";
import { suggestionRoots } from "@/lib/projects/suggestionRoots";
import { linuxPathFromWindows, wslContext } from "@/lib/projects/windowsPaths";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Directory suggestions for the create-project form (issue #1223).
 *
 * The rail's picker filters a list it is handed, and a project that does not
 * exist yet is exactly what no such list carries — so the list comes from
 * here, from the filesystem, bounded to the directories where the viewer's
 * projects already live. `q` is what the operator has typed so far: a path
 * completes inside those roots, anything else filters what they hold.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  /* Under WSL a typed Windows path (`D:\projects\`) completes as its mounted
     Linux directory; a trailing separator still asks for the folder's children. */
  const raw = request.nextUrl.searchParams.get("q") ?? "";
  const translated = linuxPathFromWindows(raw, wslContext());
  const query = translated !== raw && /[\\/]$/.test(raw.trim()) ? `${translated}/` : translated;
  return NextResponse.json(
    { dirs: suggestDirectories(query, suggestionRoots()) },
    { headers: { "Cache-Control": "no-store" } },
  );
}
