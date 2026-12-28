import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fromJSONSchema, type ZodType } from "zod";
import { CODEX_PROTOCOL_MANIFESTS, SUPPORTED_CODEX_VERSIONS } from "./codexVersions";
import { CodexAppServerProtocolError } from "./codexAppServerProtocol";
import { codexSchemaBreaks } from "./codexSchemaCompatibility";
import { cacheEntryPath } from "@/lib/configDir";
import { signalDetachedProcessGroup } from "@/lib/processGroup";
import { hardenedRedact } from "@/lib/view/compactText";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";

type Schema = { [key: string]: unknown; properties?: Record<string, Schema | boolean | undefined>; oneOf?: Schema[]; anyOf?: Schema[]; $ref?: string; type?: string | string[]; definitions?: Record<string, Schema> };
const pins = CODEX_PROTOCOL_MANIFESTS.map(manifest => {
  // Keep the generated object graphs out of webpack's server modules. Each
  // immutable artifact is read once, when a check first needs that schema.
  const loaded: Partial<Record<"stable" | "experimental", Schema>> = {};
  const read = (name: "stable" | "experimental"): Schema => {
    if (loaded[name]) return loaded[name];
    // Source callers resolve beside this module; bundled MCP callers beside
    // dist/mcp-server.mjs. Next runs from the checkout or standalone root.
    const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
    const roots = [path.join(moduleDirectory, "protocol"), path.join(moduleDirectory, "codex-protocol"),
      path.join(moduleDirectory, "..", "codex-protocol"),
      path.join(process.cwd(), "src/lib/accounts/protocol"), path.join(process.cwd(), "dist/codex-protocol")];
    const root = roots.find(directory => fs.existsSync(directory));
    let bytes: Buffer;
    try { bytes = fs.readFileSync(path.join(root ?? roots[0]!, manifest.version, `${name}.json`)); }
    catch { throw new CodexAppServerProtocolError(`CLI ${manifest.version} pinned ${name} schema is unavailable`); }
    if (createHash("sha256").update(bytes).digest("hex") !== manifest.sha256[name]) {
      throw new CodexAppServerProtocolError(`CLI ${manifest.version} pinned ${name} schema digest mismatch`);
    }
    // Generated schemas include namespace maps and boolean schemas. Validators
    // compile the complete shape; navigation uses this smaller TypeScript view.
    return loaded[name] = JSON.parse(bytes.toString("utf8")) as Schema;
  };
  return { manifest, get schema() { return read("experimental"); }, get stable() { return read("stable"); } };
});
// Pure compiled schemas are shared across hosts; this cache never retains RPC
// payloads, accounts or process ownership.
const validators = new Map<string, ZodType>();

export function installedCodexVersion(binary: string, env: NodeJS.ProcessEnv): string {
  // eslint-disable-next-line no-restricted-syntax -- Legacy executable-version probe during Codex host initialization while serving.
  const result = spawnSync(binary, ["--version"], { env, encoding: "utf8", timeout: 5_000 });
  const version = result.status === 0 && /^codex-cli (\d+\.\d+\.\d+)\s*$/.exec(result.stdout)?.[1];
  if (!version) throw new CodexAppServerProtocolError("cannot identify executable version with --version");
  return version;
}

/** The same probe without holding the event loop, for callers inside the serving Viewer. */
export async function probeCodexVersion(binary: string, env: NodeJS.ProcessEnv): Promise<string> {
  const stdout = await runCodexProbe(binary, ["--version"], env, 5_000, "--version", 4096).catch((error: Error) => {
    throw new CodexAppServerProtocolError(`cannot identify executable version with --version; ${error.message}`);
  });
  const version = /^codex-cli (\d+\.\d+\.\d+)\s*$/.exec(stdout)?.[1];
  if (!version) throw new CodexAppServerProtocolError("cannot identify executable version with --version");
  return version;
}

/** The route checks the same executable before reserving a new launch. */
export async function preflightCodexProtocol(env: NodeJS.ProcessEnv): Promise<void> {
  const binary = process.env.LLV_CODEX_BINARY ?? "codex";
  const { withCodexCliLaunch } = await import("@/lib/codexUpdate/installation");
  await withViewerOperation("codex.protocol-admission", () => withCodexCliLaunch(binary, async () => {
    let stdout: string;
    try { stdout = await runCodexProbe(binary, ["--version"], env, 5_000, "--version", 4096); }
    catch (error) {
      throw protocolAdmissionError("unknown", `cannot identify executable version with --version; ${error instanceof Error ? error.message : "probe failed"}`);
    }
    const version = /^codex-cli (\d+\.\d+\.\d+)\s*$/.exec(stdout)?.[1];
    if (!version) throw protocolAdmissionError("unknown", "cannot identify executable version with --version");
    await resolveCodexProtocol(version, binary, env);
  }));
}

