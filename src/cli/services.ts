import type { ServiceGrant, ServiceList } from "@sand/client-core/api.ts";
import { SandError } from "../contract/types.ts";

/** The service-grant calls made by the CLI. */
export interface ServicesClient {
  listServices(): Promise<ServiceList>;
  grantService(appId: string): Promise<ServiceGrant>;
  revokeService(appId: string): Promise<void>;
}

export interface ServicesOptions {
  json?: boolean;
  now?: number;
}

/** Run `sand services`; args are the positionals after "services". */
export async function servicesCommand(
  client: ServicesClient,
  args: string[],
  options: ServicesOptions = {},
  out: (line: string) => void = console.log,
): Promise<number> {
  const [action = "list", ...rest] = args;
  if (action === "list") {
    if (rest.length > 0) throw new SandError("invalid", 'use "sand services list", "sand services grant <name|appId>", or "sand services revoke <name|appId>"');
    const list = await client.listServices();
    if (options.json) out(JSON.stringify(list, null, 2));
    else out(serviceTable(list, options.now ?? Date.now()));
    return 0;
  }

  if (action !== "grant" && action !== "revoke") {
    throw new SandError("invalid", 'use "sand services list", "sand services grant <name|appId>", or "sand services revoke <name|appId>"');
  }
  if (rest.length !== 1 || !rest[0]) {
    throw new SandError("invalid", `"sand services ${action}" needs a service name or app ID`);
  }

  const list = await client.listServices();
  const target = rest[0];
  const isAppId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(target);
  const service = isAppId ? list.services.find((item) => item.appId.toLowerCase() === target.toLowerCase()) : list.services.find((item) => item.name.toLowerCase() === target.toLowerCase());
  if (!isAppId && !service) throw new SandError("invalid", `no configured service named "${target}"`);
  const appId = service?.appId ?? target;
  const label = service?.name ?? appId;

  if (action === "grant") {
    const grant = await client.grantService(appId);
    if (options.json) out(JSON.stringify({ grant }, null, 2));
    else out(`Granted ${label} until ${date(grant.expiresAt)}.`);
  } else {
    await client.revokeService(appId);
    if (options.json) out(JSON.stringify({ appId, revoked: true }, null, 2));
    else out(`Revoked access for ${label}.`);
  }
  return 0;
}

export function serviceTable(list: ServiceList, now: number): string {
  const rows = [
    ...list.services.map((service) => [
      service.name,
      service.appId,
      service.modes.join(", "),
      grantState(service.grant, now),
      service.grant ? date(service.grant.expiresAt) : "-",
    ]),
    ...list.unlisted.map(({ appId, grant }) => ["(unlisted)", appId, "-", grantState(grant, now), date(grant.expiresAt)]),
  ];
  const headers = ["NAME", "APP ID", "MODES", "GRANT", "EXPIRES"];
  if (rows.length === 0) return `${headers.join("  ")}\n(no services configured)`;
  const widths = headers.map((header, i) => Math.max(header.length, ...rows.map((row) => row[i]!.length)));
  return [headers, ...rows].map((row) => row.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n");
}

function grantState(grant: ServiceGrant | null, now: number): string {
  if (!grant) return "not granted";
  if (grant.revokedAt) return "revoked";
  return Date.parse(grant.expiresAt) <= now ? "expired" : "active";
}

function date(value: string): string {
  return Number.isNaN(Date.parse(value)) ? value : new Date(value).toISOString().slice(0, 10);
}
