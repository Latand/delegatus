import { expect, test } from "bun:test";
import { fs, path, loadPipelines, savePipelines } from "./engine.fixture";
import { isBodyPatch, originalBudgetBody, fixSummary, finalBudgetFixFixture, unsafeSummary } from "./stagePullRequest.fixture";

test("a final fix without a result publishes a fixed status and excludes its private report", async () => {
  const f = await finalBudgetFixFixture();
  try {
    const internal = "/home/" + "private-user/work — Notes outside this fix";
    const lane = await f.finish(internal, 3, "pass", "");
    expect(lane.state).toBe("completed");
    expect(f.body()).toContain("Fix result: Fix stage passed.");
    expect(f.body()).not.toContain(internal);
  } finally { f.close(); }
});


test("a final budget fix refreshes the body of a PR already merged at its head and completes", async () => {
  const f = await finalBudgetFixFixture();
  try {
    const patches = f.calls.filter(isBodyPatch).length;
    f.setPrShape("merged");
    const lane = await f.finish(fixSummary, 3);
    expect(lane.state, lane.stateDetail ?? undefined).toBe("completed");
    expect(lane.delivery?.pullRequestRefusal).toBeUndefined();
    expect(f.body()).toContain("Fix result: Fixed the checks.");
    expect(f.calls.filter(isBodyPatch)).toHaveLength(patches + 1);
  } finally { f.close(); }
});


test("the final budget PR refresh uses REST when GraphQL Projects classic is unavailable", async () => {
  const f = await finalBudgetFixFixture();
  try {
    const summary = 'Verified résumé: "quoted", \\backslash, $value, `code`, {owner}, {repo}, {branch}.';
    const original = "Перевірено résumé & details.\n".repeat(1_000) + originalBudgetBody;
    f.setBody(original);
    const head = await f.git(f.worktree, "rev-parse", "HEAD");
    const p = await f.finish(summary, 3);
    expect(p.state, p.stateDetail ?? undefined).toBe("completed");
    expect(p.cursor).toBeNull();
    expect(f.body()).toBe(`<!-- delegatus:latest-pipeline-result -->\n## Latest pipeline result\n\nHead: \`${head}\`\n\n**Last fix was not re-reviewed: review budget spent.**\n\n`
      + `Fix result: ${summary}\n<!-- /delegatus:latest-pipeline-result -->\n\n${original}`);
    expect(f.calls.filter(isBodyPatch)).toHaveLength(1);
    expect(f.calls.some(args => args[0] === "pr" && args[1] === "edit")).toBe(false);
    expect(f.calls.flat().some(arg => arg.includes(summary))).toBe(false);
  } finally { f.close(); }
});


test.each(["exit", "throw", "unconfirmed"] as const)("a final budget PR body refresh failure is reported on the lane (%s)", async failure => {
  const f = await finalBudgetFixFixture();
  try {
    const exec = f.h.ports.exec;
    f.h.ports.exec = async (...input) => {
      if (input[0] === "gh" && isBodyPatch(input[1])) {
        if (failure === "throw") throw new Error("forge unavailable");
        return { code: failure === "exit" ? 1 : 0, stdout: "", stderr: "forge refused" };
      }
      return exec(...input);
    };
    const p = await f.finish(fixSummary, 3);
    expect(p.state).toBe("needs_decision");
    const error = "the delivery pull request body refresh could not be verified; the stage cannot pass without it";
    expect(p.stateDetail).toContain(error);
    expect(p.runs.find(run => run.stageId === "build")!.attempts.at(-1)!.error).toContain(error);
    expect(p.runs.find(run => run.stageId === "review")!.attempts).toHaveLength(1);
    expect(f.body()).toBe(originalBudgetBody);
  } finally { f.close(); }
});


for (const text of [
  { kind: "path", value: "/home/" + "private-user/work" },
  { kind: "email", value: ["someone", "private.invalid"].join("@") },
  { kind: "credential", value: "ghp_" + "A".repeat(36) },
]) test(`the final budget fix refuses private result text before editing the PR (${text.kind})`, async () => {
  const f = await finalBudgetFixFixture();
  try {
    const p = await f.finish(text.value, 3);
    expect(p.state).toBe("needs_decision");
    expect(p.stateDetail).toContain("privacy");
    expect(p.stateDetail).not.toContain(text.value);
    expect(f.calls.filter(isBodyPatch)).toHaveLength(0);
    expect(f.body()).toBe(originalBudgetBody);
  } finally { f.close(); }
});


