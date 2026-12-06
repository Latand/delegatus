import { describe, expect, test } from "bun:test";

import { translate } from "@/lib/i18n/core";

import { parseSeatRecoveryAlarmView, parseSeatUnconfirmedMessages, seatRecoveryAlarmCardText, seatRecoveryAlarmCopy, seatRecoveryAlarmTime, type SeatRecoveryAlarmView, type SeatUnconfirmedMessage } from "./seatRecoveryAlarm";

const NOW = Date.parse("2026-12-05T10:00:00.000Z");
const base: SeatRecoveryAlarmView = {
  kind: "unfinished-session", role: "orchestrator", projectName: "Atlas", conversationId: "conversation_fixture", seatEpoch: 4,
  since: "2026-12-05T08:14:00.000Z", lastUnresponsiveAt: null, recovered: false, unconfirmed: null, waiting: 2, nextAttemptAt: null,
};
const uk = (view: SeatRecoveryAlarmView) => seatRecoveryAlarmCopy(view, (key, params) => translate("uk", key, params), "uk", NOW, "UTC");
const en = (view: SeatRecoveryAlarmView) => seatRecoveryAlarmCopy(view, (key, params) => translate("en", key, params), "en", NOW, "UTC");

describe("the alarm's words", () => {
  test("an unfinished previous session names the role, project, first-loss time and what waits", () => {
    expect(uk(base)).toEqual({
      title: "Оркестратор проєкту «Atlas» не відповідає з 08:14.", timeLine: null,
      lines: ["Попередній сеанс не завершився, тому новий не запущено.", "У черзі 2 повідомлення, збережені без змін. Повторно вони не надсилаються."],
      action: { kind: "replace", label: "Замінити оркестратора", hint: "Відкрити форму заміни. Нічого не зміниться, доки ви не підтвердите." },
    });
    expect(en({ ...base, role: "legatus", projectName: "" })).toMatchObject({
      title: "Legatus has not responded since 08:14.",
      lines: ["The previous session did not finish, so a new one has not been started.", "2 messages are waiting, kept unchanged. They are not sent again."],
      action: { kind: "replace", label: "Replace Legatus" },
    });
  });

  test("a failed replacement promises a retry only when one is recorded", () => {
    const failed = { ...base, kind: "replacement-failed" as const };
    expect(uk(failed).lines).toEqual(["Новий сеанс не вдалося запустити.", "У черзі 2 повідомлення, збережені без змін. Повторно вони не надсилаються."]);
    expect(uk({ ...failed, nextAttemptAt: "2026-12-05T08:25:00.000Z" }).lines[1]).toBe("Наступна автоматична спроба о 08:25.");
  });

  test("an empty or unreadable queue is stated as such and never as waiting messages", () => {
    expect(uk({ ...base, waiting: 0 }).lines.at(-1)).toBe("У черзі повідомлень немає.");
    expect(uk({ ...base, waiting: null }).lines.at(-1)).toBe("Чергу повідомлень не вдалося прочитати.");
    expect(en({ ...base, waiting: 1 }).lines.at(-1)).toBe("1 message is waiting, kept unchanged. It is not sent again.");
  });

  test.each([
    [1, "1 повідомлення без підтвердження доставки. Повторно воно не надсилається."],
    [2, "2 повідомлення без підтвердження доставки. Повторно вони не надсилаються."],
    [5, "5 повідомлень без підтвердження доставки. Повторно вони не надсилаються."],
    [21, "21 повідомлення без підтвердження доставки. Повторно воно не надсилається."],
    [22, "22 повідомлення без підтвердження доставки. Повторно вони не надсилаються."],
    [25, "25 повідомлень без підтвердження доставки. Повторно вони не надсилаються."],
  ])("the true count %i is pluralised in Ukrainian", (count, line) => {
    const recovered: SeatRecoveryAlarmView = { ...base, kind: "unconfirmed-messages", recovered: true, unconfirmed: count, waiting: null, lastUnresponsiveAt: "2026-12-05T09:40:00.000Z" };
    expect(uk(recovered).lines[0]).toBe(line);
  });

  test("a recovered session shows the last silent time and a review action, and says nothing of a retry", () => {
    const recovered: SeatRecoveryAlarmView = { ...base, kind: "unconfirmed-messages", role: "legatus", projectName: "", recovered: true, unconfirmed: 3, waiting: null, lastUnresponsiveAt: "2026-12-05T09:40:00.000Z" };
    expect(uk(recovered)).toEqual({
      title: "Легат знову відповідає.", timeLine: "Востаннє сеанс не відповідав о 09:40.",
      lines: ["3 повідомлення без підтвердження доставки. Повторно вони не надсилаються.", "Востаннє сеанс не відповідав о 09:40."],
      action: { kind: "review", label: "Переглянути повідомлення", hint: "Показати повідомлення без підтвердження доставки. Нічого не надсилається повторно." },
    });
    expect(en(recovered).title).toBe("Legatus responds again.");
  });

  test("an unconfirmed block without a confirmed recovery claims neither recovery nor an unresponsive time", () => {
    const view: SeatRecoveryAlarmView = { ...base, kind: "unconfirmed-messages", unconfirmed: 1, waiting: null, recovered: false };
    expect(uk(view).title).toBe("Оркестратор проєкту «Atlas»: для частини повідомлень немає підтвердження доставки.");
    expect(uk(view).lines).toEqual(["1 повідомлення без підтвердження доставки. Повторно воно не надсилається.", "Помічено о 08:14."]);
    expect(uk({ ...view, unconfirmed: null }).lines[0]).toContain("не вдалося прочитати");
  });

  test("the board card carries the same title with no count that would change between checks", () => {
    const card = (view: SeatRecoveryAlarmView, locale: "uk" | "en") => seatRecoveryAlarmCardText(view, (key, params) => translate(locale, key, params), locale, NOW, "UTC");
    expect(card({ ...base, waiting: 9 }, "uk")).toBe(
      "Оркестратор проєкту «Atlas» не відповідає з 08:14.\nПопередній сеанс не завершився, тому новий не запущено. Кнопка «Замінити оркестратора» в блоці «Оркестратор» на дошці проєкту відкриває форму заміни.");
    expect(card({ ...base, kind: "replacement-failed" }, "en")).toBe(
      "The orchestrator of project “Atlas” has not responded since 08:14.\nA new session could not be started. The “Replace the orchestrator” button in the “Orchestrator” block on the project’s board opens the replacement form.");
    /* The review button now lists the messages, and the card says so. */
    expect(card({ ...base, kind: "unconfirmed-messages", recovered: true, unconfirmed: 3, waiting: null, lastUnresponsiveAt: "2026-12-05T09:40:00.000Z" }, "uk")).toBe(
      "Оркестратор проєкту «Atlas» знову відповідає.\nВостаннє сеанс не відповідав о 09:40. Кнопка «Переглянути повідомлення» в блоці «Оркестратор» на дошці проєкту показує повідомлення без підтвердження.");
  });

  test.each([
    [1, "Ще 1 повідомлення враховано, але вже не збережено, тому його не показано.", "Ще 1 старіше повідомлення збережено, але тут його не показано."],
    [3, "Ще 3 повідомлення враховано, але вже не збережено, тому їх не показано.", "Ще 3 старіші повідомлення збережено, але тут їх не показано."],
    [5, "Ще 5 повідомлень враховано, але вже не збережено, тому їх не показано.", "Ще 5 старіших повідомлень збережено, але тут їх не показано."],
  ])("the review's rest %i is pluralised in Ukrainian, gone and unlisted apart", (count, notKept, notListed) => {
    expect(translate("uk", "seatAlarm.list.notKept", { count })).toBe(notKept);
    expect(translate("uk", "seatAlarm.list.notListed", { count })).toBe(notListed);
  });

  test("the English rest names a kept-but-unlisted message apart from one no longer kept", () => {
    expect(translate("en", "seatAlarm.list.notListed", { count: 1 })).toBe("1 older message is kept but not listed here.");
    expect(translate("en", "seatAlarm.list.notListed", { count: 2 })).toBe("2 older messages are kept but not listed here.");
    expect(translate("en", "seatAlarm.list.notKept", { count: 2 })).toBe("2 more messages are counted but no longer kept, so they cannot be shown.");
  });
});