function methodSchema(schema: Schema, kind: string, method: string): Schema | undefined {
  return schema.definitions?.[kind]?.oneOf?.find(row => (propertySchema(row, "method")?.enum as string[] | undefined)?.includes(method));
}

function propertySchema(schema: Schema | undefined, field: string): Schema | undefined {
  const value = schema?.properties?.[field];
  return value && typeof value === "object" ? value : undefined;
}

function dereference(schema: Schema, shape: Schema): Schema {
  if (!shape.$ref) return shape;
  let value: unknown = schema;
  for (const key of shape.$ref.slice(2).split("/")) value = (value as Record<string, unknown>)[key];
  return value as Schema;
}

// JSON Schema permits unknown object keys by default. Outgoing API objects must
// name fields in the pin; explicit maps (config, extensions, answers) stay open.
function strictObjects(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(strictObjects);
  if (!value || typeof value !== "object") return value;
  const row = value as Schema;
  const result = Object.fromEntries(Object.entries(row).map(([key, child]) => [key, strictObjects(child)]));
  // An object with its own fields and inline object branches (an MCP
  // elicitation: server, thread and turn beside a mode branch) is one object.
  // Closing the outer shape and each branch separately admits no payload, so
  // each branch is closed over both field sets and the outer shape stays open.
  const branches = row.oneOf ? "oneOf" : row.anyOf ? "anyOf" : null;
  const inline = (branch: unknown): branch is Schema => !!branch && typeof branch === "object" && (branch as Schema).type === "object" && !!(branch as Schema).properties;
  if (row.type === "object" && row.properties && row.additionalProperties === undefined && branches
    && (result[branches] as unknown[]).every(inline)) {
    const required = Array.isArray(row.required) ? row.required : [];
    result[branches] = (result[branches] as Schema[]).map(branch => ({ ...branch,
      properties: { ...(result.properties as Record<string, unknown>), ...branch.properties },
      required: [...new Set([...required, ...(Array.isArray(branch.required) ? branch.required : [])])] }));
    return result;
  }
  if (row.type === "object" && row.properties && row.additionalProperties === undefined) result.additionalProperties = false;
  return result;
}

const REMEDY = "Pin the CLI to a supported version, or regenerate with scripts/generate-codex-protocol.ts and review compatibility";
const supported = () => SUPPORTED_CODEX_VERSIONS.join(", ");

function protocolAdmissionError(version: string, cause: string): CodexAppServerProtocolError {
  return new CodexAppServerProtocolError(`CLI ${version}; Supported: ${supported()}; cause: ${hardenedRedact(cause).replace(/\s+/g, " ").trim().slice(0, 180)}. ${REMEDY}`);
}

/** An executable whose own generated schema extends `pin` additively. */
export interface CodexUnpinnedCli {
  cliVersion: string;
  /** SHA-256 of the executable's generated experimental bundle. */
  cliSchemaDigest: string;
}

export class CodexPinnedProtocol {
  /** The reviewed pin whose contract every payload is validated against. */
  readonly version: string;
  /** What the executable reports; differs from `version` only under an additive fallback. */
  readonly cliVersion: string;
  readonly schemaDigest: string;
  readonly unpinned: CodexUnpinnedCli | null;
  private readonly pin: typeof pins[number];

  constructor(version = SUPPORTED_CODEX_VERSIONS[0]!, unpinned: CodexUnpinnedCli | null = null) {
    const pin = pins.find(row => row.manifest.version === version);
    if (!pin) throw new CodexAppServerProtocolError(`CLI ${version} has no pinned schema. ${REMEDY}. Supported: ${supported()}`);
    this.pin = pin;
    this.version = version;
    this.cliVersion = unpinned?.cliVersion ?? version;
    this.unpinned = unpinned;
    this.schemaDigest = pin.manifest.sha256.experimental;
  }

  private get label(): string {
    return this.unpinned ? `CLI ${this.cliVersion} (under pin ${this.version})` : `CLI ${this.version}`;
  }

  hasMethod(kind: "ClientRequest" | "ClientNotification" | "ServerRequest" | "ServerNotification", method: string, stable = false): boolean {
    return !!methodSchema(stable ? this.pin.stable : this.pin.schema, kind, method);
  }

