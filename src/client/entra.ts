import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SandError } from "../contract/types.ts";
import { azureCliToken, type AzureCliSpawn } from "@sand/client-core/entra-token.ts";

/**
 * Entra access tokens for the engineer.
 *
 * The sources, in sequence:
 * 1. The environment variable that the caller names. An automatic job uses it.
 * 2. The sign-in of `sand` ("sand signin"), if the configuration has an Entra client ID.
 * 3. The Azure CLI (`az account get-access-token`), if it is installed.
 *
 * The sign-in gives one refresh token. `sand` keeps it in the credential store
 * of the operating system and gets an access token for each audience from it.
 * Entra extends the life of the refresh token at each use, thus an engineer
 * who uses `sand` does not sign in again.
 */

export interface TokenRequest {
  /** The audience, for example "api://<client ID>" or "https://management.azuredevcompute.io". */
  resource: string;
  /** An explicit delegated scope. Default: the audience's .default scope. */
  scope?: string;
  tenantId?: string;
  /** The name of an environment variable that can hold a token for this audience. */
  variable?: string;
}

/** The public client application of the `sand` CLI in the Entra tenant. */
export interface SignInSettings {
  clientId: string;
  tenantId: string;
  /** The sand home folder. It holds the access tokens (and the refresh token, if there is no credential store). */
  home: string;
}

interface Cached {
  token: string;
  /** Milliseconds from 1970. */
  expires: number;
}

interface CacheFile {
  account?: string;
  tokens: Record<string, Cached>;
}

interface TokenAnswer {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

const cache = new Map<string, Cached>();
const MARGIN_MS = 5 * 60_000;
const SERVICE = "sand";
/** The credential store of Windows refuses a value of more than about 2500 characters. */
const PART = 2000;
let signIn: SignInSettings | null = null;

/** Tell this module which Entra application the CLI uses. Without it, there is no sign-in. */
export function useSignIn(settings: SignInSettings | null): void {
  signIn = settings;
  cache.clear();
}

const authority = () => (process.env.SAND_ENTRA_AUTHORITY ?? "https://login.microsoftonline.com").replace(/\/$/, "");
const endpoint = (settings: SignInSettings, name: string) => `${authority()}/${settings.tenantId}/oauth2/v2.0/${name}`;
const scopeOf = (resource: string) => `${resource}/.default`;

/** The claims of a JWT. Empty if the token is not a JWT. */
function claims(token: string): { exp?: number; preferred_username?: string; name?: string } {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString());
  } catch {
    return {};
  }
}

/** The "exp" claim of a JWT in milliseconds from 1970. 0 if the token is not a JWT or has no "exp". */
export function jwtExpiry(token: string): number {
  const { exp } = claims(token);
  return typeof exp === "number" ? exp * 1000 : 0;
}

// ---------- storage ----------

const cachePath = (settings: SignInSettings) => join(settings.home, "entra-cache.json");
const refreshPath = (settings: SignInSettings) => join(settings.home, "entra-refresh");
const secretName = (settings: SignInSettings, part: number) => `entra:${settings.tenantId}:${settings.clientId}#${part}`;
/** SAND_ENTRA_STORE=file keeps the refresh token in a file (for a computer with no credential store). */
const useFile = () => process.env.SAND_ENTRA_STORE === "file";

function writePrivate(path: string, text: string): void {
  writeFileSync(path, text, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(path, 0o600);
}

function readCache(settings: SignInSettings): CacheFile {
  try {
    const value = JSON.parse(readFileSync(cachePath(settings), "utf8")) as CacheFile;
    if (value && typeof value.tokens === "object" && value.tokens !== null) return value;
  } catch {
    // No file or a damaged file: start again.
  }
  return { tokens: {} };
}

async function clearSecret(settings: SignInSettings, from: number): Promise<void> {
  for (let part = from; ; part++) {
    if (!(await Bun.secrets.delete({ service: SERVICE, name: secretName(settings, part) }))) return;
  }
}

async function saveRefresh(settings: SignInSettings, token: string): Promise<void> {
  if (!useFile()) {
    try {
      const parts = Math.ceil(token.length / PART);
      for (let part = 0; part < parts; part++) {
        const value = token.slice(part * PART, (part + 1) * PART);
        await Bun.secrets.set({ service: SERVICE, name: secretName(settings, part), value });
      }
      await clearSecret(settings, parts);
      rmSync(refreshPath(settings), { force: true });
      return;
    } catch {
      // No credential store (for example a Linux computer with no keyring). Use the file.
    }
  }
  writePrivate(refreshPath(settings), token);
}

async function loadRefresh(settings: SignInSettings): Promise<string | null> {
  if (existsSync(refreshPath(settings))) return readFileSync(refreshPath(settings), "utf8").trim() || null;
  if (useFile()) return null;
  try {
    let token = "";
    for (let part = 0; ; part++) {
      const value = await Bun.secrets.get({ service: SERVICE, name: secretName(settings, part) });
      if (!value) break;
      token += value;
    }
    return token || null;
  } catch {
    return null;
  }
}

// ---------- token endpoint ----------

class EntraRefusal extends Error {
  constructor(
    readonly code: string,
    description: string,
  ) {
    // The first line is the message. The other lines are trace IDs.
    super(description.split(/\r?\n/)[0] || code);
  }
}

async function post(settings: SignInSettings, name: string, form: Record<string, string>): Promise<TokenAnswer & Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetch(endpoint(settings, name), {
      method: "POST",
      body: new URLSearchParams({ client_id: settings.clientId, ...form }),
    });
  } catch (error) {
    throw new SandError("backend", `no connection to Entra (${authority()})`, { cause: error });
  }
  const answer = (await response.json().catch(() => ({}))) as TokenAnswer & Record<string, unknown>;
  if (!response.ok || answer.error) {
    throw new EntraRefusal(answer.error ?? `http_${response.status}`, answer.error_description ?? "");
  }
  return answer;
}

