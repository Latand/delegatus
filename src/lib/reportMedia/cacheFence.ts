import fs from "node:fs/promises";
import { cacheEntryLocations } from "@/lib/configDir";

/** Capture accepts no historical selector. Apply this fence to both names
 * even if a temp or evidence root would separately admit a stored file. */
export async function reportCacheRoots() {
  const lexical = cacheEntryLocations("report-media");
  const resolved = await Promise.all(lexical.map(async root => {
    try { return await fs.realpath(root); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return root;
      throw error;
    }
  }));
  return [...new Set([...lexical, ...resolved])];
}
