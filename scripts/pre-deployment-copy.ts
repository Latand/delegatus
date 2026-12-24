#!/usr/bin/env bun
/* The local copy a checkout switch must be preceded by. `deploy-checkout.py`
   runs this while the current release still serves and reads one JSON line:
   `{"copied":true}`, or `{"refused":"<reason>"}` and no switch follows. */
import "../src/lib/state/owner/deployAdapter";

import { DeploymentCopyRefusal, ensureFreshCopies, freshCopyFailure } from "../src/lib/state/durability";
import { stateDir } from "../src/lib/configDir";

const directory = stateDir();
let failure: string | null;
try {
  failure = freshCopyFailure(ensureFreshCopies(directory));
} catch (error) {
  failure = error instanceof Error ? error.message : String(error);
}
process.stdout.write(`${JSON.stringify(failure === null ? { copied: true }
  : { refused: new DeploymentCopyRefusal(failure.replaceAll(directory, "the state directory")).message })}\n`);