test("the final budget PR refresh keeps the repository's publication gate", async () => {
  const f = await finalBudgetFixFixture();
  try {
    const scripts = path.join(f.worktree, "scripts"); fs.mkdirSync(scripts);
    fs.writeFileSync(path.join(scripts, "privacy-publication-gate.ts"), "console.log(\"known_value: 1\"); process.exit(1);\n");
    fs.copyFileSync(path.join(process.cwd(), "scripts/privacy-known-value-fingerprints.json"), path.join(f.worktree, "scripts/privacy-known-value-fingerprints.json"));
    await f.git(f.worktree, "add", "scripts");
    await f.commit();
    const p = await f.finish(fixSummary, 3);
    expect(p.state).toBe("needs_decision");
    expect(p.stateDetail).toContain("repository publication privacy gate");
    expect(f.calls.filter(isBodyPatch)).toHaveLength(0);
    expect(f.body()).toBe(originalBudgetBody);
  } finally { f.close(); }
});


test.each(["body", "title"] as const)("the final budget refresh adopts the matching PR with a missing %s diagnostic", async field => {
  const f = await finalBudgetFixFixture();
  try {
    const exec = f.h.ports.exec;
    f.h.ports.exec = async (...input) => {
      const result = await exec(...input);
      if (input[0] === "gh" && input[1][1] === "view") {
        const row = JSON.parse(result.stdout); delete row[field];
        return { ...result, stdout: JSON.stringify(row) };
      }
      return result;
    };
    const p = await f.finish(fixSummary, 3);
    expect(p.state).toBe("completed");
    expect(p.cursor).toBeNull();
    const error = p.runs.find(run => run.stageId === "build")!.attempts.at(-1)!.error;
    expect(error).toContain("inspection-error");
    expect(error).toContain(`"${field}":"missing"`);
    expect(f.calls.filter(isBodyPatch)).toHaveLength(0);
    expect(f.body()).toBe(originalBudgetBody);
  } finally { f.close(); }
});


for (const missing of ["body", "title"] as const) test.each(["available", "update"] as const)(`the final budget refresh checks %s text before adopting a PR missing ${missing}`, async source => {
  const f = await finalBudgetFixFixture();
  try {
    const exec = f.h.ports.exec;
    f.h.ports.exec = async (...input) => {
      const result = await exec(...input);
      if (input[0] === "gh" && input[1][1] === "view") {
        const row = JSON.parse(result.stdout);
        delete row[missing];
        if (source === "available") row[missing === "body" ? "title" : "body"] = unsafeSummary;
        return { ...result, stdout: JSON.stringify(row) };
      }
      return result;
    };
    const lane = await f.finish(source === "update" ? unsafeSummary : fixSummary, 3);
    expect(lane.cursor?.stageId).toBe("build");
    const attempt = lane.runs[0]!.attempts.at(-1)!;
    expect(attempt.error).toContain("absolute-path");
    expect(attempt.error).not.toContain(unsafeSummary);
    expect(attempt.pullRequestInspection).toBeUndefined();
    expect(f.calls.some(isBodyPatch)).toBe(false);
  } finally { f.close(); }
});


for (const kind of ["pause", "release"] as const) for (const at of ["read", "edit", "verify"] as const) {
  test(`a ${kind} during the final PR body ${at} cannot complete stale settlement`, async () => {
    const f = await finalBudgetFixFixture();
    try {
      const exec = f.h.ports.exec;
      let reads = 0;
      f.h.ports.exec = async (...input) => {
        const result = await exec(...input);
        if (input[0] === "gh") {
          const operation = input[1][1];
          if (operation === "view") reads++;
          if ((at === "read" && reads === 1) || (at === "edit" && isBodyPatch(input[1])) || (at === "verify" && reads === 2)) {
            const p = loadPipelines().find(lane => lane.id === f.id)!;
            if (kind === "pause") { p.state = "paused"; p.pausedState = "running"; }
            else p.delivery!.active = false;
            savePipelines([p]);
          }
        }
        return result;
      };
      const p = await f.finish(fixSummary, 3);
      expect(p.state).not.toBe("completed");
      if (kind === "pause") expect(p.state).toBe("paused");
      else expect(p.delivery!.active).toBe(false);
      if (at === "read") expect(f.body()).toBe(originalBudgetBody);
      expect(p.runs.find(run => run.stageId === "review")!.attempts).toHaveLength(1);
    } finally { f.close(); }
  });
}
