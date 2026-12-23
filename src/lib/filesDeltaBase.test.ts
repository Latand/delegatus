import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { applyFilesDelta, diffFilesBodies, type FilesDelta } from "./filesDelta";
import { DeltaBases, HeldBoard, deltaBaseOfBody, encodeFilesBody, parseDeltaBase, type DeltaBase } from "./filesDeltaBase";

type Json = Record<string, unknown>;

const etagOf = (body: string) => `"${createHash("sha1").update(body).digest("hex")}"`;
const row = (path: string, extra: Json = {}) => ({ path, title: path, ...extra });
const board = (): Json => ({
  files: [row("a"), row("b"), row("c"), row("d")],
  tasks: [{ id: "t1", text: "one" }, { id: "t2", text: "two" }],
  pipelines: [],
  launchRoutes: { "spawn:1": "c1", "spawn:2": "c2" },
  systemHealth: { storage: { writes: { state: "ok" } }, absent: undefined },
  crownedProjects: ["p"],
  omitted: undefined,
  at: new Date(0),
  count: Number.NaN,
});
const changed = (edit: (value: Json) => void): Json => { const value = board(); edit(value); return value; };

/** Boards a revision can lead to, each reachable from every other one. */
const BOARDS: Record<string, Json> = {
  same: board(),
  "one row": changed(value => { (value.files as Json[])[2] = row("c", { mtime: 5 }); }),
  "moved, inserted and removed rows": changed(value => { value.files = [row("d", { mtime: 9 }), row("new"), row("a"), row("b")]; }),
  "reversed rows": changed(value => { (value.files as Json[]).reverse(); }),
  "no rows": changed(value => { value.files = []; }),
  "duplicate row keys": changed(value => { value.tasks = [{ id: "t1", text: "one" }, { id: "t1", text: "again" }]; }),
  "a row without its key": changed(value => { value.tasks = [{ text: "one" }, null]; }),
  "rows that are no list": changed(value => { value.tasks = { t1: "one" }; }),
  "changed entries": changed(value => { value.launchRoutes = { "spawn:2": "c3", "spawn:3": "c3" }; }),
  "a record that became a list": changed(value => { value.launchRoutes = ["spawn:1"]; }),
  "a removed and an added field": changed(value => { delete value.crownedProjects; value.pipelinesError = "store failed closed"; }),
  "a prototype-named entry": changed(value => { value.launchRoutes = JSON.parse(`{"__proto__":"data"}`); }),
  "keys and text outside ASCII": changed(value => { value.tasks = [{ id: "\u0437\u0430\u0434\u0430\u0447\u0430", text: "\u2028\ud800 \"quoted\"" }]; }),
  empty: {},
};

test("every revision pair gives the body, ETag and delta that a full comparison of both bodies gives", () => {
  for (const [from, previous] of Object.entries(BOARDS)) {
    for (const [to, next] of Object.entries(BOARDS)) {
      const label = `${from} -> ${to}`;
      const base = encodeFilesBody(previous), body = JSON.stringify(next);
      const encoded = encodeFilesBody(next, base.base);
      expect(encoded.body, label).toBe(body);
      expect(encoded.etag, label).toBe(etagOf(body));
      if (base.etag === encoded.etag) { expect(encoded.delta, label).toBeUndefined(); continue; }
      expect(encoded.delta, label).toEqual({ base: base.etag, body: diffFilesBodies(base.body, body, base.etag, encoded.etag) });
      const applied = applyFilesDelta(JSON.parse(base.body) as Json, JSON.parse(encoded.delta!.body) as FilesDelta);
      expect(applied, label).toEqual(JSON.parse(body));
      // A stored base, and one read back from the body itself, answer the same.
      for (const again of [parseDeltaBase(JSON.stringify(base.base))!, deltaBaseOfBody(base.body, base.etag)]) {
        expect(encodeFilesBody(next, again).delta, label).toEqual(encoded.delta);
      }
    }
  }
});

test("a base holds no board content and stays a small part of a large body", () => {
  const files = Array.from({ length: 2000 }, (_, index) => row(`session-${index}`, { text: `private ${index} `.repeat(400) }));
  const { base, body } = encodeFilesBody({ files });
  const stored = JSON.stringify(base);
  expect(stored).not.toContain("private");
  expect(stored.length * 50).toBeLessThan(body.length);
});

