import { headOf } from "@/lib/selfUpdate/release";
import { shortSha } from "@/lib/selfUpdate/types";

/** The short revision this web process serves, or null when it cannot be
    named. A failing lookup (no git, a refused spawn, a network-less sandbox)
    is a missing revision: presence is still accepted without it. */
export async function resolveServingRevision(
  readHead: (dir: string) => Promise<string | null> = headOf,
  pinned: string | undefined = process.env.LLV_HOT_STATE_RELEASE_REVISION,
): Promise<string | null> {
  try {
    const revision = pinned || await readHead(process.cwd());
    return revision && /^[a-f0-9]{40}$/.test(revision) ? shortSha(revision) : null;
  } catch {
    return null;
  }
}
