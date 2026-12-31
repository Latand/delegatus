#!/usr/bin/env bun

/* The one place a Delegatus agent or the pipeline engine gets a credential for
   a GitHub write. It runs beside the agent, in the agent's own namespace, so it
   imports nothing but the runtime: the launch environment copies this file into
   the launching home's cache and the `gh` shim there starts it.

   Entries:
     token [--repository owner/name] [--json]   one installation token on stdout
     app-connect <options…>                    discovery or confirmed credential proof
     app-register --repository owner/name --app-id number < private-key.pem
     gh <args…>                                 `gh`, with covered writes sent as the App
     git <args…>                                `git`, with a push sent to the App's URL
     git-credential <get|store|erase>           git's helper for push URLs

   The rule applies to the repositories this installation declared (see
   FORGE_REPOSITORIES_ENV) and to the kinds of write listed in
   FORGE_APP_GH_COMMANDS and FORGE_APP_API_WRITES. Such a write with no usable
   App credential, or whose repository is named in a form that cannot be read,
   is refused with the message below and nothing is sent.
   Everything else reaches `gh` exactly as it was typed, with the environment
   it was typed in. No token is written to a file or to a terminal. */

import { execFile, spawn } from "node:child_process";
import { createHash, createSign } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
/* global ObjC, $, Ref -- macOS JavaScript bridge; never evaluated by Node. */

export const FORGE_APP_SECRET_SERVICE = "delegatus-github-app";
export const CREDENTIAL_ERRORS = Object.freeze({
  credential_backend_unavailable: "Enable a macOS default keychain and the system security/osascript tools, or install secret-tool and enable a Linux Secret Service session; other platforms are unsupported",
  credential_store_locked: "Unlock the credential store in its password manager, then retry",
  credential_access_denied: "Credential access was denied or cancelled; allow access from the Delegatus runtime in the password manager, then retry",
  credential_store_inaccessible: "The store is locked or access is denied; unlock it and allow runtime access in the password manager, then retry. No dialog was requested",
  credential_store_unresponsive: "The credential backend did not answer within its deadline; check the password manager and retry",
  credential_exists: "A registration already exists. Remove its service/account item manually in Keychain Access before registering again; see docs/guide/accounts-and-roles.md#register-the-first-github-app",
  registration_macos_only: "Automatic App registration is available on macOS only; on Linux, follow docs/guide/accounts-and-roles.md#manual-registration-on-linux",
  app_not_registered: "On macOS, run bun bin/forge-app-token.mjs app-register in the installation terminal; on Linux, follow docs/guide/accounts-and-roles.md#manual-registration-on-linux",
  credential_store_refused: "Check credential store access and runtime permissions, then retry",
  credential_too_large: "Use a credential smaller than 64 KiB; no credential was stored",
});
const credentialErrorCode = error => Object.hasOwn(CREDENTIAL_ERRORS, error?.message ?? "") ? error.message : null;
export const FORGE_APP_PERMISSIONS = Object.freeze({ contents: "write", pull_requests: "write", metadata: "read" });
/** What filing an issue needs, asked for on its own (#2518): the token that
    files one approved report can do nothing else, and a push token never
    carries it. An installation that was not granted `issues` is refused here. */
export const FORGE_APP_ISSUE_PERMISSIONS = Object.freeze({ issues: "write", metadata: "read" });
/** Confirm a pull request's landing and settle the issue it delivers. */
export const FORGE_APP_ISSUE_DELIVERY_PERMISSIONS = Object.freeze({ issues: "write", pull_requests: "read", metadata: "read" });
/** Read commit ancestry for a delivery collected on an integration branch. */
export const FORGE_APP_ISSUE_LANDING_PERMISSIONS = Object.freeze({ contents: "read", metadata: "read" });
export const FORGE_APP_USERNAME = "x-access-token";
/** Where a push to a declared repository is sent: the one URL base the App's
    credential helper answers. Joined so the source holds no address-shaped literal. */
export const FORGE_PUSH_BASE = [`https://${FORGE_APP_USERNAME}`, "github.com"].join("@");
/** This file's name, in `bin/` and in every copy the launch environment makes. */
export const HELPER_FILE = "forge-app-token.mjs";
/** Set by the launch environment: the directory holding the `gh` shim. */
export const FORGE_DIR_ENV = "LLV_AGENT_FORGE_DIR";
/** Set by the launch environment: the repositories this installation declared
    as App repositories, `owner/name` separated by commas. Empty or unset means
    none, and then nothing here changes any command. */
export const FORGE_REPOSITORIES_ENV = "LLV_AGENT_FORGE_REPOSITORIES";
/** Pinned by the launcher before an agent's configuration is sandboxed. */
export const FORGE_AUDIT_ENV = "LLV_AGENT_FORGE_AUDIT_FILE";
export const FORGE_PUSH_MINT_MARKER = "Delegatus App push: fresh installation token verified";

function tokenRecord(issued, purpose) {
  return { repository: issued.repository, expiresAt: issued.expiresAt, purpose,
    fingerprint: createHash("sha256").update(issued.token).digest("hex") };
}

async function recordToken(ports, issued, purpose, event, extra = {}) {
  await ports.audit({ version: 1, at: new Date(ports.now()).toISOString(), event,
    ...tokenRecord(issued, purpose), ...extra });
}

const API = "https://api.github.com/";
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const GH_REENTRY_REASON = "gh shim re-entry refused; a downstream gh command points back to the forge shim";

export class ForgeAppRefusal extends Error {
  constructor(repository, reason) {
    super(refusalMessage(repository, reason));
    this.name = "ForgeAppRefusal";
    this.reason = reason;
  }
}

/** The plain message every refused write ends with. */
export function refusalMessage(repository, reason) {
  return `Delegatus refused this GitHub write${repository ? ` to ${repository}` : ""}: ${reason}. `
    + "Agents and pipelines write to GitHub only as the Delegatus GitHub App and never with a person's credentials, so nothing was sent. "
    + "The operator can check that the App is installed on this repository and that the credential store is unlocked.";
}

/* A URL as git and `gh` read one: a scheme, an optional user and port, then
   the path; or the scp form. */
