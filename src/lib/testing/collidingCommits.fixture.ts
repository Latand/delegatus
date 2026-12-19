import { writeFileSync } from "node:fs";

/** Fixed Git objects whose commit IDs share seven hex digits. */
export async function writeCollidingCommits(
  inputFile: string,
  git: (...args: string[]) => string | Promise<string>,
) {
  const object = (type: string, contents: string) => {
    writeFileSync(inputFile, contents);
    return git("hash-object", "-w", "-t", type, inputFile);
  };
  const tree = await object("tree", "");
  const stamp = "Fixture <> 1700000000 +0000";
  const identity = `author ${stamp}\ncommitter ${stamp}\n\n`;
  const parent = await object("commit", `tree ${tree}\n${identity}base\n`);
  const tip = await object("commit", `tree ${tree}\nparent ${parent}\n${identity}tip 0d846a0d\n`);
  await git("update-ref", "refs/heads/main", tip);
  return { parent, tip };
}