describe("the alarm's time", () => {
  test("is a 24-hour local time today and carries the date on another day", () => {
    expect(seatRecoveryAlarmTime("2026-12-05T08:14:00.000Z", "uk", NOW, "UTC")).toBe("08:14");
    expect(seatRecoveryAlarmTime("2026-12-04T22:14:00.000Z", "uk", NOW, "UTC")).toMatch(/^4 груд\.?, 22:14$/);
    expect(seatRecoveryAlarmTime("2026-12-05T08:14:00.000Z", "uk", NOW, "Europe/Kyiv")).toBe("10:14");
    expect(seatRecoveryAlarmTime("2026-12-04T22:14:00.000Z", "en", NOW, "UTC")).toBe("4 Dec, 22:14");
  });
});

describe("the review's reading", () => {
  const row: SeatUnconfirmedMessage = { operationId: "op_1", admittedAt: "2026-12-05T09:30:00.000Z", sender: { kind: "agent", role: "reviewer", project: "atlas" }, text: "Рев’ю готове.", images: 1, settled: true };
  test("accepts what the route answers and drops a malformed row without failing the rest", () => {
    expect(parseSeatUnconfirmedMessages({ conversationId: "conversation_fixture", seatEpoch: 4, total: 4, notListed: 1, notKept: 1, rows: [row, { ...row, admittedAt: "never" }, null] })).toEqual({
      conversationId: "conversation_fixture", seatEpoch: 4, total: 4, notListed: 1, notKept: 1, rows: [row],
    });
    expect(parseSeatUnconfirmedMessages({ conversationId: "c", seatEpoch: 1, total: "2", notListed: -1, notKept: "1", rows: [{ ...row, sender: { kind: "operator", role: "x" } }] }))
      .toEqual({ conversationId: "c", seatEpoch: 1, total: null, notListed: 0, notKept: 0, rows: [{ ...row, sender: { kind: "operator" } }] });
    for (const broken of [null, [], { conversationId: 1, seatEpoch: 1, rows: [] }, { conversationId: "c", seatEpoch: 1.5, rows: [] }, { conversationId: "c", seatEpoch: 1 }])
      expect(parseSeatUnconfirmedMessages(broken)).toBeNull();
  });
});

describe("the route's reading", () => {
  test("accepts what the server writes and refuses a malformed row", () => {
    expect(parseSeatRecoveryAlarmView({ ...base })).toEqual(base);
    for (const broken of [null, [], { ...base, kind: "other" }, { ...base, since: "yesterday" }, { ...base, role: "member" }, { ...base, seatEpoch: 1.5 }])
      expect(parseSeatRecoveryAlarmView(broken)).toBeUndefined();
    expect(parseSeatRecoveryAlarmView({ ...base, waiting: -1, unconfirmed: "3", nextAttemptAt: "x" })).toMatchObject({ waiting: null, unconfirmed: null, nextAttemptAt: null });
  });
});
