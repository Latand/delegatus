import { afterEach, expect, test } from "bun:test";
import { NextRequest } from "next/server";
import { POST } from "./route";

const prior = { token: process.env.LLV_TOKEN, hosts: process.env.DELEGATUS_ALLOWED_HOSTS };
afterEach(() => {
  if (prior.token === undefined) delete process.env.LLV_TOKEN; else process.env.LLV_TOKEN = prior.token;
  if (prior.hosts === undefined) delete process.env.DELEGATUS_ALLOWED_HOSTS; else process.env.DELEGATUS_ALLOWED_HOSTS = prior.hosts;
});

test("memory hook rejects a mismatched Origin before reading its body and allows same-origin and headerless hooks", async () => {
  process.env.LLV_TOKEN = "fixture";
  process.env.DELEGATUS_ALLOWED_HOSTS = "hook-a.example.test hook-b.example.test";
  const make = (origin?: string) => new NextRequest("https://hook-b.example.test/api/memory/inject", {
    method: "POST", headers: { host: "hook-b.example.test", ...(origin ? { origin } : {}) }, body: "{}",
  });
  expect((await POST(make("https://hook-a.example.test"))).status).toBe(403);
  expect((await POST(make("https://hook-b.example.test"))).status).toBe(200);
  expect((await POST(make())).status).toBe(200);
});
