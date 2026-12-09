import { expect, test } from "bun:test";
import path from "node:path";
import { TelegramBotError } from "@/lib/telegram/bot/errors";
import { telegramPostFailureDetail, telegramPostFailureReason } from "./telegramPostFailure";

test("a bot refusal records a fixed diagnostic without copying provider text", () => {
  const localFile = path.join(import.meta.dir, "private", "bot.sqlite");
  const error = new TelegramBotError("forbidden", `Private plan at ${localFile}`);
  const reason = telegramPostFailureReason(error);
  expect(reason).toBe("forbidden");
  expect(telegramPostFailureDetail(reason)).toBe("TelegramBotError[forbidden]: Telegram refused permission to post");
});

test("unknown errors and values get one fixed diagnostic without reading their properties", () => {
  const hostile = new Error();
  const unexpectedRead = () => { throw new Error("property was read"); };
  for (const prop of ["code", "constructor", "name", "message"]) {
    Object.defineProperty(hostile, prop, { get: unexpectedRead });
  }
  const proxy = Proxy.revocable(new Error(), {});
  proxy.revoke();
  for (const value of [hostile, proxy.proxy, new Error("Private title"), "private data", { code: "forbidden" }, null, undefined]) {
    expect(telegramPostFailureReason(value)).toBe("unavailable");
    expect(telegramPostFailureDetail(telegramPostFailureReason(value)))
      .toBe("UnknownError[unavailable]: Telegram post failed unexpectedly");
  }
  expect(telegramPostFailureDetail("toString")).toBe("UnknownError[unavailable]: Telegram post failed unexpectedly");
});
