/* The lane guard on the heavy pull request workflows (docs/batch-branches.md
   "Lane pull requests in batch mode"), and a small evaluator of the GitHub
   expressions the workflow tests read. */

/** True unless this is a pull request from a pipeline lane while the
 * repository variable says lane pull requests run only the privacy checks. */
export const LANE_GUARD = "(github.event_name != 'pull_request' || vars.LANE_PR_CHECKS != 'privacy-only' || !startsWith(github.head_ref, 'pipeline/') || github.event.pull_request.head.repo.full_name != github.repository)";

const wrapped = (expression: string) => {
  if (!expression.startsWith("(") || !expression.endsWith(")")) return false;
  let depth = 0;
  for (let index = 0; index < expression.length; index++) {
    if (expression[index] === "(") depth++;
    else if (expression[index] === ")" && --depth === 0 && index < expression.length - 1) return false;
  }
  return true;
};
const group = (expression: string) => wrapped(expression) ? expression : `(${expression})`;

/** A job's condition with the lane guard added, keeping a leading status
 * function (`always()`, `!cancelled()`) in front where GitHub reads it. */
export function laneGuarded(original?: string): string {
  if (original === undefined) return LANE_GUARD;
  const expression = original.replace(/^\$\{\{\s*/, "").replace(/\s*\}\}$/, "");
  const lead = /^(always\(\)|!cancelled\(\)) && /.exec(expression);
  return lead
    ? `\${{ ${lead[1]} && ${LANE_GUARD} && ${group(expression.slice(lead[0].length))} }}`
    : `\${{ ${LANE_GUARD} && ${group(expression)} }}`;
}

export type ExpressionContext = {
  github: Record<string, unknown>; vars?: Record<string, string>; inputs?: Record<string, unknown>;
  needs?: Record<string, { result: string; outputs?: Record<string, string> }>; cancelled?: boolean;
};

/** Evaluate the subset of GitHub's expression language the workflows use:
 * contexts, `==`/`!=`, `&&`/`||`/`!`, string literals, `startsWith` (case
 * insensitive, as GitHub's is) and the status functions. */
export function evaluateExpression(expression: string, context: ExpressionContext): unknown {
  const body = expression.replace(/^\$\{\{\s*|\s*\}\}$/g, "").replace(/([!=])=/g, "$1==")
    .replaceAll("needs.pull-request-plan.", 'needs["pull-request-plan"].');
  return new Function("github", "vars", "inputs", "needs", "startsWith", "always", "cancelled", "success", `return ${body}`)(
    context.github, context.vars ?? {}, context.inputs ?? {}, context.needs ?? {},
    (value: unknown, prefix: string) => String(value ?? "").toLowerCase().startsWith(prefix.toLowerCase()),
    () => true, () => context.cancelled ?? false, () => !(context.cancelled ?? false)
      && Object.values(context.needs ?? {}).every(need => need.result === "success"));
}