/** Keep the tokens of one answer. Return the access token. */
async function keep(settings: SignInSettings, resource: string, answer: TokenAnswer): Promise<Cached> {
  if (!answer.access_token) throw new SandError("backend", "Entra gave no access token");
  if (answer.refresh_token) await saveRefresh(settings, answer.refresh_token);
  const entry: Cached = {
    token: answer.access_token,
    expires: jwtExpiry(answer.access_token) || Date.now() + (answer.expires_in ?? 3600) * 1000,
  };
  const file = readCache(settings);
  if (answer.id_token) {
    const id = claims(answer.id_token);
    file.account = id.preferred_username ?? id.name ?? file.account;
  }
  file.tokens[`${settings.clientId} ${resource}`] = entry;
  writePrivate(cachePath(settings), JSON.stringify(file));
  return entry;
}

async function fromSignIn(settings: SignInSettings, resource: string, fresh: boolean, scope = scopeOf(resource)): Promise<Cached | null> {
  if (!fresh) {
    const held = readCache(settings).tokens[`${settings.clientId} ${scope}`];
    if (held && held.expires - MARGIN_MS > Date.now()) return held;
  }
  const refresh = await loadRefresh(settings);
  if (!refresh) return null;
  try {
    const answer = await post(settings, "token", {
      grant_type: "refresh_token",
      refresh_token: refresh,
      scope: `${scope} offline_access`,
    });
    return await keep(settings, scope, answer);
  } catch (error) {
    if (!(error instanceof EntraRefusal)) throw error;
    throw new SandError("backend", `Entra refused the sign-in of sand for ${resource}; run "sand signin". ${error.message}`);
  }
}

// ---------- sign-in ----------

export interface SignInOptions {
  /** The audiences that `sand` uses. The sign-in asks for the permissions of all of them. */
  resources: string[];
  /** Explicit delegated scopes keyed by audience; other audiences use .default. */
  scopes?: Readonly<Record<string, string>>;
  /** Use the device code flow: the engineer types a code in a browser on any device. */
  device?: boolean;
  /** Show a line of text to the engineer. */
  print: (line: string) => void;
  /** Open the address in the browser. The default starts the browser of the operating system. */
  open?: (url: string) => void;
}

function need(): SignInSettings {
  if (!signIn) {
    throw new SandError("invalid", 'no Entra application: set "entra.clientId" and "entra.tenantId" in config.json');
  }
  return signIn;
}

function openBrowser(url: string): void {
  const command =
    process.platform === "win32"
      ? ["rundll32", "url.dll,FileProtocolHandler", url]
      : process.platform === "darwin"
        ? ["open", url]
        : ["xdg-open", url];
  try {
    Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).unref();
  } catch {
    // The address is on the screen, thus the engineer can open it.
  }
}

async function deviceRound(settings: SignInSettings, scope: string, options: SignInOptions): Promise<TokenAnswer> {
  const start = (await post(settings, "devicecode", { scope })) as unknown as {
    device_code: string;
    user_code: string;
    verification_uri: string;
    expires_in: number;
    interval?: number;
  };
  options.print(`Open ${start.verification_uri} and type the code ${start.user_code}`);
  const end = Date.now() + start.expires_in * 1000;
  let wait = (start.interval ?? 5) * 1000;
  while (Date.now() < end) {
    await Bun.sleep(wait);
    try {
      return await post(settings, "token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: start.device_code,
      });
    } catch (error) {
      if (!(error instanceof EntraRefusal)) throw error;
      if (error.code === "slow_down") wait += 5000;
      else if (error.code !== "authorization_pending") throw error;
    }
  }
  throw new SandError("backend", "the sign-in code is too old; run the command again");
}

