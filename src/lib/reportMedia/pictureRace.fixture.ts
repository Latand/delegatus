import { expect, setSystemTime, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import type { BigIntStats, PathLike, StatOptions, Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { keptReportRow, reportMediaRoot } from "./lookup";
import { sideOutcome } from "./mention";

/** Ordered by the written record, regardless of lstat completion order.
 * Inject failures only on this fixture's own files and exact cache targets.
 * The clock on the pre-stat replacement is strictly past any admission.
 * The other swaps change inode, even on coarse timestamp filesystems. */
export async function pictureRaces(directory: string,
  write: (text: string) => Promise<string | ((name: string) => string | undefined | Promise<string | undefined>)>) {
  await fs.mkdir(directory, { recursive: true });
  const bytes = (i: number) => Buffer.from([137,80,78,71,13,10,26,10,i]);
  const address = createHash("sha256").update(bytes(0)).digest("hex") + "-0-fail";
  const paths = [address, "before", "after", "commit"].map(name => path.join(directory, name + ".png"));
  for (const [i, file] of paths.entries()) await fs.writeFile(file, bytes(i));
  const parent = path.join(directory, "parent");
  const ready = path.join(directory, "prepared");
  await fs.mkdir(parent);
  await fs.mkdir(ready);
  paths.push(path.join(parent, "panel.png"));
  await fs.writeFile(paths[4]!, bytes(4));
  await fs.writeFile(path.join(ready, "panel.png"), bytes(5));
  const target = (i: number) => path.join(reportMediaRoot(), createHash("sha256").update(bytes(i)).digest("hex") + ".png");
  const { lstat, rename } = fs;
  const swap = async (file: string) => {
    await fs.writeFile(file + ".next", bytes(99));
    await rename(file + ".next", file);
  };
  const reached = new Set<number>();
  function stat(file: PathLike, options: StatOptions & { bigint: true }): Promise<BigIntStats>;
  function stat(file: PathLike, options?: StatOptions): Promise<Stats>;
  async function stat(file: PathLike, options?: StatOptions): Promise<Stats | BigIntStats> {
    if (options?.bigint) return lstat(file, { bigint: true });
    // The replacement child predates admission. Its own ctime never changes.
    if (file === paths[4] && !reached.has(4)) {
      reached.add(4);
      await rename(parent, parent + "-old");
      await rename(ready, parent);
    }
    if (file === paths[1] && !reached.has(1)) {
      reached.add(1);
      await swap(paths[1]!);
      const later = await lstat(file);
      later.ctimeMs = Number.MAX_VALUE;
      return later;
    }
    const seen = await lstat(file);
    if (file === paths[2] && !reached.has(2)) {
      reached.add(2);
      await swap(paths[2]!);
    }
    return seen;
  }
  const statHook = spyOn(fs, "lstat").mockImplementation(stat);
  const renameHook = spyOn(fs, "rename").mockImplementation(async (from, to) => {
    if (to === target(0) && !reached.has(0)) {
      reached.add(0);
      throw new Error("first copy unavailable");
    }
    if (to === target(3) && !reached.has(3)) {
      reached.add(3);
      await swap(paths[3]!);
    }
    await rename(from, to);
  });
  setSystemTime(new Date("2098-12-14T10:00:00Z"));
  try {
    const result = await write(paths.join(" "));
    expect([...reached].sort()).toEqual([0,1,2,3,4]);
    const outcomes = await Promise.all(paths.map((name, i) => typeof result === "string" ? sideOutcome(result, i) : result(name)));
    expect(outcomes.slice(0, 3)).toEqual(["unavailable-write", "unavailable-changed", "unavailable-changed"]);
    expect(outcomes[4]).toBe("unavailable-changed");
    expect(outcomes[3]).toMatch(/^[a-f0-9]{64}$/);
    for (const file of [...paths.slice(0, 3), paths[4]!]) expect(keptReportRow(file, outcomes[3])).toBeNull();
    expect(await fs.readFile(keptReportRow(paths[3]!, outcomes[3])!.copy)).toEqual(bytes(3));
    expect(await fs.readFile(paths[3]!)).toEqual(bytes(99));
  } finally { setSystemTime(); renameHook.mockRestore(); statHook.mockRestore(); }
}
