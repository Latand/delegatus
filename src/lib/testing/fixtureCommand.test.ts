import { expect, test } from "bun:test";
import { captureProcessIdentity, processIdentityStatus, type ProcessIdentity } from "@/lib/processIdentity";
import { fixtureCommand } from "./fixtureCommand";

test("fixture commands drain both pipes before reporting a child failure", async () => {
  const result = await fixtureCommand(["-e", 'console.log("done"); console.error("refused"); process.exitCode = 1'], process.env, 10_000);
  expect(result).toEqual({ code: 1, stdout: "done\n", stderr: "refused\n" });
}, 15_000);

test("a timeout reaps the command while an independent peer can still finish", async () => {
  const script = 'console.log(process.pid); await Bun.stdin.text(); console.log("released")';
  let release!: (message: string) => void;
  let ready!: () => void;
  const started = new Promise<void>(resolve => { ready = resolve; });
  const peer = fixtureCommand(["-e", script], process.env, 30_000, (output, send) => {
    if (output.includes("\n")) { release = send; ready(); }
  });
  let owned: ProcessIdentity | undefined;
  try {
    await Promise.race([started, peer.then(() => { throw new Error("peer ended before release"); })]);
    const blocked = fixtureCommand(["-e", script], process.env, 10_000, (output, _send, reset) => {
      if (!output.includes("\n")) return;
      owned = captureProcessIdentity(Number(output.trim()));
      reset(50);
    });
    await expect(blocked).rejects.toThrow("fixture command timed out");
    expect(owned).toBeDefined();
    expect(processIdentityStatus(owned!)).toBe("dead");
  } finally {
    release?.("finish");
    const result = await peer;
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toEndWith("released\n");
  }
}, 40_000);
