import { z } from "zod";

export const WORK_PRIORITIES = ["incident", "operator-request", "normal", "low"] as const;
export const WORK_QUEUE_WIRE_BYTES = 64 * 1024;
export const nativeCallerProof = z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional()
  .describe("Injected by the synchronous Delegatus Claude hook. Omit in ordinary arguments; never invent or copy a proof.");
const entryId = z.string().regex(/^wq_[0-9a-f]{12}$/);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const project = z.string().trim().min(1).max(512);
const reason = z.string().trim().min(1).max(200);
const summary = z.string().trim().max(500);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const minutes = z.number().min(1 / 60_000).max(240);
const cpuSet = z.string().max(128).regex(/^\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/).refine(value =>
  value.split(",").every(range => {
    const [first, last] = range.split("-").map(Number);
    return Number.isSafeInteger(first) && (last === undefined || Number.isSafeInteger(last) && last >= first!);
  }));
const workers = z.number().int().min(1).max(256);
const priority = z.enum(WORK_PRIORITIES);
const clientRequestId = z.string().trim().min(1).max(200);
const revision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const mutation = { clientRequestId };
const transition = { ...mutation, entryId, expectedRevision: revision.min(1) };
const resources = { estimateMinutes: minutes, limitMinutes: minutes, cpuSet: cpuSet.nullable(), workers: workers.nullable() };
const manifest = {
  path: z.string().trim().min(1).max(4096),
  sha256, summary,
  tree: z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/).optional(),
};
type ThermalValue = z.infer<ReturnType<typeof z.json>>;
const thermalKey = z.string().max(WORK_QUEUE_WIRE_BYTES);
const thermalValue: z.ZodType<ThermalValue> = z.lazy(() => z.union([
  z.null(), z.boolean(), z.number(), z.string().max(WORK_QUEUE_WIRE_BYTES),
  z.array(thermalValue), z.record(thermalKey, thermalValue),
]));
const thermalFields = z.record(thermalKey, thermalValue);
const receipt = {
  exit: z.number().int().min(0).max(255).nullable().optional(),
  signal: z.string().regex(/^SIG[A-Z0-9]+$/).max(20).nullable().optional(),
  summary,
  runIds: z.array(z.string().min(1).max(128)).max(50).optional(),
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
    const { thermal, ...fields } = option.shape as z.ZodRawShape;
    // The root property describes the recursive thermal value. Include its
    // name only on actions that accept it to keep each branch closed.
    const { $schema: _schema, ...branch } = z.toJSONSchema(z.strictObject({
      ...fields, ...(thermal && { thermal: z.unknown().optional() }), nativeCallerProof,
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
