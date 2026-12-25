import { describe, expect, test } from "bun:test";

import type { ActivityResponse } from "@/lib/activity/report";
import { translate, type TFunction } from "@/lib/i18n";

import { agentHours, browserZone, clockText, columnHours, dateTimeText, hoursText, nothingRead, orMore } from "./format";
import { brief } from "./tokenParts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const t: TFunction = (key, params) => translate("en", key, params);
const tUk: TFunction = (key, params) => translate("uk", key, params);

describe("agent time is an estimate and is printed as one", () => {
  test("to five minutes below ten hours and to an hour above", () => {
    expect(agentHours(2 * MIN, false, "en", t)).toBeNull();
    expect(agentHours(33 * MIN, false, "en", t)).toBe("35 m");
    expect(agentHours(58 * MIN, false, "en", t)).toBe("1 h");
    expect(agentHours(75 * MIN, false, "en", t)).toBe("1\u00a0h 15\u00a0m");
    expect(agentHours(3 * HOUR + 33 * MIN, false, "uk", tUk)).toBe("3\u00a0год 35\u00a0хв");
    expect(agentHours(9 * HOUR + 59 * MIN, false, "en", t)).toBe("10 h");
    expect(agentHours(54 * HOUR + 40 * MIN, false, "en", t)).toBe("55 h");
  });

  test("a lower bound never claims more than was read", () => {
    for (const [minutes, row, column] of [[4, null, ""], [29, "25 m", ""], [58, "55 m", "0.5+"], [75, "1\u00a0h 15\u00a0m", "1+"], [599, "9\u00a0h 55\u00a0m", "9.5+"], [54 * 60 + 40, "54 h", "54+"]] as const) {
      expect(agentHours(minutes * MIN, true, "en", t)).toBe(row);
      expect(columnHours(minutes * MIN, true, "en")).toBe(column);
    }
    expect(columnHours(75 * MIN, false, "en")).toBe("1.5");
    expect(columnHours(14 * MIN, false, "en")).toBe("");
    /* Tokens are cut to two digits the same way. */
    expect(brief(66_600_010, "en", true)).toBe("66M");
    expect(brief(66_600_010, "en")).toBe("67M");
  });

  test("a lower bound carries its plus straight after the last digit, whatever the unit", () => {
    expect(orMore("33 h", true)).toBe("33+ h");
    expect(orMore("1\u00a0h 15\u00a0m", true)).toBe("1\u00a0h 15+\u00a0m");
    expect(orMore("27,5 год", true)).toBe("27,5+ год");
    expect(orMore("2.1bn", true)).toBe("2.1+bn");
    expect(orMore("2,1 млрд", true)).toBe("2,1+ млрд");
    expect(orMore("1 792 год", true)).toBe("1 792+ год");
    expect(orMore("33 h", false)).toBe("33 h");
  });

  test("reported hours use the locale's decimal mark", () => {
    expect(hoursText(27.5, "en", t)).toBe("27.5 h");
    expect(hoursText(27.5, "uk", tUk)).toBe("27,5 год");
  });
});

describe("a period of which nothing was read", () => {
  const window = { start: Date.parse("2026-09-18T00:00:00Z"), end: Date.parse("2026-09-25T00:00:00Z"), now: Date.parse("2026-09-24T12:00:00Z") };
  const readFor = window.now - window.start;
  const response = (humanMs: number, requests: number, unread: number[]): ActivityResponse => ({
    range: { key: "7d", ...window },
    totals: { humanMs, requests },
    coverage: { hosts: unread.map((ms, index) => ({ host: `host-${index}`, unread: ms ? [{ start: window.start, end: window.start + ms }] : [] })) },
  }) as unknown as ActivityResponse;

  test("every host unread for the whole range and nothing counted", () => {
    expect(nothingRead(response(0, 0, [readFor, readFor]))).toBe(true);
  });

  test("a request counted, or one host read for a day, is something", () => {
    expect(nothingRead(response(40 * MIN, 3, [readFor]))).toBe(false);
    expect(nothingRead(response(0, 0, [readFor, readFor - 24 * HOUR]))).toBe(false);
    expect(nothingRead(response(0, 0, [readFor, 0]))).toBe(false);
  });
});

describe("a card prints its times without building a formatter each time (2026-10-16)", () => {
  const AT = Date.UTC(2026, 9, 16, 12, 5);
  /* Counts the formatters built while `run` goes, by wrapping the constructor the way the page's own calls reach it. */
  const built = (run: () => void): number => {
    const Real = Intl.DateTimeFormat;
    let count = 0;
    /* A proxy counts a call with `new` and one without, which is how the zone is asked for. */
    Intl.DateTimeFormat = new Proxy(Real, {
      apply(target, thisArg, args) { count += 1; return Reflect.apply(target, thisArg, args); },
      construct(target, args, newTarget) { count += 1; return Reflect.construct(target, args, newTarget); },
    });
    try { run(); } finally { Intl.DateTimeFormat = Real; }
    return count;
  };

  test("the first print of a shape builds one formatter and the next hundred build none, with the same words", () => {
    const first = built(() => { expect(clockText(AT, "en", "Pacific/Kiritimati")).toBe("02:05"); });
    expect(first).toBe(1);
    const again = built(() => { for (let index = 0; index < 100; index += 1) expect(clockText(AT, "en", "Pacific/Kiritimati")).toBe("02:05"); });
    expect(again).toBe(0);
  });

  test("another zone, another locale and another shape are their own formatters and print their own words", () => {
    expect(clockText(AT, "en", "UTC")).toBe("12:05");
    expect(clockText(AT, "en", "Asia/Tokyo")).toBe("21:05");
    expect(dateTimeText(AT, "en", "UTC")).toBe("16 Oct, 12:05");
    expect(dateTimeText(AT, "uk", "UTC")).not.toBe(dateTimeText(AT, "en", "UTC"));
    expect(dateTimeText(AT, "uk", "UTC")).toContain("12:05");
  });

  test("the browser's zone is asked for once in half a minute, whatever time earlier files left in its cache", () => {
    const realNow = Date.now;
    /* Past anything an earlier file in this process could have read at, so a cached read is always stale at the start. */
    let now = realNow() + 10 * 365 * 24 * 60 * 60 * 1000;
    Date.now = () => now;
    try {
      const first = built(() => { browserZone(); });
      const second = built(() => { now += 29_000; browserZone(); });
      const third = built(() => { now += 2_000; browserZone(); });
      expect([second, third]).toEqual([0, 1]);
      expect(first).toBeLessThanOrEqual(1);
      expect(browserZone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
    } finally { Date.now = realNow; }
  });

  test("a clock that went back past the last read is asked again, not served the old zone until it catches up", () => {
    const realNow = Date.now;
    let now = realNow() + 20 * 365 * 24 * 60 * 60 * 1000;
    Date.now = () => now;
    try {
      built(() => { browserZone(); });
      expect(built(() => { now += 5_000; browserZone(); })).toBe(0);
      expect(built(() => { now -= 3_600_000; browserZone(); })).toBe(1);
      expect(built(() => { now += 5_000; browserZone(); })).toBe(0);
    } finally { Date.now = realNow; }
  });
});
