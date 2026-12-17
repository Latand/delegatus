import { afterEach, expect, test } from "bun:test";

import {
  ANSWER_PAGE,
  ANSWER_PAGES,
  ANSWER_WINDOW_DAYS,
  LATEST_SHOWN,
  LEGATUS_LOG_LIMIT,
  readAnswerLog,
  readIssueReportPolicy,
  readSwitch,
} from "./legatusAutonomyRead";

/*
 * The readers behind «How far Legatus decides alone»: each failed read has its
 * own face and is never drawn as «off» or as «no answers», the answer count is
 * the log walked to its end, and only rows whose author is Legatus are counted.
 * Every form here is synthetic.
 */

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const signal = () => new AbortController().signal;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
function stub(handler: (url: string) => Response | Promise<Response>): string[] {
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => { urls.push(String(input)); return handler(String(input)); }) as typeof fetch;
  return urls;
}

const hex = (index: number) => `pr_${(index + 1).toString(16).padStart(32, "0")}`;
const at = (index: number) => new Date(Date.UTC(2026, 11, 1) - index * 60_000).toISOString();
const row = (index: number, over: Record<string, unknown> = {}) => ({
  id: hex(index), reviewId: hex(index), at: at(index), project: "synthetic-project", taskId: null, subject: `Form ${index}`,
  decidedBy: { kind: "legatus", conversationId: "conversation_synthetic" },
  chosen: [{ questionId: "q1", question: `Question ${index}?`, labels: [`Option ${index}`] }], ...over,
});

/** A log of `total` rows paged the way the server pages it: newest first, `limit` to a page, a cursor in `at/reviewId`. */
function logOf(total: number, make: (index: number) => Record<string, unknown> = row) {
  return (url: string) => {
    const query = new URL(url, "http://localhost").searchParams;
    const limit = Number(query.get("limit"));
    const before = query.get("before");
    const start = before ? Number.parseInt(before.split("/pr_")[1]!, 16) : 0;
    const end = Math.min(total, start + limit);
    const rows = Array.from({ length: end - start }, (_, offset) => make(start + offset));
    return json({ decisions: rows, nextBefore: end < total ? `${rows.at(-1)!.at}/${rows.at(-1)!.id}` : null });
  };
}

test("the switch: an unset or off setting reads off, an on setting reads on, and anything unreadable reads unread", async () => {
  const answer = (body: unknown, status = 200) => { stub(() => json(body, status)); return readSwitch(signal()); };
  expect(await answer({ ok: true, legatus: null })).toBe("off");
  expect(await answer({ ok: true, legatus: { enabled: false } })).toBe("off");
  expect(await answer({ ok: true, legatus: { enabled: true } })).toBe("on");
  /* A setting the reader cannot place is not «off». */
  expect(await answer({ ok: true })).toBe("unread");
  expect(await answer({ ok: true, legatus: { enabled: "yes" } })).toBe("unread");
  expect(await answer({ ok: true, legatus: { enabled: true } }, 500)).toBe("unread");
  stub(() => { throw new Error("network"); });
  expect(await readSwitch(signal())).toBe("unread");
  stub(() => new Response("not json", { status: 200 }));
  expect(await readSwitch(signal())).toBe("unread");
});

test("the issue-report policy: no policy reads off, an enabled one on, a refusal or a failed read unread", async () => {
  const answer = (body: unknown, status = 200) => { stub(() => json(body, status)); return readIssueReportPolicy(signal()); };
  expect(await answer({ policy: null })).toBe("off");
  expect(await answer({ policy: { enabled: false } })).toBe("off");
  expect(await answer({ policy: { enabled: true } })).toBe("on");
  expect(await answer({})).toBe("unread");
  expect(await answer({ error: "operator_only" }, 403)).toBe("unread");
  expect(await answer({ policy: { enabled: true } }, 500)).toBe("unread");
});

test("the answer count walks every page to the log's end, newest first, and keeps only the latest few", async () => {
  const urls = stub(logOf(250));
  const log = await readAnswerLog(signal());
  expect(log).toMatchObject({ state: "read", count: 250, atLeast: false });
  if (log.state !== "read") throw new Error("unreachable");
  expect(log.latest.map((entry) => entry.id)).toEqual([0, 1, 2, 3, 4].map(hex));
  expect(log.latest).toHaveLength(LATEST_SHOWN);
  expect(log.latest[0]).toEqual({ id: hex(0), at: at(0), project: "synthetic-project", question: "Question 0?", choice: "Option 0", more: 0 });
  /* Three pages: the first without a cursor, the next two with the previous page's last row. */
  expect(urls).toHaveLength(3);
  expect(urls[0]).toBe(`/api/legatus/decisions?limit=${ANSWER_PAGE}`);
  expect(urls[1]).toBe(`/api/legatus/decisions?limit=${ANSWER_PAGE}&before=${encodeURIComponent(`${at(99)}/${hex(99)}`)}`);
  expect(urls[2]).toContain(encodeURIComponent(`${at(199)}/${hex(199)}`));
});