  hasRequestField(method: string, field: string, stable = false): boolean {
    const schema = stable ? this.pin.stable : this.pin.schema;
    const params = propertySchema(methodSchema(schema, "ClientRequest", method), "params");
    const hasField = (shape: Schema): boolean => {
      const resolved = dereference(schema, shape);
      return Object.prototype.hasOwnProperty.call(resolved.properties ?? {}, field)
        || (resolved.oneOf ?? resolved.anyOf ?? []).some(hasField);
    };
    return !!params && hasField(params);
  }

  /** The protocol has a single experimental switch. Use it only for a declared
   * feature that needs an experimental method or field, and filter each call. */
  initializeCapabilities(methods: readonly string[], fields: ReadonlyArray<{ method: string; field: string }> = []): { experimentalApi: boolean } {
    for (const method of methods) if (!this.hasMethod("ClientRequest", method)) this.unsupported(method, "method");
    for (const { method, field } of fields) if (!this.hasRequestField(method, field)) this.unsupported(method, `params.${field}`);
    return { experimentalApi: fields.some(({ method, field }) => !this.hasRequestField(method, field, true)) || methods.some(method => !this.hasMethod("ClientRequest", method, true)) };
  }

  assertRequest(method: string, params: unknown, experimentalApi = true): void {
    const schema = experimentalApi ? this.pin.schema : this.pin.stable;
    const shape = propertySchema(methodSchema(schema, "ClientRequest", method), "params");
    if (!shape) this.unsupported(method, "method", !experimentalApi);
    this.validate(method, experimentalApi ? "params" : "stable-params", shape, params, schema);
  }

  assertNotification(method: string, params: unknown): void {
    const shape = methodSchema(this.pin.schema, "ClientNotification", method);
    if (!shape) this.unsupported(method, "method");
    const paramShape = propertySchema(shape, "params");
    if (paramShape) this.validate(method, "params", paramShape, params);
  }

  assertServerResponse(method: string, result: unknown): void {
    const params = propertySchema(methodSchema(this.pin.schema, "ServerRequest", method), "params")?.$ref;
    if (!params) this.unsupported(method, "server request");
    const ref = { $ref: params.replace(/Params$/, "Response") };
    const response = method === "item/tool/call" ? dereference(this.pin.schema, ref) : undefined;
    // The dynamic result bundle has typed anyOf branches and a separate oneOf
    // that counts result keys. Closing the typed branches enforces both rules.
    const shape = response?.anyOf && response.oneOf
      ? { oneOf: response.anyOf } : ref;
    this.validate(method, "result", shape, result);
  }

  assertServerRequest(method: string, params: unknown): void {
    const shape = propertySchema(methodSchema(this.pin.schema, "ServerRequest", method), "params");
    if (!shape) this.unsupported(method, "server request");
    this.validate(method, "server-params", shape, params);
  }

  private validate(method: string, path: string, shape: Schema, value: unknown, source = this.pin.schema): void {
    const key = `${this.version}:${method}:${path}`;
    let validator = validators.get(key);
    if (!validator) {
      // Zod accepts one definition-key segment in a reference. Flatten the
      // generator's #/definitions/v2/<name> names and references together;
      // otherwise v2 resolves to its namespace object and silently becomes any.
      const definitions = Object.fromEntries(Object.entries(source.definitions ?? {}).flatMap(([name, value]) =>
        name === "v2" ? Object.entries(value).map(([child, definition]) => [`v2.${child}`, definition]) : [[name, value]]));
      const flattenRefs = (value: unknown): unknown => {
        if (Array.isArray(value)) return value.map(flattenRefs);
        if (!value || typeof value !== "object") return value;
        return Object.fromEntries(Object.entries(value).map(([key, child]) => [key,
          key === "$ref" && typeof child === "string" && child.startsWith("#/definitions/")
            ? `#/definitions/${child.slice("#/definitions/".length).replaceAll("/", ".")}` : flattenRefs(child)]));
      };
      const schema = strictObjects(flattenRefs({ ...shape, $schema: "http://json-schema.org/draft-07/schema#", definitions }));
      validator = fromJSONSchema(schema as Parameters<typeof fromJSONSchema>[0]);
      validators.set(key, validator);
    }
    const parsed = validator.safeParse(value);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const fields = issue.code === "unrecognized_keys" ? [...issue.path, ...issue.keys] : issue.path;
      // Only method/path/code: payloads and schema error values may hold secrets.
      const digest = source === this.pin.stable ? this.pin.manifest.sha256.stable : this.schemaDigest;
      throw new CodexAppServerProtocolError(`${this.label} ${method} ${path}.${fields.join(".") || "<root>"}: ${issue.code}; pinned schema ${digest.slice(0, 12)}`);
    }
  }

  private unsupported(method: string, path: string, stable = false): never {
    const digest = stable ? this.pin.manifest.sha256.stable : this.schemaDigest;
    throw new CodexAppServerProtocolError(`${this.label} ${method} ${path} is absent from ${stable ? "stable " : ""}pinned schema ${digest.slice(0, 12)}`);
  }
}

