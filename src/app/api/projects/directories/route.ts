import { NextRequest, NextResponse } from "next/server";

import { suggestDirectories, SUGGESTION_LIMIT } from "@/lib/projects/directorySuggestions";
import { suggestionRoots } from "@/lib/projects/suggestionRoots";
import { toLinuxPath, wslContext, wslPickerInfo } from "@/lib/projects/wslEnvironment";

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
 *
 * Under WSL 2 the answer also carries `wsl`: where the Windows drives are
 * mounted, this distribution's name and the drives that are mounted and
 * readable, which the picker shows as its «Windows drives» group. A typed
 * Windows path (`D:\projects\`) completes as its mounted Linux directory; a
 * trailing separator still asks for the folder's children. Off WSL the answer
 * and the query are exactly what they were.
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const context = wslContext();
  const raw = request.nextUrl.searchParams.get("q") ?? "";
  const translated = await toLinuxPath(raw, context);
  const query = translated !== raw && /[\\/]$/.test(raw.trim()) ? `${translated}/` : translated;
  const wsl = wslPickerInfo(context);
  const roots = suggestionRoots();
  return NextResponse.json(
    wsl
      ? { dirs: suggestDirectories(query, roots, SUGGESTION_LIMIT, wsl.drives), wsl }
      : { dirs: suggestDirectories(query, roots) },
    { headers: { "Cache-Control": "no-store" } },
  );
}