test("an empty log is a count of zero, a page that ends exactly full is not another request, and a short log is exact", async () => {
  let urls = stub(logOf(0));
  expect(await readAnswerLog(signal())).toEqual({ state: "read", count: 0, atLeast: false, latest: [] });
  expect(urls).toHaveLength(1);
  urls = stub(logOf(ANSWER_PAGE));
  expect(await readAnswerLog(signal())).toMatchObject({ state: "read", count: ANSWER_PAGE, atLeast: false });
  expect(urls).toHaveLength(1);
});

test("the log's own limit is drawn as a limit: a log at its limit and a walk cut at the page bound both read as «at least», and the walk stops at the pages that limit needs", async () => {
  const urls = stub(logOf(LEGATUS_LOG_LIMIT));
  expect(await readAnswerLog(signal())).toMatchObject({ state: "read", count: LEGATUS_LOG_LIMIT, atLeast: true });
  expect(urls).toHaveLength(ANSWER_PAGES);
  /* A log that never ends (a server that always names another page) stops at the same bound. */
  const endless = stub((url) => {
    const page = logOf(Number.MAX_SAFE_INTEGER)(url);
    return page;
  });
  const bounded = await readAnswerLog(signal());
  expect(endless).toHaveLength(ANSWER_PAGES);
  expect(bounded).toMatchObject({ state: "read", count: ANSWER_PAGES * ANSWER_PAGE, atLeast: true });
});

test("only rows authored by Legatus are counted; an operator or an agent author adds nothing", async () => {
  stub(logOf(10, (index) => row(index, index % 2 ? { decidedBy: { kind: "operator" } } : {})));
  const log = await readAnswerLog(signal());
  expect(log).toMatchObject({ state: "read", count: 5 });
  if (log.state !== "read") throw new Error("unreachable");
  expect(log.latest.map((entry) => entry.id)).toEqual([0, 2, 4, 6, 8].map(hex));
});

test("a form with several questions names the first and counts the rest; a row with none is still an answer under the form's title", async () => {
  stub(logOf(2, (index) => index === 0
    ? row(0, { chosen: [
      { questionId: "q1", question: "First?", labels: ["A", "B"] },
      { questionId: "q2", question: "Second?", labels: ["C"] },
      { questionId: "q3", question: "Third?", labels: ["D"] },
    ] })
    : row(1, { chosen: [], subject: "Only a title" })));
  const log = await readAnswerLog(signal());
  if (log.state !== "read") throw new Error("unreadable");
  expect(log.count).toBe(2);
  expect(log.latest[0]).toMatchObject({ question: "First?", choice: "A, B", more: 2 });
  expect(log.latest[1]).toMatchObject({ question: "Only a title", choice: "", more: 0 });
});

test("the owner's log refused is hidden, and a failed or malformed read is unread, never zero", async () => {
  const urls = stub(() => json({ error: "operator_only" }, 403));
  expect(await readAnswerLog(signal())).toEqual({ state: "hidden" });
  expect(urls).toHaveLength(1);
  stub(() => json({ error: "boom" }, 500));
  expect(await readAnswerLog(signal())).toEqual({ state: "unread" });
  stub(() => json({ decisions: "none", nextBefore: null }));
  expect(await readAnswerLog(signal())).toEqual({ state: "unread" });
  stub(() => json({ decisions: [{ id: 7 }], nextBefore: null }));
  expect(await readAnswerLog(signal())).toEqual({ state: "unread" });
  stub(() => { throw new Error("network"); });
  expect(await readAnswerLog(signal())).toEqual({ state: "unread" });
});

test("a read that fails on a later page is unread as a whole, not the count of the pages before it", async () => {
  const page = logOf(250);
  stub((url) => (url.includes("before=") && url.includes(encodeURIComponent(at(199))) ? json({ error: "boom" }, 500) : page(url)));
  expect(await readAnswerLog(signal())).toEqual({ state: "unread" });
});

test("the window the count states is the log's own retention", () => {
  expect(ANSWER_WINDOW_DAYS).toBe(90);
  expect(LEGATUS_LOG_LIMIT).toBe(2_000);
  expect(ANSWER_PAGES * ANSWER_PAGE).toBe(LEGATUS_LOG_LIMIT);
});