/* An unreviewed CLI (a self-update) is admitted only under the newest older
 * pin, and only when the executable's own generated schemas extend that pin
 * additively. Payloads stay validated against the reviewed pin, so the wire
 * contract cannot change silently; any break refuses with the remedy. */
export type CodexSchemaGenerator = (binary: string, env: NodeJS.ProcessEnv) => Promise<{ stable: string; experimental: string }>;
const GENERATION_TIMEOUT_MS = 30_000;
const MAX_ADMISSIONS = 8;
// Keyed by CLI version: the generator is deterministic for an executable
// version. Bounded, oldest evicted; failed generation is never retained.
const admissions = new Map<string, Promise<CodexUnpinnedCli>>();

function semver(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compareSemver(left: [number, number, number], right: [number, number, number]): number {
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

function nearestOlderPin(version: string): typeof pins[number] | undefined {
  const target = semver(version);
  if (!target) return undefined;
  return pins.filter(row => compareSemver(semver(row.manifest.version)!, target) < 0)
    .sort((left, right) => compareSemver(semver(right.manifest.version)!, semver(left.manifest.version)!))[0];
}

/* One CLI probe, bounded without the child's cooperation: at the deadline
 * its whole process group (an npm shim keeps the native binary as a child) is
 * SIGKILLed. Settlement waits for exit and bounded group-cleanup verification,
 * including output overflow, before releasing the launch guard. */
function runCodexProbe(binary: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number, label: string, maxOutputBytes = 0): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const fail = (reason: string) => new CodexAppServerProtocolError(`${label} failed (${reason})`);
    let settled = false, failure: Error | undefined;
    const output: Buffer[] = [];
    let outputBytes = 0;
    const settle = (error?: Error) => { if (settled) return; settled = true; clearTimeout(timer); if (error) reject(error); else resolve(Buffer.concat(output).toString("utf8")); };
    const child = spawn(binary, args, { env, detached: true, stdio: maxOutputBytes ? ["ignore", "pipe", "pipe"] : "ignore" });
    const abort = (error: Error) => { failure ??= error; signalDetachedProcessGroup(child, "SIGKILL"); };
    const timer = setTimeout(() => abort(fail("timed out")), timeoutMs);
    const readOutput = (chunk: Buffer, stdout: boolean) => {
      if (failure) return;
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) { abort(fail("output limit exceeded")); return; }
      if (stdout) output.push(chunk);
    };
    child.stdout?.on("data", (chunk: Buffer) => readOutput(chunk, true));
    child.stderr?.on("data", (chunk: Buffer) => readOutput(chunk, false));
    child.once("error", error => { failure ??= fail(`exit ${String((error as NodeJS.ErrnoException).code ?? "unknown")}`); });
    child.once("close", async (code, signal) => {
      clearTimeout(timer);
      if (!failure && code === 0) { settle(); return; }
      failure ??= fail(`exit ${String(code ?? signal ?? "unknown")}`);
      if (child.pid) {
        signalDetachedProcessGroup(child, "SIGKILL");
        const deadline = Date.now() + 5_000;
        for (;;) {
          const running = probeGroupAlive(child.pid);
          if (running === false) break;
          if (Date.now() >= deadline) { settle(fail(`${failure.message}; process group cleanup could not be verified`)); return; }
          await new Promise<void>(resolve => setTimeout(resolve, 25));
        }
      }
      settle(failure);
    });
  });
}

function probeGroupAlive(groupId: number): boolean | null {
  if (process.platform === "linux") {
    let entries: string[];
    try { entries = fs.readdirSync("/proc"); } catch { return null; }
    let uncertain = false;
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8");
        const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
        if (Number(fields[2]) === groupId && !["Z", "X", "x"].includes(fields[0]!)) return true;
      } catch (error) {
        if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) uncertain = true;
      }
    }
    return uncertain ? null : false;
  }
  if (process.platform === "win32") return null;
  try { process.kill(-groupId, 0); return true; }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? false
      : (error as NodeJS.ErrnoException).code === "EPERM" ? true : null;
  }
}

