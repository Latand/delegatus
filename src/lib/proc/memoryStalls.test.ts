import { expect, test } from "bun:test";

import { readMemoryStalls } from "./memoryStalls";

test("the current PSI window distinguishes idle memory from partial and full stalls", async () => {
  const sample = (some: string, full: string) => readMemoryStalls("linux", async () =>
    `some avg10=${some} avg60=15.00 avg300=22.00 total=4000000\nfull avg10=${full} avg60=0.00 avg300=0.00 total=300000\n`);
  expect(await sample("0.00", "0.00")).toBe(false);
  expect(await sample("9.99", "4.99")).toBe(false);
  expect(await sample("10.00", "0.00")).toBe(true);
  expect(await sample("7.50", "5.00")).toBe(true);
  expect(await readMemoryStalls("linux", async () => "some avg10=0.00\n")).toBe(false);
});

test("missing and invalid PSI leave the decision to available memory", async () => {
  for (const text of ["", "some avg10=1.2.3", "some avg10=101", "some avg60=0.00"]) {
    expect(await readMemoryStalls("linux", async () => text)).toBeUndefined();
  }
  expect(await readMemoryStalls("linux", async () => { throw new Error("unavailable"); })).toBeUndefined();
  let reads = 0;
  expect(await readMemoryStalls("darwin", async () => { reads++; return "some avg10=0.00"; })).toBeUndefined();
  expect(reads).toBe(0);
});
