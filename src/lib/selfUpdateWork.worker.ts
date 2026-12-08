import { answerWorkReads } from "./selfUpdate/workReads";

/* The synchronous registry reads of one Update-dialog observation off the
   Viewer's thread (#2594): answers one JSON line on stdout. */

async function main() {
  const [mode, file, id, generation, now] = process.argv.slice(2);
  if (mode === "deployment-census") {
    const { checkoutWorkEvidence } = await import("./selfUpdate/protectedWorkEvidence");
    const { prepareWorkInventory } = await import("./selfUpdate/protectedWorkInventory");
    return prepareWorkInventory(file, id, generation, Number(now), checkoutWorkEvidence().capture());
  }
  return answerWorkReads();
}

void main().then(result => process.stdout.write(`${JSON.stringify(result)}\n`)).catch(() => { process.exitCode = 1; });
