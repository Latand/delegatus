import { expect, test } from "bun:test";
import os from "node:os";
import path from "node:path";
import { fakeBotToken } from "@/lib/telegram/bot/fakeTransport";
import { TelegramBotError } from "@/lib/telegram/bot/errors";
import { TELEGRAM_POST_FAILURE_DETAIL_MAX, telegramPostFailureDetail, telegramPostFailureReason } from "./telegramPostFailure";

class SessionStorageError extends Error {
  constructor(message: string, readonly code?: string) { super(message); this.name = "SessionStorageError"; }
}

test("the detail keeps the class, a short code and the shape of the message", () => {
  const error = new SessionStorageError("Telegram session storage is unsafe: telegram directory permissions are wider than owner-only", "EPERM");
  expect(telegramPostFailureDetail(error))
    .toBe("SessionStorageError[EPERM]: Telegram session storage is unsafe: telegram directory permissions are wider than owner-only");
  expect(telegramPostFailureDetail(new TypeError("undefined is not an object"))).toBe("TypeError: undefined is not an object");
  expect(telegramPostFailureDetail(new Error(""))).toBe("Error");
  expect(telegramPostFailureDetail("plain refusal")).toBe("string: plain refusal");
  expect(telegramPostFailureDetail(undefined)).toBe("undefined");
});

test("tokens, ids, paths, addresses, links and quoted text never reach the detail", () => {
  const token = fakeBotToken();
  const home = path.join(os.homedir(), "private", "telegram", "bot.sqlite");
  const absolute = ["", "srv", "owner-data", "relay", "links.json"].join("/");
  const windows = ["C:", "Users", "owner", "state.sqlite"].join("\\");
  const email = ["owner", "example.org"].join("@");
  const opaque = "f".repeat(40);
  const message = `send to -1001234567890 by ${token} failed reading ${home}, ${absolute}, ${windows} and ./state/telegram/bot.sqlite`
    + ` for ${email} at https://relay.example.org/api/relay/v1?chat=42 titled "Quarterly plan" «Секретна назва» key ${opaque}`;
  const detail = telegramPostFailureDetail(new SessionStorageError(message, "SQLITE_CANTOPEN"));
  expect(detail.startsWith("SessionStorageError[SQLITE_CANTOPEN]: send to [n] by [token] failed reading ")).toBe(true);
  for (const leaked of ["1001234567890", token, token.split(":")[1]!, "private", "owner-data", "links.json", "Users", "state/telegram",
    email, "relay.example.org", "Quarterly plan", "Секретна назва", opaque, os.homedir()]) {
    expect(detail).not.toContain(leaked);
  }
});

test("paths with segments in any script never reach the detail", () => {
  const absolute = ["", "srv", "Проекти", "дані", "bot.sqlite"].join("/");
  const mixed = ["", "srv", "data", "Звіти", "черга.json"].join("/");
  const relative = ["стан", "телеграм", "бот.sqlite"].join("/");
  const windows = ["D:", "Користувачі", "власник", "стан.sqlite"].join("\\");
  const windowsRelative = ["Робочі", "форми.json"].join("\\");
  const detail = telegramPostFailureDetail(new Error(`ENOENT: no such file ${absolute}, ${mixed}, ${relative}, ${windows} or ${windowsRelative}`));
  expect(detail.startsWith("Error: ENOENT: no such file ")).toBe(true);
  for (const leaked of ["srv", "Проекти", "дані", "bot.sqlite", "Звіти", "черга", "стан", "телеграм", "бот", "Користувачі", "власник", "Робочі", "форми"]) {
    expect(detail).not.toContain(leaked);
  }
});

test("a code or class name that could carry an id or a path is left out", () => {
  expect(telegramPostFailureDetail(Object.assign(new Error("x"), { code: "-1001234567890" }))).toBe("Error: x");
  expect(telegramPostFailureDetail(Object.assign(new Error("x"), { code: "chat1234567" }))).toBe("Error: x");
  expect(telegramPostFailureDetail(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe("Error[ECONNRESET]: x");
  expect(telegramPostFailureDetail(Object.assign(new Error("m"), { name: "Err /srv/data/x" }))).toBe("Error: m");
  expect(telegramPostFailureDetail(Object.assign(new Error("m"), { name: "Chat-1001234567890" }))).toBe("Error: m");
  class Chat1001234567890Error extends Error {}
  expect(telegramPostFailureDetail(new Chat1001234567890Error("m"))).toBe("Error: m");
});

test("a long message is bounded after scrubbing and an unsafe code is left out", () => {
  const detail = telegramPostFailureDetail(new SessionStorageError(`${"word ".repeat(200)}-100987654321`, "code with spaces"));
  expect(detail.length).toBe(TELEGRAM_POST_FAILURE_DETAIL_MAX);
  expect(detail.endsWith("…")).toBe(true);
  expect(detail.startsWith("SessionStorageError: word")).toBe(true);
});

test("the reason is the bot's own code, and anything else is unavailable", () => {
  expect(telegramPostFailureReason(new TelegramBotError("rate_limited", "retry later"))).toBe("rate_limited");
  expect(telegramPostFailureReason(new SessionStorageError("unsafe", "EPERM"))).toBe("unavailable");
  expect(telegramPostFailureReason(Object.assign(new Error("look-alike"), { name: "TelegramBotError", code: "forbidden" }))).toBe("unavailable");
});