test("a stored base that is torn or altered in shape is no base", () => {
  const { base } = encodeFilesBody(board());
  const text = JSON.stringify(base);
  expect(parseDeltaBase(text)).toEqual(base);
  const edit = (change: (value: DeltaBase) => void) => { const value = JSON.parse(text) as DeltaBase; change(value); return JSON.stringify(value); };
  const rows = (value: DeltaBase) => value.fields.find(([field]) => field === "files")![1] as { keys: string[]; digests: string[] };
  for (const torn of [text.slice(0, -5), "", "null", "[]", `"etag"\n{}`,
    edit(value => { value.v = 2 as never; }),
    edit(value => { value.etag = "W/weak"; }),
    edit(value => { rows(value).digests.pop(); }),
    edit(value => { rows(value).digests[0] = "short"; }),
    edit(value => { rows(value).keys[0] = 1 as never; })]) expect(parseDeltaBase(torn), torn.slice(0, 40)).toBeNull();
});

test("kept bases are bounded by scope count and by total bytes, oldest build out first", () => {
  const base = (rows: number) => encodeFilesBody({ files: Array.from({ length: rows }, (_, index) => row(`r${index}`)) }).base;
  const one = Buffer.byteLength(JSON.stringify(base(10)));
  const byCount = new DeltaBases({ scopes: 2, bytes: one * 100 });
  for (const scope of ["a", "b", "a", "c"]) expect(byCount.remember(scope, base(10))).toBeString();
  expect(["a", "b", "c"].filter(scope => byCount.get(scope))).toEqual(["a", "c"]);
  expect(byCount.size()).toEqual({ count: 2, bytes: 2 * one });

  const byBytes = new DeltaBases({ scopes: 100, bytes: 3 * one });
  for (let scope = 0; scope < 20; scope++) {
    byBytes.remember(String(scope), base(10));
    expect(byBytes.size().bytes).toBeLessThanOrEqual(3 * one);
  }
  expect(byBytes.size().count).toBe(3);
  // A base over the limit alone is not kept, and it displaces no other scope.
  expect(byBytes.remember("19", base(1000))).toBeNull();
  expect(byBytes.get("19")).toBeUndefined();
  expect(["17", "18"].every(scope => byBytes.get(scope))).toBe(true);
});

test("a held board equals its body after every revision, and only changed parts are parsed", () => {
  const held = new HeldBoard();
  const hold = (data: Json) => {
    const { base, pieces, body } = encodeFilesBody(data);
    expect(held.hold("scope", base, pieces, Buffer.byteLength(body))).toBe(true);
    expect(JSON.stringify(held.get("scope"))).toBe(body);
    expect(held.bytes()).toBe(Buffer.byteLength(body));
    return held.get("scope")!;
  };
  for (const next of Object.values(BOARDS)) for (const after of Object.values(BOARDS)) { hold(next); hold(after); }

  const before = hold(BOARDS.same!);
  const after = hold(BOARDS["one row"]!);
  expect(held.parsed).toBe(1);
  const rows = (value: Json) => value.files as Json[];
  expect(rows(after)[2]).toMatchObject({ path: "c", mtime: 5 });
  expect(rows(after)[0]).toBe(rows(before)[0]!);
  hold(BOARDS["one row"]!);
  expect(held.parsed).toBe(0);
});

test("a held board is this process's own: neither its source nor a reader can change it", () => {
  const held = new HeldBoard(), source = board();
  const { base, pieces, body } = encodeFilesBody(source);
  held.hold("scope", base, pieces, body.length);
  (source.tasks as Json[])[0]!.text = "changed in the store";
  const value = held.get("scope")! as { tasks: Json[] };
  expect(value.tasks[0]!.text).toBe("one");
  expect(() => { value.tasks[0]!.text = "changed by a reader"; }).toThrow();
  expect(() => { value.tasks.push({}); }).toThrow();
});

test("one board is held, within its byte limit; a larger one leaves nothing stale behind", () => {
  const held = new HeldBoard(1000);
  const { base, pieces } = encodeFilesBody(board());
  expect(held.hold("first", base, pieces, 1000)).toBe(true);
  expect(held.hold("second", base, pieces, 900)).toBe(true);
  expect(held.get("first")).toBeUndefined();
  expect(held.bytes()).toBe(900);
  expect(held.hold("second", base, pieces, 1001)).toBe(false);
  expect(held.get("second")).toBeUndefined();
  expect(held.bytes()).toBe(0);
});