const REPOSITORY_URL = /^(?:(?:https?|ssh|git|git\+ssh|ssh\+git|git\+https):\/\/(?:[^@/]*@)?([^/:?#]+)(?::\d*)?\/|[^@/:]+@([^/:]+):)(.*)$/i;
/** github.com under every name `gh` reduces to it: the host or a subdomain of it. */
export const isGitHubHost = (host) => /^(?:[a-z0-9-]+\.)*github\.com$/i.test(host);

/** `owner/name` out of a slug, a GitHub URL of any scheme, or `host/owner/name`,
    read the way `gh` reads a repository: a user name and a port are dropped, a
    subdomain of github.com is github.com, and the path is decoded.
    Null for anything that is not a github.com repository. */
export function parseRepository(value) {
  if (typeof value !== "string") return null;
  let text = value.trim();
  const url = REPOSITORY_URL.exec(text);
  if (url) {
    if (!isGitHubHost(url[1] ?? url[2])) return null;
    text = url[3].replace(/[?#].*$/, "");
  } else if (text.split("/").length === 3) {
    const [host, ...rest] = text.split("/");
    if (!isGitHubHost(host)) return null;
    text = rest.join("/");
  }
  try { text = decodeURIComponent(text); } catch { return null; }
  text = text.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  return REPOSITORY.test(text) ? text : null;
}

const base64url = (value) => Buffer.from(value).toString("base64url");

/** A ten-minute App JWT, signed with the key from the credential store. */
export function appJwt(app, nowSeconds) {
  const message = `${base64url('{"alg":"RS256","typ":"JWT"}')}.${base64url(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: String(app.id) }))}`;
  const signer = createSign("RSA-SHA256");
  signer.update(message);
  return `${message}.${signer.sign(app.pem).toString("base64url")}`;
}

/** The declared App repositories an environment carries, lower-cased. */
export function declaredRepositories(env = {}) {
  return (env[FORGE_REPOSITORIES_ENV] ?? "").split(",").map((entry) => parseRepository(entry)?.toLowerCase()).filter(Boolean);
}

/** Whether `repository` is one this installation declared as an App repository. */
export function isDeclaredRepository(repository, env = {}) {
  const slug = parseRepository(repository)?.toLowerCase();
  return !!slug && declaredRepositories(env).includes(slug);
}

function sameRepository(left, right) {
  return typeof left === "string" && typeof right === "string" && left.toLowerCase() === right.toLowerCase();
}

export function missingPermissions(granted, required) {
  return Object.entries(required).filter(([name, level]) => !granted ||
    !(granted[name] === level || (level === "read" && granted[name] === "write"))).map(([name]) => name).sort();
}

function holdsRequiredPermissions(granted, required) {
  return missingPermissions(granted, required).length === 0;
}

function exactlyRequiredPermissions(granted, required) {
  return !!granted && typeof granted === "object"
    && Object.keys(granted).length === Object.keys(required).length
    && Object.entries(required).every(([name, level]) => granted[name] === level);
}

/**
 * One installation token for one repository, or a ForgeAppRefusal.
 *
 * The credential item is the App's registration as GitHub returned it plus the
 * `installation_id` the setup verified. The installation is read again on every
 * mint, so an uninstalled, suspended or re-pointed App is refused here rather
 * than discovered by a failed write, and the token is asked for this one
 * repository with the three permissions a forge write needs — whatever else
 * the installation can reach. `permissions` names another written set, such
 * as the one an issue needs; the token then carries exactly that set.
 * Git credentials opt into `workflows: write` when the installation grants it.
 *
 * @param {string} repository
 * @param {any} ports
 * @param {Readonly<Record<string, string>>} [permissions]
 * @param {boolean} [includeWorkflows]
 * @param {string} [purpose]
 * @param {number} [expectedRepositoryId]
 */
export async function mintInstallationToken(repository, ports, permissions = FORGE_APP_PERMISSIONS, includeWorkflows = false, purpose = "token command", expectedRepositoryId) {
  const slug = parseRepository(repository);
  if (!slug) throw new ForgeAppRefusal(null, "the target is not a github.com repository this installation can name");
  const refuse = (reason) => new ForgeAppRefusal(slug, reason);
  let app;
  try {
    const raw = await ports.readCredential(slug);
    if (!raw && ports.platform === "darwin") throw new Error("app_not_registered");
    app = raw ? JSON.parse(raw) : null;
  } catch (error) {
    if (error instanceof ForgeAppRefusal) throw error;
    const code = credentialErrorCode(error);
    if (code) throw refuse(`${code}: ${CREDENTIAL_ERRORS[code]}`);
    app = null;
  }
  if (!app || typeof app !== "object") throw refuse("no GitHub App credential is available for it");
  if (!Number.isSafeInteger(app.id) || typeof app.pem !== "string" || !app.pem.includes("PRIVATE KEY")) {
    throw refuse("the stored GitHub App credential is incomplete");
  }
  if (!Number.isSafeInteger(app.installation_id)) throw refuse("the GitHub App has no verified installation");
  let bearer;
  try {
    bearer = appJwt(app, Math.floor(ports.now() / 1000));
  } catch {
    throw refuse("the stored GitHub App key could not sign a request");
  }
  const call = async (method, target, options) => {
    let answer;
    try {
      answer = await ports.request(method, target, options);
    } catch {
      throw refuse("GitHub could not be reached to verify the App installation");
    }
    if (answer.status < 200 || answer.status >= 300) {
      // Only a fixed discriminator crosses stderr: GitHub's message can carry
      // credentials or private repository details. Inspect a bounded prefix.
      const message = typeof answer.body?.message === "string" ? answer.body.message.slice(0, 1024) : "";
      const rateLimited = answer.status === 403 && /rate.?limit|abuse detection/i.test(message);
      throw refuse(`GitHub answered HTTP ${answer.status}${rateLimited ? " (rate limited)" : ""} while verifying the App installation`);
    }
    return answer.body;
  };
  const [owner, name] = slug.split("/");
  const installation = await call("GET", `repos/${slug}/installation`, { token: bearer });
  if (includeWorkflows && installation?.permissions?.workflows === "write") {
    permissions = { ...permissions, workflows: "write" };
  }
  if (!installation || installation.id !== app.installation_id || installation.app_id !== app.id
    || !sameRepository(installation.account?.login, owner) || installation.suspended_at != null) {
    throw refuse("the GitHub App installation is missing, suspended, or differs from the verified one");
  }
  if (!holdsRequiredPermissions(installation.permissions, permissions)) {
    throw refuse(`the GitHub App installation is missing permissions: ${missingPermissions(installation.permissions, permissions).join(", ")}`);
  }
  const issued = await call("POST", `app/installations/${installation.id}/access_tokens`, {
    token: bearer, body: { repositories: [name], permissions },
  });
  if (!issued || typeof issued.token !== "string" || !issued.token) throw refuse("GitHub issued no installation token");
  const result = { token: issued.token, expiresAt: typeof issued.expires_at === "string" && Number.isFinite(Date.parse(issued.expires_at)) ? issued.expires_at : null, repository: slug };
  try {
    try { await recordToken(ports, result, purpose, "mint"); }
    catch { throw refuse("the App token lifecycle could not be recorded"); }
    if (!exactlyRequiredPermissions(issued.permissions, permissions)) throw refuse("the issued token carries unexpected permissions");
    const reach = await call("GET", "installation/repositories?per_page=100", { token: issued.token });
    if (reach?.total_count !== 1 || reach.repositories?.length !== 1 || !sameRepository(reach.repositories[0]?.full_name, slug)) {
      throw refuse("the issued token is not limited to this repository");
    }
    if (expectedRepositoryId !== undefined && reach.repositories[0]?.id !== expectedRepositoryId) {
      throw new Error("repository_identity_changed");
    }
  } catch (error) {
    await revokeInstallationToken(result, ports, purpose);
    throw error;
  }
  return result;
}

/** Best effort: a token nobody holds any more should not stay valid for an hour. */
export async function revokeInstallationToken(issued, ports, purpose = "token command") {
  let status = null;
  try { status = (await ports.request("DELETE", "installation/token", { token: issued.token })).status; }
  catch { /* Record an unknown outcome; it expires on its own. */ }
  try { await recordToken(ports, issued, purpose, "revoke", { status, revoked: status === 204 }); }
  catch { ports.stderr("Delegatus: the App token revocation could not be recorded.\n"); }
}

/** Only repository names and permission keys cross the helper's boundary. */
export function connectRepository(repository, owner) {
  const slug = parseRepository(owner && !repository.includes("/") ? `${owner}/${repository}` : repository);
  if (!slug || [".", ".."].includes(slug.split("/")[1]) ||
    (owner && !sameRepository(owner, slug.split("/")[0]))) return null;
  return slug;
}

/** @param {Readonly<Record<string, string>>} [value] */
export function connectPermissions(value = FORGE_APP_PERMISSIONS) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid_permissions");
  const entries = Object.entries(value);
  if (!entries.length || entries.length > 20 || entries.some(([key, level]) =>
    !/^[a-z][a-z_]{0,63}$/.test(key) || ["constructor", "prototype", "__proto__"].includes(key) ||
    !["read", "write"].includes(level) || (key === "metadata" && level !== "read"))) throw new Error("invalid_permissions");
  return Object.fromEntries(Object.entries({ metadata: "read", ...value }).sort(([a], [b]) => a.localeCompare(b)));
}

/** Read-only discovery unless store is supplied by the confirmed server row.
 * Context is the earlier discovery's public metadata; the credential and its
 * App identity are always read again inside this process. No API base override.
 */
export async function appConnect(repository, sources, ports, options = {}) {
  const slug = connectRepository(repository);
  if (!slug) throw new Error("invalid_repository");
  const permissions = connectPermissions(options.permissions);
  let app;
  // Prefer this repository's registration when repairing an existing item.
  for (const source of [...new Set([...sources.filter(source => sameRepository(source, slug)), ...sources])]) {
    try {
      const item = JSON.parse(await ports.readCredential(source));
      if (Number.isSafeInteger(item?.id) && typeof item.pem === "string" && item.pem.includes("PRIVATE KEY")) {
        app = item; break;
      }
    } catch (error) {
      if (credentialErrorCode(error)) throw error;
      // An incomplete item is not a source; provider output stays private.
    }
  }
  if (!app) throw new Error("app_not_registered");
  let bearer;
  try { bearer = appJwt(app, Math.floor(ports.now() / 1000)); }
  catch { throw new Error("app_credential_unavailable"); }
  const get = async (target, anonymous = false) => {
    let result;
    try { result = await ports.request("GET", target, anonymous ? {} : { token: bearer }); }
    catch { throw new Error("github_unreachable"); }
    if (![200, 404].includes(result.status)) throw new Error("github_unreachable");
    return result.status === 404 ? null : result.body;
  };
  const owner = slug.split("/")[0];
  let context = options.context;
  let registration;
  if (!context) {
    registration = await get("app");
    const account = await get(`users/${owner}`, true);
    if (registration?.id !== app.id || !/^[a-z0-9][a-z0-9-]*$/i.test(registration.slug ?? "") ||
      !Number.isSafeInteger(registration.owner?.id) || !/^[a-z0-9-]+$/i.test(registration.owner?.login ?? "") ||
      !Number.isSafeInteger(account?.id) || !sameRepository(account.login, owner)) throw new Error("github_unreachable");
    const publicApp = await get(`apps/${registration.slug}`, true);
    context = { appId: app.id, slug: registration.slug, accountId: account.id,
      accountType: account.type === "Organization" ? "orgs" : "users",
      settingsUrl: registration.owner.type === "Organization"
        ? `https://github.com/organizations/${registration.owner.login}/settings/apps/${registration.slug}`
        : `https://github.com/settings/apps/${registration.slug}`,
      prerequisite: !publicApp && account.id !== registration.owner.id ? "app_private" : "none" };
  }
  if (context.appId !== app.id || !Number.isSafeInteger(context.accountId)) throw new Error("app_credential_changed");
  const installation = await get(`repos/${slug}/installation`);
  if (options.expectedRepositoryId !== undefined) {
    if (!Number.isSafeInteger(options.expectedRepositoryId) || options.expectedRepositoryId <= 0) throw new Error("repository_identity_changed");
  }
  const accountInstallation = installation ?? await get(`${context.accountType}/${owner}/installation`);
  const validInstallation = (item) => item && Number.isSafeInteger(item.id) && item.app_id === app.id &&
    item.account?.id === context.accountId && sameRepository(item.account?.login, owner) && item.suspended_at == null;
  if (accountInstallation && !validInstallation(accountInstallation)) throw new Error("installation_mismatch");
  let pending = false;
  if (!accountInstallation) {
    for (let page = 1; page <= 3; page++) {
      const requests = await get(`app/installation-requests?per_page=100&page=${page}`);
      if (!Array.isArray(requests)) break;
      if (requests.some(item => item.account?.id === context.accountId)) { pending = true; break; }
      if (requests.length < 100) break;
    }
  }
  const missing = missingPermissions(accountInstallation?.permissions, permissions);
  if (missing.length && accountInstallation && !registration) registration = await get("app");
  if (registration && registration.id !== app.id) throw new Error("app_credential_changed");
  const missingApp = registration ? missingPermissions(registration.permissions, permissions) : [];
  const installLink = accountInstallation?.html_url;
  if (installLink && !safeGitHubLink(installLink)) throw new Error("github_unreachable");
  const result = { context, covered: !!installation, installationId: accountInstallation?.id ?? null,
    installationUrl: installLink ?? null, missingPermissions: missing, missingAppPermissions: missingApp, pending };
  if (options.store !== undefined) {
    if (options.expectedRepositoryId === undefined) throw new Error("repository_identity_changed");
    if (!validInstallation(installation) || installation.id !== options.store) throw new Error("installation_mismatch");
    if (missing.length) throw new Error(`missing_permissions: ${missing.join(",")}`);
    // Repository metadata needs repository authentication, including for private
    // repositories. Check the token's repository ID before writing a credential.
    // Until installation, the service binds discovery to its authenticated lookup.
    const credential = JSON.stringify({ ...app, installation_id: installation.id });
    const preflight = await mintInstallationToken(slug, { ...ports, readCredential: async repository => sameRepository(repository, slug) ? credential : null }, permissions, false, "repository connection proof", options.expectedRepositoryId);
    await revokeInstallationToken(preflight, ports, "repository connection proof");
    if (ports.platform === "darwin") {
      const existing = await ports.readCredential(slug);
      if (existing && existing !== credential) throw new Error("credential_exists");
      if (!existing) await ports.storeCredential(slug, credential);
    } else await ports.storeCredential(slug, credential);
    const issued = await mintInstallationToken(slug, ports, permissions, false, "repository connection proof", options.expectedRepositoryId);
    await revokeInstallationToken(issued, ports, "repository connection proof");
    result.proved = true;
  }
  return result;
}

/** Operator-only first registration. All network proof precedes the create-only
 * store; declaration follows the readback in the state-owning command. */
export async function registerApp(repository, id, pem, ports) {
  if (ports.platform !== "darwin") throw new Error("registration_macos_only");
  const slug = connectRepository(repository)?.toLowerCase();
  if (!slug) throw new Error("invalid_repository");
  if (!Number.isSafeInteger(id) || id <= 0 || typeof pem !== "string" || !pem.includes("PRIVATE KEY")) throw new Error("invalid_app_registration");
  if (await ports.readCredential(slug)) throw new Error("credential_exists");
  const discovery = await appConnect(slug, [slug], { ...ports, readCredential: async () => JSON.stringify({ id, pem }) });
  if (!discovery.covered || !Number.isSafeInteger(discovery.installationId)) throw new Error("installation_mismatch");
  const raw = JSON.stringify({ id, pem, installation_id: discovery.installationId });
  const issued = await mintInstallationToken(slug, { ...ports, readCredential: async () => raw }, FORGE_APP_PERMISSIONS, false, "App registration proof");
  await revokeInstallationToken(issued, ports, "App registration proof");
  await ports.storeCredential(slug, raw);
  if (await ports.readCredential(slug) !== raw) throw new Error("credential_store_refused");
  return { proved: true };
}

export function safeGitHubLink(value) {
  try {
    if (typeof value !== "string" || /[\s<>]/u.test(value) || [...value].some(char => char.charCodeAt(0) < 32)) return false;
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "github.com" && !url.username && !url.password && !url.port;
  } catch { return false; }
}

/* ── `gh` ─────────────────────────────────────────────────────────────────── */

/**
 * The kinds of GitHub write the App is permitted to make, which are the only
 * ones sent as the App. The list is explicit on purpose: a kind that is absent
 * (an issue, a workflow dispatch, a release, a comment) is not rerouted and
 * runs as it always did, because the App holds no permission for it and a
 * refusal would stop work that depends on it. Adding a kind here is a decision
 * about the App's permissions, never an inference from the command's shape.
 */
export const FORGE_APP_GH_COMMANDS = Object.freeze(["pr create", "pr edit", "pr merge", "pr update-branch"]);
/** The other names `gh` itself gives a covered command. */
const GH_COMMAND_ALIASES = Object.freeze({ "pr new": "pr create" });
/* `gh api` fills either spelling of a placeholder from the base repository. */
const REPOSITORY_SEGMENT = "(\\{owner\\}|:owner|[^/{}:]+)/(\\{repo\\}|:repo|[^/{}:]+)";
/** The same kinds through `gh api`, as method and REST path. */
export const FORGE_APP_API_WRITES = Object.freeze([
  Object.freeze({ method: "POST", path: new RegExp(`^repos/${REPOSITORY_SEGMENT}/pulls$`, "i") }),
  Object.freeze({ method: "PATCH", path: new RegExp(`^repos/${REPOSITORY_SEGMENT}/pulls/\\d+$`, "i") }),
  Object.freeze({ method: "PUT", path: new RegExp(`^repos/${REPOSITORY_SEGMENT}/pulls/\\d+/merge$`, "i") }),
  Object.freeze({ method: "PUT", path: new RegExp(`^repos/${REPOSITORY_SEGMENT}/pulls/\\d+/update-branch$`, "i") }),
]);

/* The flags that take a value, by command, so a flag's value is never read as
   the command, the pull request or the endpoint. Every other flag is a switch. */
const REPOSITORY_FLAGS = ["-R", "--repo"];
const VALUE_FLAGS = Object.freeze({
  "": new Set(REPOSITORY_FLAGS),
  api: new Set(["-X", "--method", "-H", "--header", "-f", "--raw-field", "-F", "--field", "--input", "-q", "--jq",
    "-t", "--template", "--hostname", "--cache", "-p", "--preview"]),
  "pr create": new Set([...REPOSITORY_FLAGS, "-a", "--assignee", "-B", "--base", "-b", "--body", "-F", "--body-file", "-H", "--head",
    "-l", "--label", "-m", "--milestone", "-p", "--project", "--recover", "-r", "--reviewer", "-T", "--template", "-t", "--title"]),
  "pr edit": new Set([...REPOSITORY_FLAGS, "--add-assignee", "--add-label", "--add-project", "--add-reviewer", "-B", "--base", "-b", "--body",
    "-F", "--body-file", "-m", "--milestone", "--remove-assignee", "--remove-label", "--remove-project", "--remove-reviewer", "-t", "--title"]),
  "pr merge": new Set([...REPOSITORY_FLAGS, "-A", "--author-email", "-b", "--body", "-F", "--body-file", "--match-head-commit", "-t", "--subject"]),
  "pr update-branch": new Set(REPOSITORY_FLAGS),
});
const API_BODY_FLAGS = ["-f", "--raw-field", "-F", "--field", "--input"];
const PASS = Object.freeze({ kind: "pass" });
const refuse = (reason) => ({ kind: "refuse", reason });

/** One command line read the way `gh` reads it: `--name=value`, `--name value`,
    `-n value`, `-nvalue` and switches run together, with `--` ending the flags. */
function readArgs(args, values) {
  const positional = [];
  const flags = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") { positional.push(...args.slice(index + 1)); break; }
    if (arg.startsWith("--")) {
      const cut = arg.indexOf("=");
      const name = cut < 0 ? arg : arg.slice(0, cut);
      flags.push([name, cut >= 0 ? arg.slice(cut + 1) : values.has(name) ? args[++index] ?? "" : null]);
    } else if (arg.startsWith("-") && arg.length > 1) {
      for (let at = 1; at < arg.length; at++) {
        const name = `-${arg[at]}`;
        if (!values.has(name)) { flags.push([name, null]); continue; }
        const joined = arg.slice(at + 1);
        flags.push([name, joined ? joined.replace(/^=/, "") : args[++index] ?? ""]);
        break;
      }
    } else positional.push(arg);
  }
  const last = (...names) => flags.findLast(([name]) => names.includes(name))?.[1] ?? null;
  return { positional, last, help: flags.some(([name]) => name === "--help" || name === "-h") };
}

/** The repository a pull request's URL names, read as `gh` reads it: by the
    start of its decoded path, whatever follows the number. Undefined when the
    argument is no such URL, null when it is one on another host. */
function pullRequestRepository(value) {
  const url = /^https?:\/\/(?:[^@/?#]*@)?([^/:?#]+)(?::\d*)?(\/[^?#]*)/i.exec(value);
  if (!url) return undefined;
  let route;
  try { route = decodeURIComponent(url[2]); } catch { return undefined; }
  const pull = /^\/([^/]+)\/([^/]+)\/pull\/\d+/.exec(route);
  if (!pull) return undefined;
  return isGitHubHost(url[1]) ? `${pull[1]}/${pull[2]}` : null;
}

/** A REST path as GitHub routes it: no query, each segment decoded, and dot
    segments and doubled slashes resolved. */
function restRoute(target) {
  const route = [];
  for (const raw of target.replace(/[?#].*$/, "").split("/")) {
    let segment = raw;
    try { segment = decodeURIComponent(raw); } catch { /* as written */ }
    if (segment === "..") route.pop();
    else if (segment && segment !== ".") route.push(segment);
  }
  return route.join("/");
}

/** Parse API flags once for write classification and engine read routing. */
export function readGhApiArgs(args) {
  return readArgs(args, VALUE_FLAGS.api);
}

function classifyApi(args, env) {
  const { positional, last, help } = readGhApiArgs(args);
  if (help) return PASS;
  const hostname = last("--hostname");
  if (hostname != null && !isGitHubHost(hostname)) return PASS;
  let target = positional[1] ?? "";
  const absolute = /^https?:\/\/(?:[^@/?#]*@)?([^/:?#]+)(?::\d*)?\/(.*)$/i.exec(target);
  if (absolute) {
    /* An absolute URL is sent where it points, and `gh` sends github.com's
       token to every name of that host. */
    if (!isGitHubHost(absolute[1])) return PASS;
    target = absolute[2];
  }
  target = target.replace(/^\/+/, "");
  /* The installation endpoints answer only an installation token: the batch
     lander's principal check reads one of them. */
  if (/^installation(?:\/|$|\?)/.test(target)) return { kind: "app", repository: null };
  const body = API_BODY_FLAGS.some((name) => last(name) != null);
  const effective = (last("-X", "--method") ?? (body ? "POST" : "GET")).toUpperCase();
  const route = restRoute(target);
  /* GitHub answers the same routes under a repository's number, which names a
     repository nothing here can read. */
  const numbered = /^repositories\/\d+(\/.*)$/i.exec(route);
  for (const write of FORGE_APP_API_WRITES) {
    if (write.method !== effective) continue;
    if (numbered && write.path.test(`repos/owner/name${numbered[1]}`)) {
      return refuse("it names its repository by number; name it as owner/name");
    }
    const match = write.path.exec(route);
    if (!match) continue;
    const [owner, name] = [match[1], match[2]];
    const placeholders = [owner, name].filter((part) => /^[{:]/.test(part)).length;
    /* Both placeholders are filled from the base repository, as `gh` fills
       them: GH_REPO, and the checkout when that is unset or empty. */
    if (placeholders === 2) return { kind: "app", repository: env.GH_REPO || null };
    if (placeholders === 1 || /[^A-Za-z0-9._-]/.test(owner + name)) {
      return refuse("its repository is named in a form Delegatus does not read; name it as owner/name");
    }
    return { kind: "app", repository: `${owner}/${name}` };
  }
  return PASS;
}

/**
 * What one `gh` invocation is: one of the covered kinds of write, which goes
 * out as the App when its repository is declared; a covered kind whose
 * repository is named in a way that cannot be read, which is refused; or
 * anything else, which passes through untouched. `repository` is null when the
 * command names none and `gh` would take it from the checkout. `gh` reads an
 * empty `--repo` and an empty GH_REPO as absent, in that order, so they are
 * absent here too.
 *
 * One action has one classification in every spelling `gh` accepts: the
 * command or its alias, a pull request given as its URL, a REST path or the
 * absolute URL of one, flags joined to their values, and either placeholder.
 */
export function classifyGh(args, env = {}) {
  const [command, sub] = readArgs(args, VALUE_FLAGS[""]).positional;
  if (!command) return PASS;
  if (command === "api") return classifyApi(args, env);
  const typed = `${command} ${sub ?? ""}`;
  const covered = GH_COMMAND_ALIASES[typed] ?? typed;
  if (!FORGE_APP_GH_COMMANDS.includes(covered)) return PASS;
  const { positional, last, help } = readArgs(args, VALUE_FLAGS[covered]);
  if (help) return PASS;
  /* A pull request given as its URL names its repository, before any flag. */
  const linked = covered === "pr create" ? undefined : pullRequestRepository(positional[2] ?? "");
  if (linked !== undefined) return linked === null ? PASS : { kind: "app", repository: linked };
  return { kind: "app", repository: last(...REPOSITORY_FLAGS) || env.GH_REPO || null };
}

/** Runs `gh` for an agent. Returns the exit status. */
export async function runGh(args, ports) {
  /* Shell aliases and extensions start new gh commands after reaching real gh.
     Track commands along this branch of the process tree, so a wrapper cycle
     repeats a command while a normal nested command can proceed. Hash argv to
     keep the inherited marker small and keep command contents out of it.
     Eight delegations also bound wrappers that change argv on every launch.
     The old boolean marker remains a refusal, including discovery subprocesses. */
  const inherited = ports.env.LLV_FORGE_GH_DELEGATED;
  const chain = inherited ? inherited.split(":") : ["v1"];
  const command = createHash("sha256").update(JSON.stringify(args)).digest("hex");
  if (chain[0] !== "v1" || chain.length > 8
    || chain.slice(1).some((entry) => !/^[a-f0-9]{64}$/.test(entry)) || chain.includes(command)) {
    ports.stderr(`Delegatus: ${GH_REENTRY_REASON}.\n`);
    return 1;
  }
  const delegatedEnv = { ...ports.env, LLV_FORGE_GH_DELEGATED: [...chain, command].join(":") };
  const gh = ports.findGh();
  if (!gh) {
    ports.stderr("Delegatus: the gh command line tool was not found on PATH.\n");
    return 127;
  }
  /* Keep the marker even when nothing is declared: wrappers can re-enter here. */
  if (declaredRepositories(ports.env).length === 0) return ports.exec(gh, args, delegatedEnv);
  const decision = classifyGh(args, ports.env);
  if (decision.kind === "refuse") {
    ports.stderr(`${refusalMessage(null, decision.reason)}\n`);
    return 1;
  }
  let named = null;
  if (decision.kind === "app" && decision.repository != null) named = parseRepository(decision.repository);
  else if (decision.kind === "app") {
    /* `gh` picks the base repository among the checkout's remotes. When the
       first is not declared and another is, which one it would write to is
       not settled here, so the command has to say. */
    let remotes;
    try { remotes = await ports.checkoutRepositories(); }
    catch (error) {
      ports.stderr(`${error instanceof ForgeAppRefusal ? error.message : refusalMessage(null, "checkout repository discovery failed")}\n`);
      return 1;
    }
    named = remotes[0] ?? null;
    if (named && !isDeclaredRepository(named, ports.env) && remotes.some((remote) => isDeclaredRepository(remote, ports.env))) {
      ports.stderr(`${refusalMessage(null, "this checkout has several GitHub remotes and one of them is an App repository; name the repository with --repo")}\n`);
      return 1;
    }
  }
  /* Not a covered kind, or not a declared repository: the command as typed,
     in the environment it was typed in. A named repository that reads as
     nothing is one `gh` reads as nothing on github.com either. */
  if (!named || !isDeclaredRepository(named, ports.env)) return ports.exec(gh, args, delegatedEnv);
  let issued;
  try {
    issued = await mintInstallationToken(named, ports, FORGE_APP_PERMISSIONS, false, "gh");
  } catch (error) {
    ports.stderr(`${error instanceof ForgeAppRefusal ? error.message : refusalMessage(named, "the GitHub App credential could not be used")}\n`);
    return 1;
  }
  /* The App token and nothing else: no inherited token of either spelling, and
     a configuration directory that holds no account. `gh` is never started for
     a covered write without the token in place. */
  const env = { ...delegatedEnv, GH_TOKEN: issued.token, GH_PROMPT_DISABLED: "1", GH_CONFIG_DIR: ports.emptyGhConfigDir() };
  for (const name of ["GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]) delete env[name];
  try {
    const status = await ports.exec(gh, args, env);
    /* Older `gh` reads a pull request's classic project cards before every
       edit and fails there, with any token. The REST form edits the same
       pull request and is a covered kind too. */
    if (status !== 0 && readArgs(args, VALUE_FLAGS[""]).positional.slice(0, 2).join(" ") === "pr edit") {
      ports.stderr(`Delegatus: if \`gh pr edit\` failed on a Projects query, this version of gh cannot edit a pull request;\`gh api -X PATCH repos/${named}/pulls/<number> -f title=… -F body=@file\` makes the same edit as the App.\n`);
    }
    return status;
  } finally {
    await revokeInstallationToken(issued, ports, "gh");
  }
}

/* ── git push ─────────────────────────────────────────────────────────────── */

/** Git's own options that take their value as the next argument. */
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--attr-source"]);
const URL_SHAPED = /^(?:[a-z][a-z0-9+.-]*:\/\/|[^@/:]+@[^/:]+:)/i;

/** Literal destination of the wrapper's App rewrite, if this URL needs one. */
export function appPushDestination(slug, env) {
  return slug && isDeclaredRepository(slug, env) ? `${FORGE_PUSH_BASE}/${slug}.git` : null;
}

/**
 * Runs `git` for an agent or the engine. Returns the exit status.
 *
 * The launch environment rewrites a declared repository's pushes to the App's
 * URL by prefix, which matches only the spellings it could write down ahead of
 * time. A push is the one moment the remotes it may use can be read, so here
 * each of them that names a declared repository in any other spelling (other
 * letter case, a user name or a port in the URL, another name of the host, an
 * explicit `pushurl`, a URL typed on the command line) gets a rewrite of that
 * exact spelling to the App's URL, for this one command. Git asks for a
 * credential before any hook runs, so a hook would be too late.
 *
 * Every command but `push`, and every push with nothing declared, is the
 * command as typed in the environment it was typed in.
 */
export async function runGit(args, ports) {
  const git = ports.findGit();
  if (!git) {
    ports.stderr("Delegatus: git was not found on PATH.\n");
    return 127;
  }
  let at = 0;
  while (at < args.length && args[at].startsWith("-")) at += GIT_VALUE_OPTIONS.has(args[at]) ? 2 : 1;
  if (args[at] !== "push" || declaredRepositories(ports.env).length === 0) return ports.exec(git, args, ports.env);
  const scope = args.slice(0, at);
  const typed = args.slice(at + 1).map((arg) => arg.replace(/^--repo=/, "")).filter((arg) => !arg.startsWith("-"));
  const entries = [];
  for (const spelled of new Set([...await ports.remoteUrls(git, scope), ...typed])) {
    if (!spelled || spelled.startsWith(`${FORGE_PUSH_BASE}/`)) continue;
    let slug = URL_SHAPED.test(spelled) ? parseRepository(spelled) : null;
    if (!slug && spelled.includes(":")) {
      /* A shorthand the checkout's own `insteadOf` expands to a GitHub URL. */
      const expanded = await ports.expandedUrl(git, scope, spelled);
      if (expanded && expanded !== spelled && URL_SHAPED.test(expanded)) slug = parseRepository(expanded);
    }
    const destination = appPushDestination(slug, ports.env);
    if (!destination) continue;
    /* Both keys, each for the whole spelling: the longest match wins, so a
       shorter rewrite of the operator's own cannot take the push elsewhere,
       and `insteadOf` is the one git applies to an explicit `pushurl`. */
    const target = `url.${destination}`;
    entries.push([`${target}.insteadOf`, spelled], [`${target}.pushInsteadOf`, spelled]);
  }
  if (entries.length === 0) return ports.exec(git, args, ports.env);
  const count = Number(ports.env.GIT_CONFIG_COUNT ?? 0);
  const from = Number.isSafeInteger(count) && count > 0 ? count : 0;
  const env = { ...ports.env, GIT_CONFIG_COUNT: String(from + entries.length) };
  entries.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${from + index}`] = key;
    env[`GIT_CONFIG_VALUE_${from + index}`] = value;
  });
  return ports.exec(git, args, env);
}

/* ── git's credential helper ──────────────────────────────────────────────── */

/**
 * Git's credential helper for the push URL a declared repository's pushes are
 * rewritten to, by the launch environment and by `runGit`. A refusal answers
 * `quit`, so git stops there instead of asking the next helper or a terminal.
 *
 * The rewrite matches by prefix, so a sibling repository whose name merely
 * starts with a declared one arrives here too. It is not declared: its push is
 * answered by the helpers git would have asked without this arrangement.
 */
export async function gitCredential(action, input, ports) {
  if (action !== "get") return 0;
  const fields = Object.fromEntries(input.split("\n").filter((line) => line.includes("=")).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  let named = null;
  try {
    if (fields.protocol !== "https" || (fields.host ?? "").toLowerCase() !== "github.com") {
      throw new ForgeAppRefusal(null, "the push does not go to github.com over HTTPS");
    }
    named = (fields.path ? parseRepository(fields.path) : null) ?? await ports.originRepository();
    if (!named) throw new ForgeAppRefusal(null, "the repository this push targets could not be determined");
    if (!isDeclaredRepository(named, ports.env)) {
      const own = await ports.ordinaryCredential(fields.path ?? "");
      if (own) ports.stdout(own);
      return 0;
    }
    const issued = await mintInstallationToken(named, ports, FORGE_APP_PERMISSIONS, true, "git push");
    try { await recordToken(ports, issued, "git push", "use"); }
    catch {
      await revokeInstallationToken(issued, ports, "git push");
      throw new ForgeAppRefusal(named, "the App token use could not be recorded");
    }
    ports.stderr(`${FORGE_PUSH_MINT_MARKER}\n`);
    /* Git's own field names, joined so no credential-shaped literal sits in the source. */
    ports.stdout(`${["username", FORGE_APP_USERNAME].join("=")}\n${["password", issued.token].join("=")}\n`);
    return 0;
  } catch (error) {
    ports.stderr(`${error instanceof ForgeAppRefusal ? error.message : refusalMessage(named, "the GitHub App credential could not be used")}\n`);
    ports.stdout("quit=true\n");
    return 1;
  }
}

/* ── The running process ──────────────────────────────────────────────────── */

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 15_000, maxBuffer: 1024 * 1024, ...options }, (error, stdout, stderr) => {
      // Discovery must preserve a nested shim's refusal instead of reading it
      // as a checkout with no remotes and passing the original write through.
      if (String(stderr).includes(GH_REENTRY_REASON)) { reject(new ForgeAppRefusal(null, GH_REENTRY_REASON)); return; }
      resolve(error ? null : String(stdout));
    });
  });
}

function sessionBusEnv(env) {
  if (env.DBUS_SESSION_BUS_ADDRESS || typeof process.getuid !== "function") return env;
  /* A spawned agent's environment is an allowlist and the bus address is not
     on it; the user's own bus lives at a fixed, user-owned path. */
  return { ...env, DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${process.getuid()}/bus` };
}

/** Bounded asynchronous Keychain access. Never forward child diagnostics or
 * an execFile error: both can contain the input supplied to the store. */
function runKeychainCommand(command, args, { input, ...options }) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { killSignal: "SIGKILL", maxBuffer: 1024 * 1024, ...options }, (error, stdout, stderr) => {
      if (String(stderr).includes(GH_REENTRY_REASON)) { reject(new ForgeAppRefusal(null, GH_REENTRY_REASON)); return; }
      resolve({ status: error ? typeof error.code === "number" ? error.code : null : 0, code: typeof error?.code === "string" ? error.code : undefined, stdout: String(stdout), stderr: String(stderr) });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

/** Also executed by the system JavaScript bridge. Keep this function pure so
 * empty paths, empty handles and every status can be exercised without macOS. */
export function keychainRequest(request, api) {
  if (typeof request.keychain !== "string" || !request.keychain.startsWith("/") || request.keychain.includes("\0")) return { error: "credential_backend_unavailable" };
  try {
    if (!api.exists(request.keychain) || api.disableInteraction() !== 0) return { error: "credential_backend_unavailable" };
    const opened = api.open(request.keychain);
    if (opened.status === -128) return { error: "credential_access_denied" };
    if ([-25293, -25308, -25315].includes(opened.status)) return { error: "credential_store_inaccessible" };
    if (opened.status !== 0 || !opened.handle) return { error: "credential_backend_unavailable" };
    const handle = opened.handle;
    const state = api.status(handle);
    if (state.status !== 0) return { error: "credential_store_inaccessible" };
    if (!state.unlocked) return { error: "credential_store_locked" };
    function checked(result) {
      if (result.status === 0) return result.value;
      if (result.status === -25300 && request.operation === "read") return null;
      if (result.status === -25299) throw new Error("credential_exists");
      if (result.status === -128) throw new Error("credential_access_denied");
      if ([-25293, -25308, -25315].includes(result.status)) throw new Error("credential_store_inaccessible");
      throw new Error("credential_store_refused");
    }
    const read = (service, account) => checked(api.read(handle, service, account));
    if (request.operation === "read") return { value: read(request.service, request.account) };
    if (request.operation === "write") { checked(api.create(handle, request.service, request.account, request.value)); return { value: null }; }
    return { error: "credential_store_refused" };
  } catch (error) {
    const code = error?.message;
    return { error: ["credential_access_denied", "credential_store_inaccessible", "credential_exists"].includes(code) ? code : "credential_store_refused" };
  }
}

/** Runs only inside osascript. No default-handle calls, unlocks, locks, deletes,
 * creation or search-list changes. Secrets and script travel only on stdin. */
function keychainAPI() {
  ObjC.import("Foundation"); ObjC.import("Security");
  const cf = value => ObjC.castRefToObject(value);
  function query(handle, service, account) {
    const q = $.NSMutableDictionary.alloc.init;
    q.setObjectForKey(cf($.kSecClassGenericPassword), cf($.kSecClass));
    q.setObjectForKey($(service), cf($.kSecAttrService));
    q.setObjectForKey($(account), cf($.kSecAttrAccount));
    q.setObjectForKey($.NSArray.arrayWithObject(cf(handle)), cf($.kSecMatchSearchList));
    return q;
  }
  return {
    exists: filename => {
      const attributes = $.NSFileManager.defaultManager.attributesOfItemAtPathError($(filename), null);
      return Boolean(attributes && ObjC.unwrap(attributes.objectForKey($.NSFileType)) === ObjC.unwrap($.NSFileTypeRegular));
    },
    disableInteraction: () => $.SecKeychainSetUserInteractionAllowed(false),
    open: filename => { const ref = Ref(); const status = $.SecKeychainOpen(filename, ref); return { status, handle: ref[0] }; },
    status: handle => { const flags = Ref(); const status = $.SecKeychainGetStatus(handle, flags); return { status, unlocked: Boolean(flags[0] & 1) }; },
    read: (handle, service, account) => {
      const q = query(handle, service, account), found = Ref();
      q.setObjectForKey(cf($.kCFBooleanTrue), cf($.kSecReturnData));
      const status = $.SecItemCopyMatching(q, found);
      return { status, value: status === 0 ? ObjC.unwrap($.NSString.alloc.initWithDataEncoding(cf(found[0]), $.NSUTF8StringEncoding)) : null };
    },
    create: (handle, service, account, value) => {
      const q = query(handle, service, account);
      q.removeObjectForKey(cf($.kSecMatchSearchList));
      q.setObjectForKey(cf(handle), cf($.kSecUseKeychain));
      q.setObjectForKey($(value).dataUsingEncoding($.NSUTF8StringEncoding), cf($.kSecValueData));
      return { status: $.SecItemAdd(q, null), value: null };
    },
  };
}

/** @param {NodeJS.ProcessEnv} [env]
 * @param {string} [cwd]
 * @param {{platform?: string, credentialCommand?: typeof runKeychainCommand, keychainFile?: string}} [backend] */
export function productionPorts(env = process.env, cwd = process.cwd(), backend = {}) {
  const { platform = process.platform, credentialCommand = runKeychainCommand } = backend;
  const discoveryEnv = { ...env, LLV_FORGE_GH_DELEGATED: "1" };
  const keychainCall = async request => {
    const deadline = performance.now() + 2_000;
    const remaining = () => {
      const ms = Math.ceil(deadline - performance.now());
      if (ms <= 0) throw new Error("credential_store_unresponsive");
      return ms;
    };
    let selected = backend.keychainFile;
    const validPath = value => typeof value === "string" && value.trim() === value && path.isAbsolute(value) && !value.includes("\0");
    if (Object.hasOwn(backend, "keychainFile")) {
      if (!validPath(selected)) throw new Error("credential_backend_unavailable");
    } else {
      const result = await credentialCommand("/usr/bin/security", ["default-keychain", "-d", "user"], { env: discoveryEnv, input: undefined, timeout: remaining() });
      if (result.status === null && !["ENOENT", "ENOTDIR"].includes(result.code)) throw new Error("credential_store_unresponsive");
      if (result.status !== 0) throw new Error("credential_backend_unavailable");
      selected = result.stdout.trim().replace(/^"(.*)"$/, "$1");
    }
    if (!validPath(selected)) throw new Error("credential_backend_unavailable");
    const payload = { ...request, keychain: selected };
    const input = `const request = ${JSON.stringify(payload)};\nJSON.stringify((${keychainRequest.toString()})(request, (${keychainAPI.toString()})()));\n`;
    const result = await credentialCommand("/usr/bin/osascript", ["-l", "JavaScript", "-"], { env: discoveryEnv, input, timeout: remaining() });
    if (["ENOENT", "ENOTDIR"].includes(result.code)) throw new Error("credential_backend_unavailable");
    if (result.status === null) throw new Error("credential_store_unresponsive");
    if (result.status !== 0) throw new Error("credential_store_refused");
    let decoded;
    try { decoded = JSON.parse(result.stdout); } catch { throw new Error("credential_store_refused"); }
    if (decoded.error) throw new Error(credentialErrorCode({ message: decoded.error }) ?? "credential_store_refused");
    return decoded.value;
  };
  const credential = async (repository, value) => {
    if (platform !== "darwin") throw new Error("credential_backend_unavailable");
    validate(repository);
    if (value !== undefined && Buffer.byteLength(value) > 64 * 1024) throw new Error("credential_too_large");
    return keychainCall({ operation: value === undefined ? "read" : "write", service: FORGE_APP_SECRET_SERVICE,
      account: value === undefined ? repository : repository.toLowerCase(), value });
  };
  const originRepository = async () => parseRepository((await run("git", ["remote", "get-url", "origin"], { cwd, env: discoveryEnv }))?.trim() ?? "");
  /* The checkout's GitHub repositories in the order `gh` prefers them as the
     base: one marked by `gh repo set-default`, then upstream, github, origin. */
  const checkoutRepositories = async () => {
    const remotes = [];
    for (const line of ((await run("git", ["remote", "-v"], { cwd, env: discoveryEnv })) ?? "").split("\n")) {
      const match = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line);
      const slug = match ? parseRepository(match[2]) : null;
      if (slug) remotes.push([match[1], slug]);
    }
    const rank = (name) => ["origin", "github", "upstream"].indexOf(name);
    remotes.sort((left, right) => rank(right[0]) - rank(left[0]));
    const chosen = [];
    for (const line of ((await run("git", ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"], { cwd, env: discoveryEnv })) ?? "").split("\n")) {
      const match = /^remote\.(.+)\.gh-resolved\s+(\S+)$/.exec(line);
      const slug = !match ? null : match[2] === "base" ? remotes.find(([name]) => name === match[1])?.[1] : parseRepository(match[2]);
      if (slug) chosen.push(slug);
    }
    return [...new Set([...chosen, ...remotes.map(([, slug]) => slug)])];
  };
  /* The real tool of that name: the first on PATH outside this file's own directory. */
  const find = (name) => {
    const own = [env[FORGE_DIR_ENV], path.dirname(fileURLToPath(import.meta.url))].filter(Boolean).map((dir) => { try { return fs.realpathSync(dir); } catch { return dir; } });
    for (const dir of (env.PATH ?? "").split(path.delimiter)) {
      if (!dir) continue;
      let real = dir;
      try { real = fs.realpathSync(dir); } catch { continue; }
      if (own.includes(real)) continue;
      const candidate = path.join(dir, name);
      try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { /* next */ }
    }
    return null;
  };
  const validate = repository => {
    if (!REPOSITORY.test(repository) || connectRepository(repository) !== repository) throw new Error("invalid_repository");
  };
  return {
    env, platform,
    now: Date.now,
    audit: async (record) => {
      // The copied helper has no application imports. Launched commands get
      // the resolved state path; standalone commands must name their state.
      const file = env[FORGE_AUDIT_ENV] || (env.LLV_STATE_DIR && path.join(env.LLV_STATE_DIR, "forge-app-tokens.ndjson"));
      if (!file || !path.isAbsolute(file)) throw new Error("App token audit requires a resolved state path");
      await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const handle = await fs.promises.open(file, "a", 0o600);
      try { await handle.writeFile(`${JSON.stringify(record)}\n`); await handle.sync(); }
      finally { await handle.close(); }
    },
    originRepository,
    checkoutRepositories,
    /* The item is keyed by the repository as the origin spells it, which a
       caller's own spelling may differ from by case only. */
    readCredential: async (repository) => {
      const lookup = (name) => platform === "linux"
        ? run("secret-tool", ["lookup", "service", FORGE_APP_SECRET_SERVICE, "repository", name], { env: sessionBusEnv(discoveryEnv) })
        : credential(name);
      const direct = await lookup(repository);
      if (direct?.trim()) return direct;
      if (platform === "darwin" && repository !== repository.toLowerCase()) {
        const canonical = await lookup(repository.toLowerCase());
        if (canonical?.trim()) return canonical;
      }
      const origin = await originRepository();
      if (origin && origin !== repository && sameRepository(origin, repository)) {
        const found = await lookup(origin);
        if (found?.trim()) return found;
      }
      const declared = (env[FORGE_REPOSITORIES_ENV] ?? "").split(",").find(name => sameRepository(name, repository));
      return declared && declared !== repository && declared !== origin ? lookup(declared) : null;
    },
    storeCredential: (repository, value) => platform === "linux" ? new Promise((resolve, reject) => {
      const child = execFile("secret-tool", ["store", "--label=Delegatus GitHub App", "service", FORGE_APP_SECRET_SERVICE, "repository", repository],
        { env: sessionBusEnv(discoveryEnv), timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 1024 },
        error => error ? reject(new Error("credential_store_refused")) : resolve());
      child.stdin.on("error", () => {});
      child.stdin.end(value);
    }) : credential(repository, value),
    request: async (method, target, { token, body } = {}) => {
      const response = await fetch(API + target, {
        method,
        headers: {
          Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "Delegatus",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(30_000),
      });
      const text = await response.text();
      let parsed = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
      return { status: response.status, body: parsed };
    },
    /* What git's own helpers answer for an undeclared repository: `git
       credential fill` without the entries the launch added through the
       environment. Only the two fields git needs are passed on. */
    ordinaryCredential: (repositoryPath) => new Promise((resolve) => {
      const childEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/.test(name)));
      const child = spawn("git", ["credential", "fill"], { stdio: ["pipe", "pipe", "ignore"], env: { ...childEnv, GIT_TERMINAL_PROMPT: "0" }, cwd });
      let text = "";
      child.stdout.on("data", (chunk) => { text += chunk; });
      child.on("error", () => resolve(null));
      child.on("exit", (code) => {
        const kept = text.split("\n").filter((line) => /^(?:username|password)=/.test(line));
        resolve(code === 0 && kept.length === 2 ? `${kept.join("\n")}\n` : null);
      });
      child.stdin.on("error", () => {});
      child.stdin.end(`protocol=https\nhost=github.com\n${repositoryPath ? `path=${repositoryPath}\n` : ""}\n`);
    }),
    emptyGhConfigDir: () => path.join(env[FORGE_DIR_ENV] || path.dirname(fileURLToPath(import.meta.url)), "gh-config"),
    findGh: () => find("gh"),
    findGit: () => find("git"),
    /* Every URL a push from here may use, as the configuration spells it. */
    remoteUrls: async (git, scope) => ((await run(git, [...scope, "config", "--null", "--get-regexp", "^remote\\..*\\.(url|pushurl)$"], { cwd, env })) ?? "")
      .split("\0").map((entry) => entry.slice(entry.indexOf("\n") + 1)).filter(Boolean),
    expandedUrl: async (git, scope, spelled) => (await run(git, [...scope, "ls-remote", "--get-url", spelled], { cwd, env }))?.trim() || null,
    exec: (command, args, childEnv) => new Promise((resolve) => {
      const child = spawn(command, args, { stdio: "inherit", env: childEnv, cwd });
      child.on("error", () => resolve(127));
      child.on("exit", (code, signal) => resolve(signal ? 1 : code ?? 1));
    }),
    readStdin: async (limit = Infinity) => {
      let text = "";
      for await (const chunk of process.stdin) {
        text += chunk;
        if (Buffer.byteLength(text) > limit) throw new Error("credential_too_large");
      }
      return text;
    },
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  };
}

async function main(argv) {
  const [mode, ...rest] = argv;
  // A standalone invocation from bin/ is a state-owning tool. Copied helpers
  // receive the launcher's resolved audit path and never import the app.
  if (mode === "token" && !process.env[FORGE_AUDIT_ENV] && !process.env.LLV_STATE_DIR) {
    try {
      await import("../src/lib/state/owner/tool.ts");
      const { statePath } = await import("../src/lib/configDir.ts");
      process.env[FORGE_AUDIT_ENV] = statePath("forge-app-tokens.ndjson");
    } catch { /* A missing state path refuses a mint without exposing a token. */ }
  }
  const ports = productionPorts();
  if (mode === "app-register") {
    try {
      if (ports.platform !== "darwin") throw new Error("registration_macos_only");
      const flag = name => rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined;
      const repository = flag("--repository"), id = Number(flag("--app-id"));
      if (!repository || !connectRepository(repository) || !Number.isSafeInteger(id) || id <= 0 || process.stdin.isTTY || rest.length !== 4) throw new Error("invalid_app_registration");
      const { declareForgeAppRepository, forgeAppRepositories, registrationAuditPath } = fs.existsSync(new URL("../src/lib/forge/appRegistration.ts", import.meta.url))
        ? await import("../src/lib/forge/appRegistration.ts") : await import("../dist/app-registration.mjs");
      process.env[FORGE_AUDIT_ENV] = registrationAuditPath();
      process.env[FORGE_REPOSITORIES_ENV] = forgeAppRepositories().join(",");
      await registerApp(repository, id, await ports.readStdin(64 * 1024), ports);
      await declareForgeAppRepository(repository);
      ports.stdout("Delegatus: App credential verified, stored and repository declared. Start a new agent launch.\n");
      return 0;
    } catch (error) {
      const code = credentialErrorCode(error);
      const reason = code ? `${code}: ${CREDENTIAL_ERRORS[code]}` : "App registration failed. Check the App ID, PEM, installation permissions and state directory; see docs/guide/accounts-and-roles.md#register-the-first-github-app";
      ports.stderr(`Delegatus: ${reason}\n`);
      return 1;
    }
  }
  if (mode === "app-connect") {
    const flag = (name) => rest[rest.indexOf(name) + 1];
    try {
      const result = await appConnect(flag("--repository"), (flag("--from") ?? "").split(",").filter(Boolean), ports, {
        ...(rest.includes("--store") ? { store: Number(flag("--store")) } : {}),
        ...(rest.includes("--expected-repository-id") ? { expectedRepositoryId: Number(flag("--expected-repository-id")) } : {}),
        ...(rest.includes("--permissions") ? { permissions: JSON.parse(flag("--permissions")) } : {}),
        ...(rest.includes("--context") ? { context: JSON.parse(flag("--context")) } : {}),
      });
      ports.stdout(JSON.stringify(result) + "\n");
      return 0;
    } catch (error) {
      if (error instanceof ForgeAppRefusal) {
        const missing = /^the GitHub App installation is missing permissions: ([a-z][a-z_, ]{0,139})$/.exec(error.reason);
        ports.stderr(`Delegatus: ${missing ? `missing_permissions: ${missing[1].replaceAll(", ", ",")}` : `verification_failed: ${error.reason}`}\n`);
        return 1;
      }
      const reason = error?.message;
      // Never forward provider error text or child output.
      const safe = credentialErrorCode(error) ?? (/^(?:invalid_repository|invalid_permissions|app_credential_unavailable|github_unreachable|app_credential_changed|installation_mismatch|repository_identity_changed|missing_permissions: [a-z_, ]+)$/.test(reason ?? "")
        ? reason : "verification_failed");
      ports.stderr(`Delegatus: ${safe}\n`);
      return 1;
    }
  }
  if (mode === "gh") return runGh(rest, ports);
  if (mode === "git") return runGit(rest, ports);
  if (mode === "git-credential") return gitCredential(rest[0] ?? "", await ports.readStdin(), ports);
  if (mode === "token") {
    if (process.stdout.isTTY) {
      ports.stderr("Delegatus: capture the token; it is never shown on a terminal.\n");
      return 1;
    }
    const flag = rest.indexOf("--repository");
    try {
      const named = flag >= 0 ? rest[flag + 1] : await ports.originRepository();
      if (["--issues", "--issue-delivery", "--issue-landing"].filter(flag => rest.includes(flag)).length > 1) throw new ForgeAppRefusal(null, "conflicting token permission purposes");
      const permissions = rest.includes("--issue-landing") ? FORGE_APP_ISSUE_LANDING_PERMISSIONS
        : rest.includes("--issue-delivery") ? FORGE_APP_ISSUE_DELIVERY_PERMISSIONS
        : rest.includes("--issues") ? FORGE_APP_ISSUE_PERMISSIONS : FORGE_APP_PERMISSIONS;
      const issued = await mintInstallationToken(named ?? "", ports, permissions);
      ports.stdout(rest.includes("--json") ? `${JSON.stringify({ token: issued.token, expiresAt: issued.expiresAt })}\n` : `${issued.token}\n`);
      return 0;
    } catch (error) {
      ports.stderr(`${error instanceof ForgeAppRefusal ? error.message : refusalMessage(null, "the GitHub App credential could not be used")}\n`);
      return 1;
    }
  }
  ports.stderr(`usage: ${HELPER_FILE} token|app-connect|app-register|gh|git|git-credential\n`);
  return 2;
}

/* The command line entry runs only when this file itself was started: the
   launch code imports it for its constants, and a bundle that contains it is
   started under its own name. */
let invoked = false;
try {
  invoked = !!process.argv[1] && path.basename(process.argv[1]) === HELPER_FILE
    && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
} catch { invoked = false; }
/* No top-level await: the launch code imports this file. */
if (invoked) main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, () => { process.exitCode = 1; });
