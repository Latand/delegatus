/**
 * The meta/command classification contracts for Claude `type:"user"`
 * transcript records, shared by feed rendering and turn-duration scanning
 * (issue #406).
 *
 * Two predicates on the same envelope facts, because the two consumers ask
 * different questions:
 *
 *  - `isClaudeProtocolUser` — the FEED contract: "should this render as a
 *    system row instead of a user bubble?" Every harness envelope qualifies,
 *    including SDK and peer/coordinator deliveries, because the operator did
 *    not type them into THIS pane.
 *  - `isClaudeTurnWindowMeta` — the TIMER contract: "is this journaled
 *    metadata that must never initiate or steer a work window?" Only records
 *    that cannot start work qualify: command echoes and caveats, task
 *    notifications, interrupt sentinels, compaction summaries. SDK-sourced
 *    prompts (`promptSource:"sdk"` — headless/conveyor lanes) and
 *    idle-delivered peer/coordinator messages (`origin.kind:"peer"` /
 *    `"coordinator"`, journaled with `isMeta:true`) are genuine turn
 *    initiators and stay valid (issue #406 review).
 *
 * Human provenance (`origin.kind:"human"`, `promptSource:"typed"`) outranks
 * every wrapper shape in both contracts.
 *
 * Pure and dependency-free on purpose: the feed parser bundles for the
 * client, so this module must not pull in `node:fs`-backed scanner helpers.
 */

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function arr(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(rec) : [];
}

/** Flattened text of a Claude user record's `message.content` — a plain
    string or the joined `text` parts of a content array. */
export function claudeUserText(content: unknown): string {
  return typeof content === "string" ? content : arr(content).map((part) => str(part.text)).filter(Boolean).join("\n");
}

/** `origin` appears both as a bare string (`"task"`) and as an object
    (`{kind:"peer"}`); normalize to the kind string. */
function originKindOf(record: Record<string, unknown>): string {
  return typeof record.origin === "string" ? record.origin : str(rec(record.origin).kind);
}

export function isClaudeInterruptSentinelText(text: string): boolean {
  return /^\[Request interrupted by user(?: for tool use)?\]$/.test(text);
}

function isCommandCaveatText(text: string): boolean {
  return /^<local-command-caveat>\s*Caveat:[\s\S]*<\/local-command-caveat>$/.test(text);
}

function isTaskNotificationText(text: string): boolean {
  return /^<task-notification\b[^>]*>[\s\S]*<\/task-notification>$/.test(text);
}

/** True when a Claude user record renders as a system row in the feed rather
    than a user bubble. See the module doc for the contract. */
export function isClaudeProtocolUser(record: Record<string, unknown>): boolean {
  /* Claude records queued human input with the same envelope fields that its
     harness uses. Explicit human provenance and typed prompts keep their
     transcript role through any wrapper text. */
  if (originKindOf(record) === "human" || str(record.promptSource) === "typed") return false;
  if (
    record.isMeta === true ||
    record.isCompactSummary === true ||
    "interruptedMessageId" in record ||
    "promptSource" in record ||
    "origin" in record
  ) {
    return true;
  }
  const text = claudeUserText(rec(record.message).content).trim();
  return (
    isClaudeInterruptSentinelText(text) ||
    isCommandCaveatText(text) ||
    isTaskNotificationText(text) ||
    /^This came from another Claude session\b[\s\S]*not typed by your user[\s\S]*$/.test(text)
  );
}

/**
 * True when a Claude user record is a REAL MESSAGE that reached the engine
 * through the structured/SDK delivery path (#1117): the feed renders it as a
 * system row by default, but its uuid joins the delivery ledger's
 * `engineMessageId`, so ledger evidence can reclassify it as the operator's
 * own bubble or an inter-agent relay. Scaffold shapes — meta records, command
 * caveats, task notifications, interrupt sentinels, compaction summaries —
 * are excluded: they have no author to recover and must stay system rows.
 */
export function isClaudeSdkDeliveredUser(record: Record<string, unknown>): boolean {
  if (!isClaudeSdkEnvelope(record)) return false;
  const text = claudeUserText(rec(record.message).content).trim();
  if (!text) return false;
  return !(isClaudeInterruptSentinelText(text) || isCommandCaveatText(text) || isTaskNotificationText(text));
}

/** Whether the record's envelope is that of a message taken through the SDK,
    whatever it holds: a message can be a picture and no words. */