/** Where the generator may write so that this process can read the result.
 * In the Docker install `codex` is an nsenter shim: the CLI runs in the host's
 * mount namespace, where the container's /tmp does not exist and a same-named
 * host /tmp does. Only the home directory is mounted at the same path in both,
 * so the bundle is written under the cache root there. */
export function codexSchemaScratchRoot(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return env.LLV_DOCKER_NSENTER_SHIMS === "1" ? cacheEntryPath("codex-schema") : os.tmpdir();
}

export const generateCodexSchemas = async (binary: string, env: NodeJS.ProcessEnv, options: { timeoutMs?: number } = {}): Promise<{ stable: string; experimental: string }> => {
  const root = codexSchemaScratchRoot();
  await fs.promises.mkdir(root, { recursive: true });
  const scratch = await fs.promises.mkdtemp(path.join(root, "delegatus-codex-schema-"));
  try {
    const result = { stable: "", experimental: "" };
    for (const name of ["stable", "experimental"] as const) {
      const out = path.join(scratch, name);
      const experimental = name === "experimental" ? ["--experimental"] : [];
      await runCodexProbe(binary, ["app-server", "generate-json-schema", "--out", out, ...experimental], env,
        options.timeoutMs ?? GENERATION_TIMEOUT_MS, `generate-json-schema${experimental.length ? " --experimental" : ""}`);
      result[name] = await fs.promises.readFile(path.join(out, "codex_app_server_protocol.schemas.json"), "utf8");
    }
    return result;
  } finally { await fs.promises.rm(scratch, { recursive: true, force: true }); }
};

async function admitUnpinned(version: string, pin: typeof pins[number], binary: string, env: NodeJS.ProcessEnv, generate: CodexSchemaGenerator, forget: () => void): Promise<CodexUnpinnedCli> {
  const pinned = pin.manifest.version;
  let generated: Awaited<ReturnType<CodexSchemaGenerator>>;
  try { generated = await generate(binary, env); }
  catch (error) {
    // A comparison verdict is retained; a failed generation is retried by the next launch.
    forget();
    const detail = error instanceof Error ? error.message.replace(/^Codex app-server protocol error: /, "") : "generation failed";
    throw protocolAdmissionError(version, detail);
  }
  let stable: Schema, experimental: Schema;
  try { stable = pin.stable; experimental = pin.schema; }
  catch (error) { forget(); throw error; }
  let breaks: string[];
  try {
    breaks = [...codexSchemaBreaks(stable, JSON.parse(generated.stable)).map(row => `stable ${row}`),
      ...codexSchemaBreaks(experimental, JSON.parse(generated.experimental)).map(row => `experimental ${row}`)].slice(0, 3);
  } catch { breaks = ["generated schema is not JSON"]; }
  // Keep supported versions and the comparison cause ahead of the remedy.
  if (breaks.length) throw protocolAdmissionError(version, `not an additive extension of pin ${pinned}; ${breaks.join("; ")}`);
  const cliSchemaDigest = createHash("sha256").update(generated.experimental).digest("hex");
  console.warn(`[codex protocol] CLI ${version} has no pinned schema; admitted under pin ${pinned} because its generated schema (${cliSchemaDigest.slice(0, 12)}) extends that pin additively. Regenerate with scripts/generate-codex-protocol.ts and review compatibility to pin it`);
  return { cliVersion: version, cliSchemaDigest };
}

/** Select the protocol for an executable's `--version`: its own pin, or the
 * additive fallback above. Asynchronous: generation runs a child process. */
export async function resolveCodexProtocol(version: string, binary: string, env: NodeJS.ProcessEnv, generate: CodexSchemaGenerator = generateCodexSchemas): Promise<CodexPinnedProtocol> {
  if (pins.some(row => row.manifest.version === version)) return new CodexPinnedProtocol(version);
  const pin = nearestOlderPin(version);
  if (!pin) throw protocolAdmissionError(version, "no older pin to compare it with");
  let admission = admissions.get(version);
  if (!admission) {
    const started: Promise<CodexUnpinnedCli> = withViewerOperation("codex.protocol-admission", () =>
      admitUnpinned(version, pin, binary, env, generate, () => { if (admissions.get(version) === started) admissions.delete(version); }));
    admission = started;
    admissions.set(version, started);
    while (admissions.size > MAX_ADMISSIONS) admissions.delete(admissions.keys().next().value!);
  }
  return new CodexPinnedProtocol(pin.manifest.version, await admission);
}

export function resetCodexProtocolAdmissionsForTest(): void { admissions.clear(); }
