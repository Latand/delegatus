import { z } from "zod";

export const WORK_PRIORITIES = ["incident", "operator-request", "normal", "low"] as const;
export const WORK_QUEUE_WIRE_BYTES = 64 * 1024;
export const nativeCallerProof = z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional()
  .describe("Injected by the synchronous Delegatus Claude hook. Omit in ordinary arguments; never invent or copy a proof.");
const entryId = z.string().regex(/^wq_[0-9a-f]{12}$/);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
// JSON Schema measures strings in Unicode code points.
const text = (max: number, min = 0) => z.string()
  .refine(value => { const length = Array.from(value).length; return length >= min && length <= max; })
  .meta({ minLength: min, maxLength: max });
const nonBlank = (max: number) => text(max, 1).regex(/\S/).transform(value => value.trim());
const project = nonBlank(512);
const reason = nonBlank(200);
const summary = text(500).transform(value => value.trim());
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const minutes = z.number().min(1 / 60_000).max(240);
// Use the same pattern in Zod and the listed JSON Schema. A descending
// range has fewer digits on the right, or a smaller first differing digit.
const cpuNumber = "(?:0|[1-9][0-9]{0,5})";
const cpuRange = cpuNumber + "(?:-" + cpuNumber + ")?";
const cpuEnd = "(?=,|$)";
const equalWidths = Array.from({ length: 6 }, (_, i) => "[0-9]{" + (i + 1) + "}-[0-9]{" + (i + 1) + "}").join("|");
const shorterRight = Array.from({ length: 5 }, (_, i) => "[0-9]{" + (i + 2) + "}-[0-9]{1," + (i + 1) + "}").join("|");
const smallerDigit = Array.from({ length: 9 }, (_, low) => "[" + (low + 1) + "-9][0-9]*-\\k<prefix>" + low + "[0-9]*").join("|");
const descendingRanges = "(?:" + shorterRight + ")" + cpuEnd
  + "|(?=(?:" + equalWidths + ")" + cpuEnd + ")(?<prefix>[0-9]*)(?:" + smallerDigit + ")" + cpuEnd;
const cpuSet = z.string().max(128).regex(new RegExp(
  "^(?!(?:[0-9,-]*,)?(?:" + descendingRanges + "))" + cpuRange + "(?:," + cpuRange + ")*(?![\\s\\S])",
)).describe("Comma-separated CPU numbers and ascending ranges, with up to six digits per CPU number.");
const workers = z.number().int().min(1).max(256);
const priority = z.enum(WORK_PRIORITIES);
const clientRequestId = nonBlank(200);
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const mutation = { clientRequestId };
const transition = { ...mutation, entryId, expectedRevision: revision.min(1) };
const resources = { estimateMinutes: minutes, limitMinutes: minutes, cpuSet: cpuSet.nullable(), workers: workers.nullable() };
const manifest = {
  path: nonBlank(4096),
  sha256, summary,
  tree: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/).optional(),
};
// Bound each part in standard JSON Schema. Even with six JSON bytes per
// character, both thermal records plus a full receipt fit the wire limit.
const thermalKey = text(24).regex(/^(?!__proto__(?![\s\S]))/);
const thermalScalar = (max: number) => z.union([z.null(), z.boolean(), z.number(), text(max)]);
// A Zod record skips this property before validating keys. Reject it on the
// raw object too, so no accepted evidence is changed by a parser.
function thermalRecord<Value extends z.ZodType>(value: Value, maxProperties: number) {
  return z.preprocess(input => input !== null && typeof input === "object" && Object.hasOwn(input, "__proto__") ? undefined : input,
    z.record(thermalKey, value).refine(record => Object.keys(record).length <= maxProperties).meta({ maxProperties }));
}
const thermalDetail = thermalRecord(thermalScalar(32), 3);
const thermalFields = thermalRecord(z.union([
  thermalScalar(192), z.array(thermalScalar(20)).max(8), thermalDetail,
]), 8);
const receipt = {
  exit: z.number().int().min(0).max(255).nullable().optional(),
  signal: z.string().regex(/^SIG[A-Z0-9]+$/).max(20).nullable().optional(),
  summary,
  runIds: z.array(text(128, 1)).max(50).optional(),
  thermal: z.object({ policy: thermalFields, reading: thermalFields }).strict().nullable().optional(),
};

export const workQueueReadInput = z.object({
  scope: z.enum(["mine", "project", "machine"]).optional(),
  entryId: entryId.optional(),
  settled: z.number().int().min(0).max(20).optional(),
  clientRequestId: clientRequestId.optional(),
}).strict();