export function isClaudeSdkEnvelope(record: Record<string, unknown>): boolean {
  if (str(record.promptSource) !== "sdk") return false;
  if (record.isMeta === true || record.isCompactSummary === true || "interruptedMessageId" in record) return false;
  const originKind = originKindOf(record);
  return !originKind || originKind === "human";
}

/**
 * The user record a message delivered mid-turn stands for, or null. Claude
 * journals input that reaches it while a turn runs as an attachment,
 * `{type:"attachment", attachment:{type:"queued_command", commandMode:"prompt",
 * prompt, source_uuid}}`, in place of a `type:"user"` record. `source_uuid` is
 * the id the engine echoed for that input, so it is the same delivery-ledger
 * join identity an idle delivery's own `uuid` is. The record-level `rendered`
 * copy wraps the prompt in Claude's reminder text and is never read. A
 * background-task notice (`commandMode:"task-notification"`) is not a message.
 */
export function claudeQueuedPromptUser(record: Record<string, unknown>): Record<string, unknown> | null {
  if (record.type !== "attachment") return null;
  const attachment = rec(record.attachment);
  if (attachment.type !== "queued_command" || attachment.commandMode !== "prompt") return null;
  const prompt = attachment.prompt;
  if (typeof prompt !== "string" && !Array.isArray(prompt)) return null;
  return {
    type: "user",
    timestamp: record.timestamp,
    ...(str(attachment.source_uuid) ? { uuid: attachment.source_uuid } : {}),
    /* A structured host is the writer behind an `sdk-*` entrypoint, and the
       same input delivered at idle carries `promptSource:"sdk"`. */
    ...(str(record.entrypoint).startsWith("sdk") ? { promptSource: "sdk" } : {}),
    ...("origin" in attachment ? { origin: attachment.origin } : {}),
    message: { role: "user", content: prompt },
  };
}

/** True when a Claude user record is journaled metadata that must never open
    or steer a work-duration window. Narrower than the feed contract: SDK and
    idle-delivered peer/coordinator prompts render as system rows but DO
    initiate turns, so they stay valid here. See the module doc. */
export function isClaudeTurnWindowMeta(record: Record<string, unknown>): boolean {
  const originKind = originKindOf(record);
  // Provenances that initiate work outrank every metadata shape.
  if (originKind === "human" || originKind === "peer" || originKind === "coordinator") return false;
  const promptSource = str(record.promptSource);
  if (promptSource === "typed" || promptSource === "sdk") return false;
  if (record.isCompactSummary === true || "interruptedMessageId" in record) return true;
  // Command echoes and system-sourced notifications are journal entries, not
  // prompts. Task notifications resume the agent, but no one prompted it.
  if (promptSource === "command" || promptSource === "system") return true;
  if (originKind === "task" || originKind === "task-notification") return true;
  // Remaining isMeta records are injected context (caveats, command output).
  if (record.isMeta === true) return true;
  const text = claudeUserText(rec(record.message).content).trim();
  return isClaudeInterruptSentinelText(text) || isCommandCaveatText(text) || isTaskNotificationText(text);
}

/** A task notice the CLI logged on resume without opening a provider turn.
    Human input and delivered task notifications still open turns. */
export function isClaudeTranscriptOnlyTaskNotice(record: Record<string, unknown>): boolean {
  return record.type === "user" && record.queueTranscriptOnly === true && record.promptSource === "system"
    && originKindOf(record) === "task-notification" && claudeUserText(rec(record.message).content).trimStart().startsWith("<task-notification>");
}

/** A native prompt opening. Tool output and harness metadata have UUIDs too;
 * those identities describe records inside an existing turn. */
export function isClaudePrompt(record: Record<string, unknown>): boolean {
  if (isClaudeTranscriptOnlyTaskNotice(record)) return false;
  const message = rec(record.message);
  // A delivered task notification requests another provider turn. Its UUID
  // is that background turn's opening, even though the work timer omits it.
  const taskNotification = isTaskNotificationText(claudeUserText(message.content).trim());
  return record.type === "user" && (message.role === undefined || message.role === "user")
    && !arr(message.content).some(part => part.type === "tool_result")
    && record.isCompactSummary !== true && !("interruptedMessageId" in record)
    && record.interruptedByShutdown !== true
    && !isClaudeInterruptSentinelText(claudeUserText(message.content).trim())
    && (!isClaudeTurnWindowMeta(record) || taskNotification);
}
