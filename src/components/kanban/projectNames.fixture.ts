import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/*
 * The project list from its source (#37): Codex transcripts in an empty home,
 * read by the production scan and answered as `/api/files` answers them. Run as
 * its own process, because the scanner fixes its roots when it loads:
 *
 *   HOME=<empty home> LLV_STATE_DIR=<empty state> bun src/components/kanban/projectNames.fixture.ts <answer.json>
 */

const home = os.homedir();
if (!process.env.LLV_STATE_DIR || fs.readdirSync(home).length) throw new Error("run this fixture with an empty HOME and its own LLV_STATE_DIR");
const answer = process.argv[2]!;

const documents = path.join(home, "Documents");
const harbor = path.join(home, "work", "studio", "harbor");
const lectures = "Конспекти лекцій з теорії ймовірностей";
const sessions: [cwd: string, prompt: string][] = [
  [path.join(documents, "Мої нотатки"), "Склади список покупок на тиждень"],
  [path.join(documents, "Codex", "2026-07-09", "new-chat"), "Порівняй два тарифи інтернету"],
  [path.join(documents, "Codex", "2026-07-10", "new-chat"), "Переклади лист англійською"],
  [path.join(documents, "Навчання", "Осінній семестр", lectures), "Скороти першу лекцію"],
  [path.join(documents, "Навчання", "Весняний семестр", lectures), "Скороти останню лекцію"],
  [harbor, "Онови залежності"],
  [`${harbor}-search`, "Додай пошук за назвою"],
  [`${harbor}-export`, "Додай експорт у CSV"],
];
for (const [cwd] of sessions) fs.mkdirSync(cwd, { recursive: true });

/* A repository without an origin and its two sibling worktrees, as `git worktree add ../<name>` leaves them. */
fs.mkdirSync(path.join(harbor, ".git"));
fs.writeFileSync(path.join(harbor, ".git", "HEAD"), "ref: refs/heads/main\n");
fs.writeFileSync(path.join(harbor, ".git", "config"), "[core]\n\tbare = false\n");
for (const name of ["harbor-search", "harbor-export"]) {
  const admin = path.join(harbor, ".git", "worktrees", name);
  const marker = path.join(path.dirname(harbor), name, ".git");
  fs.mkdirSync(admin, { recursive: true });
  fs.writeFileSync(path.join(admin, "HEAD"), `ref: refs/heads/${name}\n`);
  fs.writeFileSync(path.join(admin, "commondir"), "../..\n");
  fs.writeFileSync(path.join(admin, "gitdir"), `${marker}\n`);
  fs.writeFileSync(marker, `gitdir: ${admin}\n`);
}

const now = Date.now();
const day = path.join(home, ".codex", "sessions", "2026", "07", "10");
fs.mkdirSync(day, { recursive: true });
sessions.forEach(([cwd, prompt], index) => {
  const id = `019f4e00-0000-7000-8000-${String(index).padStart(12, "0")}`;
  const ended = now - (index + 3) * 3_600_000;
  const timestamp = new Date(ended).toISOString();
  const transcript = path.join(day, `rollout-2026-07-10T10-00-0${index}-${id}.jsonl`);
  fs.writeFileSync(transcript, [
    { timestamp, type: "session_meta", payload: { id, timestamp, cwd, originator: "codex_cli_rs", cli_version: "0.172.0", source: "cli" } },
    { timestamp, type: "turn_context", payload: { cwd, model: "gpt-6.1-sol" } },
    { timestamp, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] } },
    { timestamp, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Готово." }] } },
    { timestamp, type: "event_msg", payload: { type: "task_complete" } },
  ].map((record) => JSON.stringify(record)).join("\n") + "\n");
  fs.utimesSync(transcript, ended / 1_000, ended / 1_000);
});

const { listFilesWithProjectCatalog } = await import("@/lib/scanner");
const { buildFilesResponse } = await import("@/app/api/files/response");
const response = await buildFilesResponse(new Request("http://127.0.0.1/api/files"), {
  listFilesWithProjectCatalog: (project) => listFilesWithProjectCatalog(project, { persist: true, persistIndex: true }),
});
/* The frames show a macOS home instead of this run's scratch directory. */
fs.writeFileSync(answer, (await response.text()).replaceAll(home, "/Users/user"));
process.exit(0);