async function browserRound(settings: SignInSettings, scope: string, options: SignInOptions): Promise<TokenAnswer> {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  let finish: (value: { code?: string; error?: string }) => void = () => {};
  const result = new Promise<{ code?: string; error?: string }>((resolve) => (finish = resolve));
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      if (url.searchParams.get("state") !== state) return new Response("Not the sign-in of sand.", { status: 400 });
      const code = url.searchParams.get("code") ?? undefined;
      finish({ code, error: code ? undefined : (url.searchParams.get("error_description") ?? "no code") });
      return new Response(code ? "The sign-in of sand is complete. You can close this page." : "The sign-in of sand failed.");
    },
  });
  // Entra accepts each port for a "http://localhost" redirect address of a public client.
  const redirect = `http://localhost:${server.port}`;
  try {
    const url = `${endpoint(settings, "authorize")}?${new URLSearchParams({
      client_id: settings.clientId,
      response_type: "code",
      redirect_uri: redirect,
      scope,
      state,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
      prompt: "select_account",
    })}`;
    options.print("The browser opens for the sign-in. If it does not, open this address:");
    options.print(url);
    (options.open ?? openBrowser)(url);
    const timeout = Bun.sleep(5 * 60_000).then(() => ({ code: undefined, error: "no answer in 5 minutes" }));
    const { code, error } = await Promise.race([result, timeout]);
    if (!code) throw new SandError("backend", `the sign-in failed: ${(error ?? "").split(/\r?\n/)[0]}`);
    return await post(settings, "token", {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirect,
      code_verifier: verifier,
    });
  } finally {
    server.stop(true);
  }
}

/**
 * Sign in the engineer. Return the account name.
 * One round in the browser is sufficient if the tenant has the permissions for all audiences.
 * If an audience needs the approval of the engineer, there is one more round for it.
 */
export async function signInUser(options: SignInOptions): Promise<string> {
  const settings = need();
  const [first, ...others] = options.resources;
  if (!first) throw new SandError("invalid", "the sign-in needs one audience or more");
  const round = async (resource: string) => {
    const scope = `${options.scopes?.[resource] ?? scopeOf(resource)} offline_access openid profile`;
    try {
      const answer = await (options.device ? deviceRound : browserRound)(settings, scope, options);
      await keep(settings, options.scopes?.[resource] ?? scopeOf(resource), answer);
    } catch (error) {
      if (!(error instanceof EntraRefusal)) throw error;
      throw new SandError("backend", `Entra refused the sign-in: ${error.message}`);
    }
  };
  await round(first);
  for (const resource of others) {
    const refresh = await loadRefresh(settings);
    if (!refresh) throw new SandError("backend", "Entra gave no refresh token");
    try {
      const answer = await post(settings, "token", {
        grant_type: "refresh_token",
        refresh_token: refresh,
        scope: `${options.scopes?.[resource] ?? scopeOf(resource)} offline_access`,
      });
      await keep(settings, options.scopes?.[resource] ?? scopeOf(resource), answer);
    } catch (error) {
      if (!(error instanceof EntraRefusal)) throw error;
      options.print(`One more approval is necessary for ${resource}.`);
      await round(resource);
    }
  }
  cache.clear();
  return readCache(settings).account ?? "(no account name)";
}

/** Remove all tokens of the sign-in from this computer. */
export async function signOutUser(): Promise<void> {
  const settings = need();
  rmSync(cachePath(settings), { force: true });
  rmSync(refreshPath(settings), { force: true });
  cache.clear();
  if (!useFile()) await clearSecret(settings, 0).catch(() => {});
}

/** The account name of the sign-in. Null if there is no sign-in. */
export async function signedInAccount(): Promise<string | null> {
  if (!signIn || !(await loadRefresh(signIn))) return null;
  return readCache(signIn).account ?? "(no account name)";
}

// ---------- Azure CLI ----------

async function fromAzureCli(request: TokenRequest): Promise<Cached> {
  const hint = signIn ? 'run "sand signin"' : 'run "az login"';
  const variable = request.variable ? ` or set ${request.variable}` : "";
  try {
    const token = await azureCliToken(request.scope ?? scopeOf(request.resource), {
      ...(request.tenantId ? { tenantId: request.tenantId } : {}),
      commandInterpreter: process.platform === "win32",
      spawn: Bun.spawn as AzureCliSpawn,
    });
    return { token, expires: jwtExpiry(token) };
  } catch {
    throw new SandError("backend", `no Entra token for ${request.resource}: ${hint}${variable}.`);
  }
}

/** Get a token for the audience. With `fresh`, do not use a token that `sand` holds. */
export async function accessToken(request: TokenRequest, fresh = false): Promise<string> {
  const given = request.variable ? process.env[request.variable] : undefined;
  if (given) return given;
  const key = `${signIn?.clientId ?? "azure-cli"} ${request.tenantId ?? ""} ${request.scope ?? scopeOf(request.resource)}`;
  const held = cache.get(key);
  if (!fresh && held && held.expires - MARGIN_MS > Date.now()) return held.token;
  const next = (signIn ? await fromSignIn(signIn, request.resource, fresh, request.scope) : null) ?? (await fromAzureCli(request));
  cache.set(key, next);
  return next.token;
}