export const workQueueRequestInput = z.discriminatedUnion("action", [
  z.object({ ...mutation, action: z.literal("enqueue"),
    kind: z.enum(["stage", "launch", "publication"]).optional(), project: project.optional(), taskIds: z.array(id).max(50).optional(),
    pipelineId: id.optional(), stageId: id.optional(), launchId: id.optional(), supersedes: entryId.optional(), startWindowMinutes: minutes.optional(),
    manifest: z.object(manifest).strict(), estimateMinutes: minutes, limitMinutes: minutes,
    cpuSet: cpuSet.optional(), workers: workers.optional(), priority: priority.optional(), priorityReason: reason.optional(),
  }).strict(),
  z.object({ ...transition, action: z.literal("amend"), manifest: z.object(manifest).strict().optional(),
    estimateMinutes: resources.estimateMinutes.optional(), limitMinutes: resources.limitMinutes.optional(),
    cpuSet: resources.cpuSet.optional(), workers: resources.workers.optional(), priority: priority.optional(), priorityReason: reason.optional(),
  }).strict(),
  z.object({ ...transition, action: z.literal("withdraw"), reason: reason.optional() }).strict(),
  z.object({ ...transition, action: z.literal("start") }).strict(),
  z.object({ ...transition, action: z.literal("receipt"), ...receipt }).strict(),
]);

export const workQueueDecideInput = z.discriminatedUnion("action", [
  z.object({ ...transition, action: z.literal("admit"), reason: reason.optional(), force: z.boolean().optional() }).strict(),
  z.object({ ...transition, action: z.literal("reorder"), before: entryId.optional(), after: entryId.optional(), priority: priority.optional(), reason }).strict(),
  z.object({ ...transition, action: z.literal("cancel"), reason }).strict(),
  z.object({ ...transition, action: z.literal("extend"), extraMinutes: minutes, reason }).strict(),
  z.object({ ...transition, action: z.literal("release"), ...receipt, summary: summary.optional() }).strict(),
  z.object({ ...mutation, action: z.literal("settings"), expectedRevision: revision,
    formId: z.string().regex(/^pr_[a-f0-9]{32}$/).optional(), mode: z.enum(["manual", "auto"]).optional(),
    enforcement: z.enum(["off", "observe", "enforce"]).optional(), unmanaged: z.enum(["allow", "refuse"]).optional(),
    concurrency: z.number().int().min(1).max(4).optional(),
  }).strict(),
]);

export function workQueuePayloadFits(tool: string, input: unknown): boolean {
  return Buffer.byteLength(JSON.stringify({ tool, input })) <= WORK_QUEUE_WIRE_BYTES;
}

// The MCP SDK lists only object schemas. Generate each action's requirements
// from the route schema and enforce that same discriminated union before dispatch.
function actionTool<Shape extends z.ZodRawShape>(
  tool: string, shape: Shape, input: typeof workQueueRequestInput | typeof workQueueDecideInput,
) {
  const oneOf = input.options.map(option => {
    const { $schema: _schema, ...branch } = z.toJSONSchema(z.strictObject({
      ...option.shape, nativeCallerProof,
    }), { target: "draft-7", io: "input" });
    return branch;
  });
  return z.strictObject(shape).superRefine((args, context) => {
    const { nativeCallerProof: _proof, ...logical } = args as Record<string, unknown>;
    const parsed = input.safeParse(logical);
    if (!parsed.success) context.addIssue({ code: "custom", message: "Invalid WORK queue action or arguments." });
    else if (!workQueuePayloadFits(tool, parsed.data))
      context.addIssue({ code: "custom", message: "The WORK queue request exceeds 65536 UTF-8 bytes." });
  }).meta({ oneOf, "x-delegatus-maxWireBytes": WORK_QUEUE_WIRE_BYTES,
    description: "The UTF-8 JSON object containing tool and input is limited to 65536 bytes." });
}

export const workQueueRequestTool = actionTool("work_queue_request", {
  ...mutation, action: z.enum(["enqueue", "amend", "withdraw", "start", "receipt"]),
  entryId: entryId.optional(), expectedRevision: revision.min(1).optional(),
  kind: z.enum(["stage", "launch", "publication"]).optional(), project: project.optional(), taskIds: z.array(id).max(50).optional(),
  pipelineId: id.optional(), stageId: id.optional(), launchId: id.optional(), supersedes: entryId.optional(), startWindowMinutes: minutes.optional(),
  manifest: z.object(manifest).strict().optional(), estimateMinutes: minutes.optional(), limitMinutes: minutes.optional(),
  cpuSet: cpuSet.nullable().optional(), workers: workers.nullable().optional(), priority: priority.optional(), priorityReason: reason.optional(),
  ...receipt, summary: summary.optional(), reason: reason.optional(),
}, workQueueRequestInput);

export const workQueueDecideTool = actionTool("work_queue_decide", {
  ...mutation, action: z.enum(["admit", "reorder", "cancel", "extend", "release", "settings"]),
  entryId: entryId.optional(), expectedRevision: revision,
  priority: priority.optional(), before: entryId.optional(), after: entryId.optional(), reason: reason.optional(),
  force: z.boolean().optional(), extraMinutes: minutes.optional(), ...receipt, summary: summary.optional(),
  formId: z.string().regex(/^pr_[a-f0-9]{32}$/).optional(), mode: z.enum(["manual", "auto"]).optional(),
  enforcement: z.enum(["off", "observe", "enforce"]).optional(), unmanaged: z.enum(["allow", "refuse"]).optional(),
  concurrency: z.number().int().min(1).max(4).optional(),
}, workQueueDecideInput);

export type WorkQueueReadInput = z.infer<typeof workQueueReadInput>;
export type WorkQueueRequestInput = z.infer<typeof workQueueRequestInput>;
export type WorkQueueDecideInput = z.infer<typeof workQueueDecideInput>;
