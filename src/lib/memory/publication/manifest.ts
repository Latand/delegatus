import { z } from "zod";
import descriptor from "../../../../bin/memory-profile-format.json";
import type { ProfileLanguage } from "../localProfile/contract";

export const publicLicense = z.enum(["CC0-1.0", "CC-BY-4.0", "MIT", "Apache-2.0"]);

export function publicManifest(language: ProfileLanguage, license: z.infer<typeof publicLicense>, published: string) {
  return JSON.stringify({ format: descriptor.format, version: descriptor.version, visibility: "public",
    language, license, published }, null, 2) + "\n";
}

/** Only bytes the public writer can produce qualify for a structural identity collision. */
export function isCanonicalPublicManifest(bytes: string): boolean {
  try {
    const { language, license, published } = JSON.parse(bytes);
    return (language === "en" || language === "uk") && publicLicense.safeParse(license).success &&
      typeof published === "string" && /^\d{4}-(?:0[1-9]|1[0-2])$/u.test(published) &&
      bytes === publicManifest(language, license, published);
  } catch { return false; }
}
