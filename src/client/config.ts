import { feedNamesProblem } from "../contract/feeds.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SandError } from "../contract/types.ts";
import { CONFIG_SCHEMA } from "../version.ts";

/**
 * The user configuration, in the file "config.json" in the sand home folder.
 * It holds no secrets, thus a control plane can sync it between computers later.
 */
export interface SandConfig {
  /** The format number of the file. Not there: 1. */
  schema?: number;
  omp?: {
    /**
     * Default models as "provider/model", in the sequence of priority.
     * A new OMP session uses the first entry whose provider has a login in the control plane.
     */
    defaultModels?: string[];
  };
  /** The control plane service (see docs/control-plane.md). The deploy script prints these values. */
  control?: {
    url?: string;
    clientId?: string;
    tenantId?: string;
    /** The API's delegated scope name. Default: sand.use. */
    scope?: string;
  };
  /**
   * The Entra application of the `sand` CLI (a public client). With it, "sand signin"
   * gets the Entra tokens and the Azure CLI is not necessary. The deploy script prints these values.
   */
  entra?: {
    clientId?: string;
    /** Default: "control.tenantId". */
    tenantId?: string;
  };
  /** The default profile of "sand new" (docs/mcp.md, "Profiles"). Not there: no profile. */
  profile?: string;
  /** Named sets of defaults for "sand new". */
  profiles?: Record<string, SandProfile>;
  /** Where the azure backend makes sandboxes. The SAND_AZURE_* variables have priority. */
  azure?: {
    subscription?: string;
    resourceGroup?: string;
    /** Name of the sandbox group. */
    group?: string;
    region?: string;
    /** Default disk image: a public disk name or a private disk ID. */
    image?: string;
  };
}

/** The defaults of "sand new" in one profile. A flag of the command wins. No secrets: secret values stay in the environment. */
export interface SandProfile {
  backend?: string;
  image?: string;
  harness?: string;
  env?: Record<string, string>;
  /** MCP entries (docs/mcp.md). */
  mcpServers?: Record<string, unknown>;
  /**
   * Deprecated since 0.25.0 (removed in a future release): feed names of the catalog of the control plane (docs/package-feeds.md).
   * They change only the public feeds of "sand new"; a sandbox gets the feeds with a credential without them.
   */
  feeds?: string[];
}

export const PROFILE_NAME = /^[a-z][a-z0-9-]{0,39}$/;
/** The keys of a profile that "sand profile set" changes. */
export const PROFILE_KEYS = ["backend", "image", "harness", "feeds"] as const;

export function configPath(home: string): string {
  return join(home, "config.json");
}

