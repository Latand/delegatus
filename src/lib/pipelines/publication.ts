import type { Pipeline } from "./types";
import type { CommitDestination } from "@/lib/git/stageAttemptGuard";
import { FORGE_PUSH_MINT_MARKER } from "../../../bin/forge-app-token.mjs";
import { publicationFailurePhase, publicationPrivacyRefusal, publicationRemoteRefusalLine } from "./publicationHistory";

const RUNNER_DEADLINE = /^NEW .*<runner error> runner did not finish \(124\)$/;
export const PUBLICATION_MEMORY_DEFERRAL = "publication memory admission deferred before checks started";
export const PUBLICATION_CLOUD_FALLBACK = "pre-push: Cloud unavailable after confirmation; running the same checks locally once";
export const STEP_ADMISSION_EXPIRED = "pre-push: no verdict from local CPU admission";

/** Match the admission helper's terminal diagnostic to its exit status. */
export function admissionExpiryCode(line: string): number | undefined {
  if (line === "gate-slot: publication CPU admission expired before checks started") return 76;
  if (line === "gate-slot: no verdict: legacy heavy-command ownership is unverified; retry after the older gate drains or upgrade its wrapper. This check did not start.") return 75;
  if (/^gate-slot: CPU admission queue lock deadline exceeded after \d+ ms; checks did not start$/.test(line)) return 1;
}

export function decisiveRefusal(line: string, allowFrozenInstall = false): boolean {
  // A comparator that has already matched a failure against the base prints
  // both diagnostics. A later deadline must not turn that evidence into a refusal.
  if ((line.startsWith("PRE-EXISTING ") && line.endsWith("(base: FAIL; head: FAIL; non-blocking note)"))
    || line.startsWith("Base diagnostic ")) return false;
  const member = /^pre-push: ([^;:]{1,60}): failed \(([^)]*)\)/.exec(line);
  const otherCheckFailed = member && !["touched tests", "Linux tests"].includes(member[1]!) && member[2] !== "124"
    && !(allowFrozenInstall && member[1] === "frozen install");
  return line.startsWith("(fail) ") || (line.startsWith("NEW ") && !RUNNER_DEADLINE.test(line)) || !!otherCheckFailed
    || publicationPrivacyRefusal(line)
    || /surviving owned processes:|stop them before pushing again|(?:budget|portable) cleanup failed:|owned test child guardian(?:: surviving owned processes:|: ledger ends with an unfinished line| could not end an owned process)|owned runner guardian exceeded cleanup deadline/.test(line);
}

export function publicationTransportLine(output: string): string | undefined {
  return output.split("\n").map(line => line.trim()).find(line =>
    /^(?:fatal:|error: RPC failed|error: .*transport|remote:.*(?:denied|403))/.test(line)) ?? publicationRemoteRefusalLine(output);
}

/** A phase marker alone cannot erase a later transport or verification refusal. */
export function publicationFrozenInstallFailure(output: string): boolean {
  return publicationFailurePhase({ outputTail: output }) === "frozen install"
    && !publicationTransportLine(output) && !publicationApp403(output)
    && !output.split("\n").some(line => decisiveRefusal(line.trim(), true) || /\berror TS\d+:/.test(line));
}

