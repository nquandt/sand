import { feedNamesProblem, feedSelectionDeprecation } from "../contract/feeds.ts";
import { editProfile, PROFILE_KEYS, readConfig, useProfile } from "../client/config.ts";
import { parseEntry, type McpLayerEntry } from "../client/mcp-servers.ts";
import { SandError } from "../contract/types.ts";

/** Parse `--mcp <name>=<json>` values. */
export function parseMcpFlags(values: string[]): Record<string, McpLayerEntry> {
  const out: Record<string, McpLayerEntry> = {};
  for (const value of values) {
    const index = value.indexOf("=");
    if (index <= 0) throw new SandError("invalid", `--mcp needs <name>=<JSON entry>, not "${value}"`);
    const name = value.slice(0, index);
    let json: unknown;
    try {
      json = JSON.parse(value.slice(index + 1));
    } catch {
      throw new SandError("invalid", `--mcp ${name}: the entry is not correct JSON, for example '{"command":"my-mcp"}'`);
    }
    out[name] = parseEntry(name, json, { secrets: true, where: "--mcp" });
  }
  return out;
}

/** The MCP entries of a profile, checked. */
export function profileEntries(profileName: string, servers: Record<string, unknown> | undefined): Record<string, McpLayerEntry> {
  const out: Record<string, McpLayerEntry> = {};
  if (servers === undefined) return out;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    throw new SandError("invalid", `the profile "${profileName}": "mcpServers" must be a JSON object`);
  }
  for (const [name, entry] of Object.entries(servers)) {
    out[name] = parseEntry(name, entry, { secrets: true, where: `the profile "${profileName}"` });
  }
  return out;
}

const HELP = `Use:
  sand profile                              list the profiles
  sand profile show [<name>]                one profile as JSON
  sand profile use <name> | --off           set or clear the default profile of "sand new"
  sand profile set <name> <key> <value>     key: ${PROFILE_KEYS.join(", ")}, or env.<VAR>
                                            feeds (deprecated): names separated by commas (docs/package-feeds.md)
  sand profile unset <name> <key>
  sand profile mcp add <name> <server> <JSON entry>
  sand profile mcp rm <name> <server>
  sand profile rm <name>`;

/** `sand profile ...`. */
export function profileCommand(home: string, args: string[], options: { json: boolean; off: boolean }): number {
  const [action, name, ...rest] = args;
  const config = readConfig(home);
  if (action === undefined || action === "list") {
    const names = Object.keys(config.profiles ?? {}).sort();
    if (options.json) {
      console.log(JSON.stringify({ profile: config.profile ?? null, profiles: names }, null, 2));
      return 0;
    }
    if (names.length === 0) console.log('No profiles. Make one: sand profile mcp add <profile> <server> <JSON entry>, or sand profile set <profile> image <image>');
    for (const item of names) {
      const servers = Object.keys(config.profiles?.[item]?.mcpServers ?? {});
      console.log(`${item === config.profile ? "*" : " "} ${item}${servers.length ? `  mcp: ${servers.join(", ")}` : ""}`);
    }
    return 0;
  }
  if (action === "show") {
    const target = name ?? config.profile;
    if (!target) throw new SandError("invalid", "no default profile; use: sand profile show <name>");
    const profile = config.profiles?.[target];
    if (!profile) throw new SandError("not_found", `no profile "${target}"`);
    console.log(JSON.stringify(profile, null, 2));
    return 0;
  }
  if (action === "use") {
    if (options.off) useProfile(home, null);
    else {
      if (!name) throw new SandError("invalid", "use: sand profile use <name>, or sand profile use --off");
      useProfile(home, name);
    }
    console.log(options.off ? "No default profile." : `Default profile: ${name}`);
    return 0;
  }
  if (action === "rm") {
    if (!name) throw new SandError("invalid", "use: sand profile rm <name>");
    if (!config.profiles?.[name]) throw new SandError("not_found", `no profile "${name}"`);
    editProfile(home, name, () => null);
    return 0;
  }
  if (action === "set" || action === "unset") {
    const [key, value] = rest;
    if (!name || !key || (action === "set" && value === undefined)) throw new SandError("invalid", HELP);
    editProfile(home, name, (profile) => {
      if (key.startsWith("env.")) {
        const variable = key.slice(4);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) throw new SandError("invalid", `"${variable}" is not a variable name`);
        const env = { ...(profile.env ?? {}) };
        if (action === "set") env[variable] = value!;
        else delete env[variable];
        profile.env = env;
        if (Object.keys(env).length === 0) delete profile.env;
        return profile;
      }
      // "credentials" was a key until 0.12.0: "unset" removes it from an old profile; "set" fails.
      if (key === "credentials" && action === "set") throw new SandError("invalid", `the profile key "credentials" was removed in 0.12.0; the credentials mode follows the control plane address`);
      if (key !== "credentials" && !(PROFILE_KEYS as readonly string[]).includes(key)) throw new SandError("invalid", `unknown key "${key}"; use ${PROFILE_KEYS.join(", ")} or env.<VAR>`);
      const record = profile as Record<string, unknown>;
      if (action === "set" && key === "feeds") {
        const names = value!.split(",").map((item) => item.trim()).filter(Boolean);
        const problem = feedNamesProblem(names, '"feeds"');
        if (problem) throw new SandError("invalid", problem);
        console.error(feedSelectionDeprecation({ profile: name, feed: false, noDefaults: false }));
        record[key] = names;
      } else if (action === "set") record[key] = value;
      else delete record[key];
      return profile;
    });
    return 0;
  }
  if (action === "mcp") {
    const [sub, profileName, server, entry] = [name, ...rest];
    if ((sub !== "add" && sub !== "rm") || !profileName || !server || (sub === "add" && entry === undefined)) throw new SandError("invalid", HELP);
    editProfile(home, profileName, (profile) => {
      const servers = { ...(profile.mcpServers ?? {}) };
      if (sub === "rm") {
        if (!(server in servers)) throw new SandError("not_found", `the profile "${profileName}" has no MCP server "${server}"`);
        delete servers[server];
      } else {
        let json: unknown;
        try {
          json = JSON.parse(entry!);
        } catch {
          throw new SandError("invalid", `the entry is not correct JSON, for example '{"gateway":"default"}'`);
        }
        parseEntry(server, json, { secrets: true, where: `the profile "${profileName}"` });
        servers[server] = json;
      }
      profile.mcpServers = servers;
      if (Object.keys(servers).length === 0) delete profile.mcpServers;
      return profile;
    });
    return 0;
  }
  throw new SandError("invalid", HELP);
}