export function readConfig(home: string): SandConfig {
  const path = configPath(home);
  if (!existsSync(path)) return {};
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new SandError(
      "invalid",
      `the file ${path} is not correct JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SandError("invalid", `the file ${path} must hold a JSON object`);
  }
  const config = value as SandConfig;
  if (config.schema !== undefined && (!Number.isInteger(config.schema) || config.schema > CONFIG_SCHEMA)) {
    throw new SandError(
      "unsupported",
      `the file ${path} has the format number ${config.schema}, and this sand knows ${CONFIG_SCHEMA}. Run "sand update".`,
    );
  }
  for (const model of config.omp?.defaultModels ?? []) parseModel(model);
  if (config.profile !== undefined && typeof config.profile !== "string") {
    throw new SandError("invalid", `the file ${path}: "profile" must be the name of a profile`);
  }
  if (config.profiles !== undefined && (typeof config.profiles !== "object" || config.profiles === null || Array.isArray(config.profiles))) {
    throw new SandError("invalid", `the file ${path}: "profiles" must be a JSON object`);
  }
  return config;
}

/**
 * The profile for "sand new": the one that is asked for, else the default of the file. Null: no profile.
 * `--no-profile` gives `false`.
 */
export function selectProfile(config: SandConfig, asked: string | false | undefined): { name: string; profile: SandProfile } | null {
  if (asked === false) return null;
  const name = asked ?? config.profile;
  if (name === undefined) return null;
  const profile = config.profiles?.[name];
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
    const names = Object.keys(config.profiles ?? {});
    throw new SandError("not_found", `no profile "${name}" in config.json. ${names.length ? `Profiles: ${names.join(", ")}` : 'Make one with "sand profile mcp add" or "sand profile set"'}`);
  }
  if (profile.env !== undefined && (typeof profile.env !== "object" || profile.env === null || Object.values(profile.env).some((value) => typeof value !== "string"))) {
    throw new SandError("invalid", `the profile "${name}": "env" must be an object of strings`);
  }
  if (profile.feeds !== undefined) {
    const problem = feedNamesProblem(profile.feeds, `the profile "${name}": "feeds"`);
    if (problem) throw new SandError("invalid", problem);
  }
  return { name, profile };
}

/** Change the profiles with `change`, and write the file. A new name must be a profile name. */
export function editProfile(home: string, name: string, change: (profile: SandProfile) => SandProfile | null): SandConfig {
  if (!PROFILE_NAME.test(name)) throw new SandError("invalid", `"${name}" is not a profile name (a-z, 0-9 and -, at most 40)`);
  const config = readConfig(home);
  const profiles = { ...(config.profiles ?? {}) };
  const next = change({ ...(profiles[name] ?? {}) });
  if (next === null) {
    delete profiles[name];
    if (config.profile === name) delete config.profile;
  } else profiles[name] = next;
  config.profiles = profiles;
  writeConfig(home, config);
  return config;
}

/** Set the default profile. Null: no default. */
export function useProfile(home: string, name: string | null): SandConfig {
  const config = readConfig(home);
  if (name === null) delete config.profile;
  else {
    if (!config.profiles?.[name]) throw new SandError("not_found", `no profile "${name}" in config.json`);
    config.profile = name;
  }
  writeConfig(home, config);
  return config;
}

export function writeConfig(home: string, config: SandConfig): void {
  writeFileSync(configPath(home), `${JSON.stringify({ ...config, schema: CONFIG_SCHEMA }, null, 2)}\n`);
}

/** The answer of "GET /v1/setup" of a control plane. */
export interface ControlSetup {
  control: { clientId: string; tenantId: string; scope?: string };
  entra: { clientId: string; tenantId: string };
}

/**
 * Get the settings of a control plane and write them to the configuration.
 * The address is all that an engineer must know.
 */
export async function connectControl(home: string, address: string, fetcher: typeof fetch = fetch): Promise<SandConfig> {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new SandError("invalid", `"${address}" is not an address. Example: https://sand.example.com`);
  }
  const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new SandError("invalid", "the address of a control plane must start with https://");
  }
  let setup: ControlSetup | undefined;
  let problem = "no answer";
  // A service that sleeps needs some seconds for its start.
  for (let attempt = 0; attempt < 4 && !setup; attempt += 1) {
    try {
      const response = await fetcher(new URL("/v1/setup", url), { signal: AbortSignal.timeout(30_000) });
      if (response.status === 404) {
        throw new SandError("unsupported", `the control plane at ${url.origin} does not give the settings of the CLI. Ask your team for the "control" and "entra" values of config.json.`);
      }
      if (!response.ok) throw new Error(`status ${response.status}`);
      setup = (await response.json()) as ControlSetup;
    } catch (error) {
      if (error instanceof SandError) throw error;
      problem = error instanceof Error ? error.message : String(error);
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  const values = [setup?.control?.clientId, setup?.control?.tenantId, setup?.entra?.clientId, setup?.entra?.tenantId];
  if (!setup || values.some((value) => typeof value !== "string" || !/^[A-Za-z0-9.-]{1,80}$/.test(value)) ||
      (setup.control.scope !== undefined && (typeof setup.control.scope !== "string" || !/^[A-Za-z0-9_.-]{1,120}$/.test(setup.control.scope)))) {
    throw new SandError("backend", `cannot get the settings from ${url.origin} (${setup ? "the answer is not correct" : problem})`);
  }
  const config = readConfig(home);
  config.control = { url: url.origin, clientId: setup.control.clientId, tenantId: setup.control.tenantId,
    ...(setup.control.scope ? { scope: setup.control.scope } : {}) };
  config.entra = { clientId: setup.entra.clientId, tenantId: setup.entra.tenantId };
  writeConfig(home, config);
  return config;
}

/** Split "provider/model" into its two parts. */
export function parseModel(entry: string): { provider: string; model: string } {
  const index = typeof entry === "string" ? entry.indexOf("/") : -1;
  if (index <= 0 || index === entry.length - 1 || /\s/.test(entry)) {
    throw new SandError(
      "invalid",
      `a default model must be "provider/model", for example "github-copilot/gpt-6-luna"; not "${entry}"`,
    );
  }
  return { provider: entry.slice(0, index), model: entry.slice(index + 1) };
}

/** Replace the list of default models. One provider can have only one entry. */
export function setDefaultModels(home: string, entries: string[]): SandConfig {
  const seen = new Set<string>();
  for (const entry of entries) {
    const { provider } = parseModel(entry);
    if (seen.has(provider)) {
      throw new SandError("invalid", `the provider "${provider}" has more than one default model`);
    }
    seen.add(provider);
  }
  const config = readConfig(home);
  config.omp = { ...config.omp, defaultModels: entries };
  writeConfig(home, config);
  return config;
}

/** The first default model whose provider is in the list of providers with a login. */
export function chooseModel(config: SandConfig, providers: string[]): string | null {
  for (const entry of config.omp?.defaultModels ?? []) {
    if (providers.includes(parseModel(entry).provider)) return entry;
  }
  return null;
}