/** A verification refusal (including a mint's own 403) has no fresh-use marker. */
export function publicationApp403(output: string): boolean {
  return output.split("\n").some(line => line.trim() === FORGE_PUSH_MINT_MARKER)
    && !output.includes("Delegatus refused this GitHub write")
    && !output.split("\n").some(publicationPrivacyRefusal)
    && !/^(?:pre-push: .*failed \(|\(fail\) |NEW )/m.test(output)
    && (/^remote:\s*Permission to .+ denied to .*(?:\[bot\]|App bot)(?:[.\s]|$).*$/im.test(output)
      || /(?:requested URL returned error:\s*403|HTTP(?:\/\d(?:\.\d)?)?\s+403)\b/i.test(output));
}

/** Implicit owner publication requires a stored remote. Explicit remote
    publication keeps its remote fence even on older remote-less records. */
export function pipelinePublishesRemoteBranch(pipeline: Pick<Pipeline, "publication" | "delivery">): boolean {
  return pipeline.publication === "remote-branch"
    || (pipeline.publication === undefined && pipeline.delivery?.disposition === "owner" && !!pipeline.delivery.target.remote);
}

/** Where this lane sends its commits, for the choice of their author. */
export function pipelineCommitDestination(pipeline: Pick<Pipeline, "publication" | "delivery">): CommitDestination {
  return pipelinePublishesRemoteBranch(pipeline) ? pipeline.delivery?.target.remote || undefined : null;
}

export const MISSING_DELIVERY_REMOTE = "this lane publishes its branch (publication remote-branch), but its delivery target has no remote. Add a remote to the repository and run pipeline_action set-delivery-remote, or close the lane.";
export const LOCAL_DELIVERY_PUBLISH_REFUSAL = "this lane's delivery target has no remote, so there is nothing to publish to; add a remote and run set-delivery-remote";

/** A deadline without a decisive refusal is a capacity retry.
 * Inspect the complete captured output before publication keeps a bounded tail.
 * A test assertion, another failed check or failed cleanup always wins. */
export function publicationDeadlineKind(output: string): "execution" | "admission" | "memory" | null {
  let deadline = false, cloudDispatched = false;
  let admission = false, admissionExpired = false, stepExpired = false, localChecksStarted = false, memoryDeferred = false;
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    const member = /^pre-push: ([^;:]{1,60}): failed \(([^)]*)\)/.exec(line);
    if (decisiveRefusal(line) || /^pre-push: Cloud checks refused (?:\[test failure\]:|.*remote cleanup unresolved)/.test(line)) return null;
    if (line === `pre-push: ${PUBLICATION_MEMORY_DEFERRAL}`) memoryDeferred = true;
    const phase = /^pre-push: ([^;:]{1,60})$/.exec(line)?.[1];
    if (phase === "Cloud checks") cloudDispatched = true;
    else if (line === PUBLICATION_CLOUD_FALLBACK) cloudDispatched = false;
    else if (phase === "CPU admission for publication checks") admission = true;
    else if (phase && phase !== "privacy" && !phase.startsWith("branch is ")) localChecksStarted = true;
    if (member) localChecksStarted = true;
    if (admissionExpiryCode(line) !== undefined) admissionExpired = true;
    // Routed plans announce a phase before each local slot wait. Only the
    // dispatcher can confirm that this particular step never started.
    if (line === STEP_ADMISSION_EXPIRED && admissionExpired) stepExpired = true;
    if (stepExpired && (line.endsWith("; gate failed") || line === "admitted checks exited 1")) return null;
    if (/^pre-push: Cloud checks refused \[timeout\]: Cloud (?:check|session) deadline expired; remote cleanup confirmed\b/.test(line)) deadline = true;
    if (/^command timed out after \d+ms/.test(line)
      || line === "pre-push: no verdict from privacy admission"
      || /^pre-push: no verdict within the push budget of \d+ s:/.test(line)
      || /^owned runner: (?:deadline expired|execution guard expired)$/.test(line)
      // The admitted publication runner can lose its terminal detail when
      // gate-slot stops the nested check at the outer deadline. Its parent
      // still reports this status after the CPU admission marker; absent a
      // decisive refusal, the checks have no verdict and must be retried.
      || (admission && line === "admitted checks exited 75")
      // The gate runner lost a started run: nothing was judged, and the
      // retries after 1, 5 and 15 minutes run here (scripts/gate-runner).
      || /^gate-runner: no verdict:/.test(line)
      || /^touched-tests: no verdict: /.test(line)
      || /^touched-tests: (?:head|baseline|head rerun|base rerun): [^:]+: runner deadline expired;/.test(line)
      // Accepted heads can still carry the comparator's older diagnostic.
      || /^touched-tests: (?:head|baseline|head rerun|base rerun): test run exceeded its (?:15 minute|flaky rerun) budget; gate error \(blocking\)$/.test(line)
      || /^touched-tests: baseline: flaky rerun budget exhausted during setup; gate error \(blocking\)$/.test(line)
      || RUNNER_DEADLINE.test(line)) deadline = true;
  }
  if (memoryDeferred) return "memory";
  if (admission && admissionExpired && !cloudDispatched && (!localChecksStarted || stepExpired)) return "admission";
  return deadline ? "execution" : null;
}

export function publicationDeadlineOnly(output: string): boolean {
  return publicationDeadlineKind(output) !== null;
}
