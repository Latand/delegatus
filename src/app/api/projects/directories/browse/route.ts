import { NextRequest, NextResponse } from "next/server";

import { browseDirectory, normalizeSuggestionRoots } from "@/lib/projects/directorySuggestions";
import { suggestionRoots } from "@/lib/projects/suggestionRoots";
import { linuxPathFromWindows, wslContext } from "@/lib/projects/windowsPaths";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * One level of the folder window in the create-project form.
 *
 * `dir` is the directory to list; without it, or outside the bound, the answer
 * lists the roots. Under WSL a Windows path (`D:\projects`) names its mounted
 * Linux directory. The bound is `suggestionRoots()`, the same list completion
 * and creation take (issue #1223), so any folder offered here can be created.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const raw = request.nextUrl.searchParams.get("dir")?.trim() ?? "";
  const directory = raw ? linuxPathFromWindows(raw, wslContext()) : null;
  const roots = suggestionRoots();
  return NextResponse.json(
    { roots: normalizeSuggestionRoots(roots), ...browseDirectory(directory, roots) },
    { headers: { "Cache-Control": "no-store" } },
  );
}
