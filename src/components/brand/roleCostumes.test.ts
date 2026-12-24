import { describe, expect, test } from "bun:test";
import sharp from "sharp";

import { FRAME_ROLES } from "@/lib/roleFrames";
import { ROLE_IDS } from "@/lib/roles/types";

import { costumeSvg } from "./roleCostumes";

/*
 * The costumes of docs/design/role-avatars.md (round 2, §9) and the agent with
 * no role in sunglasses and a tuxedo: each the shipped
 * mark with its own layer, every one inside the canvas the keyline needs.
 */

describe("role costumes", () => {
  test("every id in ROLE_IDS and the agent with no role resolves to a drawing", () => {
    expect([...FRAME_ROLES]).toEqual([...ROLE_IDS, "neutral"]);
    const drawings = FRAME_ROLES.map(role => costumeSvg(role));
    /* Legatus wears its own drawing now (slice 14a): no two roles share one. */
    expect(new Set(drawings).size).toBe(FRAME_ROLES.length);
    for (const svg of drawings) {
      expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">')).toBe(true);
      expect(svg.endsWith("</svg>")).toBe(true);
      /* The shipped mark's red body and the pale keyline round the silhouette. */
      expect(svg).toContain('fill="#E0392B" d="M32 7C18 7');
      expect(svg).toContain('<g filter="url(#k)">');
    }
  });

  test("the twelve approved role costumes and the neutral drawing stay distinct", () => {
    const approved = ROLE_IDS.filter((role) => role !== "curator" && role !== "legatus");
    expect(approved).toHaveLength(12);
    expect(new Set([...approved, "neutral"].map((role) => costumeSvg(role))).size).toBe(13);
  });

  test("curator changes only the cleaner's cap fabric to lime", () => {
    const cleaner = costumeSvg("cleaner");
    const capFills = /fill="#(?:F472B6|DB2777)"/g;
    expect([...cleaner.matchAll(capFills)]).toHaveLength(3);
    expect(costumeSvg("curator")).toBe(cleaner.replaceAll(capFills, 'fill="#84CC16"'));
  });

  test("unknown or future roles wear the neutral costume", () => {
    for (const role of ["future-role", "", "toString", "constructor", "__proto__"]) {
      expect(costumeSvg(role)).toBe(costumeSvg("neutral"));
    }
  });

  test("the agent with no role wears black sunglasses and a tuxedo in place of the clear glasses and the belly", () => {
    const agent = costumeSvg("neutral");
    /* Dark lenses and no pupils. */
    expect(agent).toContain('<g fill="#262B35" stroke="#231B1C" stroke-width="3.6"');
    expect(agent).not.toContain('<circle cx="22" cy="31"');
    /* The cream belly gives way to the jacket, the white shirt front and the bow tie. */
    expect(agent).not.toContain('cx="32" cy="54" rx="15" ry="11"');
    /* The jacket is a charcoal lighter than the ink, outlined in ink, so on the dark theme its body keeps an edge. */
    expect(agent).toContain('fill="#5A6479" d="M4 43.5C');
    expect(agent).toContain('fill="none" stroke="#231B1C" stroke-width="2.6" stroke-linejoin="round" d="M4 43.5C');
    expect(agent).toContain('fill="#FFFFFF" d="M23.5 45.4H40.5L32 61Z"');
    expect(agent).toContain('M25.2 44.2 31 47.2 25.2 50.4Z');
    /* Every costumed role keeps the clear glasses (the reviewer's loupe replaces its right lens). */
    for (const role of ROLE_IDS) expect(costumeSvg(role)).toContain('<g fill="#FBEBDD" stroke="#231B1C" stroke-width="3.6"');
  });

  test("Legatus wears a Roman legate's crested helmet over the mark, covering the hair", async () => {
    const svg = costumeSvg("legatus");
    /* The same character: the red body, the cream belly, the clear glasses with both pupils. */
    expect(svg).toContain('fill="#E0392B" d="M32 7C18 7');
    expect(svg).toContain('cx="32" cy="54" rx="15" ry="11" fill="#F7DCC6"');
    expect(svg).toContain('<circle cx="22" cy="31" r="2.3"');
    expect(svg).toContain('<circle cx="42" cy="31" r="2.3"');
    /* One costume layer over a hidden head of hair: neither the swept hair nor its trimmed copy is drawn. */
    expect(svg).not.toContain('fill="#7B6D68"');
    /* Read the pixels at the 64 grid. */
    const scale = 4;
    const { data, info } = await sharp(Buffer.from(costumeSvg("legatus", "dark")), { density: 72 * scale }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const at = (x: number, y: number) => {
      const index = (Math.round(y * scale) * info.width + Math.round(x * scale)) * info.channels;
      return [data[index]!, data[index + 1]!, data[index + 2]!, data[index + 3]!];
    };
    const near = (pixel: number[], hex: string) => {
      const target = [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16));
      return pixel[3]! > 240 && target.every((value, channel) => Math.abs(value - pixel[channel]!) <= 6);
    };
    /* A steel bowl across the whole brow, down to the glasses. */
    for (const x of [16, 24, 32, 40, 48]) expect(near(at(x, 20), "#C3CDD9")).toBe(true);
    /* The cheek guards show below the glasses on both sides, and no steel stands beside the lenses. */
    expect(near(at(15.5, 42), "#C3CDD9")).toBe(true);
    expect(near(at(48.5, 42), "#C3CDD9")).toBe(true);
    for (let y = 28.5; y <= 32; y += 0.25) for (const x of [9, 10, 10.8, 53.2, 54, 55]) expect(near(at(x, y), "#C3CDD9")).toBe(false);
    /* The crest arches over the bowl from temple to temple, the same on both sides. */
    for (const [x, y] of [[28, 8], [36, 8], [15, 13], [49, 13], [8.4, 19.4], [55.6, 19.4]] as const) expect(near(at(x, y), "#DC2626")).toBe(true);
    /* It is a rounded arch, not a flat lid: the canvas is clear above its shoulders on both sides. */
    for (const [x, y] of [[10, 5], [54, 5], [5, 10], [59, 10]] as const) expect(at(x, y)[3]).toBe(0);
    /* No gold anywhere, so nothing repeats the merger's badge or reads as a goggle strap. */
    for (let y = 2; y <= 62; y += 0.5) for (let x = 3; x <= 61; x += 0.5) expect(near(at(x, y), "#F2B530") || near(at(x, y), "#FBBF24")).toBe(false);
  });

  test("Legatus's silhouette is an arch that widens down to the temples past the head, where the merger's cap is widest at its flat top", async () => {
    const scale = 8;
    /* How wide the outline is at one height of the 64 grid. */
    const outline = async (role: string) => {
      const { data, info } = await sharp(Buffer.from(costumeSvg(role, "dark")), { density: 72 * scale }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      return (y: number) => {
        const row = Array.from({ length: info.width }, (_, x) => data[(y * scale * info.width + x) * info.channels + 3]! > 127);
        return (row.lastIndexOf(true) + 1 - row.indexOf(true)) / scale;
      };
    };
    const [legatus, merger] = [await outline("legatus"), await outline("merger")];
    /* From the top of the hat to the temples: the arch grows by a third of the canvas, the cap narrows. */
    expect(legatus(20) - legatus(4)).toBeGreaterThan(20);
    expect(merger(15) - merger(6)).toBeLessThan(0);
    /* The crest stands out past the head at the glasses, at least a pixel a side at 18 px; the cap stays inside it. */
    expect(legatus(20) - legatus(31)).toBeGreaterThan(2 * (64 / 18));
    expect(merger(6) - merger(31)).toBeLessThan(0);
  });

  test("Legatus's crest keeps a 3:1 edge against the dark card", () => {
    const luminance = (hex: string) => [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16) / 255)
      .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
      .reduce((sum, value, channel) => sum + value * [0.2126, 0.7152, 0.0722][channel]!, 0);
    const crest = costumeSvg("legatus", "dark").match(/<path d="M5\.2 22[^"]*" fill="(#[0-9A-F]{6})"/)![1]!;
    /* `--surface-card` of the dark theme (src/styles/tokens.css). */
    expect((luminance(crest) + 0.05) / (luminance("#191b23") + 0.05)).toBeGreaterThanOrEqual(3);
  });

  test("all ink sits inside x 3–61, y 2–62 of the 64 grid, so the keyline never meets the edge", async () => {
    const scale = 8;
    for (const role of FRAME_ROLES) {
      const bare = costumeSvg(role).replace('<g filter="url(#k)">', "<g>");
      const { data, info } = await sharp(Buffer.from(bare), { density: 72 * scale }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
      for (let y = 0; y < info.height; y += 1) for (let x = 0; x < info.width; x += 1) {
        if (data[(y * info.width + x) * info.channels + 3]! < 32) continue;
        left = Math.min(left, x); right = Math.max(right, x + 1); top = Math.min(top, y); bottom = Math.max(bottom, y + 1);
      }
      const box = { role, left: left / scale, top: top / scale, right: right / scale, bottom: bottom / scale };
      expect(info.width).toBe(64 * scale);
      expect(box.left).toBeGreaterThanOrEqual(3);
      expect(box.top).toBeGreaterThanOrEqual(2);
      expect(box.right).toBeLessThanOrEqual(61);
      expect(box.bottom).toBeLessThanOrEqual(62);
    }
  });

  test("the dark drawing is the light one without the keyline filter", () => {
    for (const role of FRAME_ROLES) {
      const light = costumeSvg(role);
      const dark = costumeSvg(role, "dark");
      expect(light).toBe(costumeSvg(role, "light"));
      expect(dark).not.toContain("<filter");
      expect(dark).not.toContain("feMorphology");
      expect(dark).not.toContain("url(#k)");
      expect(dark).toBe(light.replace(/<filter id="k".*?<\/filter>/, "").replace(' filter="url(#k)"', ""));
    }
  });

  test("the keyline is a ring in the light drawing and absent from the dark one", async () => {
    /* One pixel row out from the body's left edge at mid height: the ring is pale and opaque there, the dark drawing is clear. */
    const probe = async (svg: string) => {
      const { data, info } = await sharp(Buffer.from(svg), { density: 72 * 8 }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      return data[(Math.round(36 * 8) * info.width + Math.round(9.4 * 8)) * info.channels + 3]!;
    };
    expect(await probe(costumeSvg("builder"))).toBeGreaterThan(60);
    expect(await probe(costumeSvg("builder", "dark"))).toBe(0);
  });
});
