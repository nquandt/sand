import type { NotifyEvent, TeamsNotifySettings } from "@sand/client-core/api.ts";
import { SandError } from "../contract/types.ts";

export interface NotifyClient {
  getNotifySettings(): Promise<TeamsNotifySettings>;
  putTeamsNotify(input: { url?: string; events?: NotifyEvent[]; text?: boolean }): Promise<TeamsNotifySettings>;
  testTeamsNotify(): Promise<{ status: number }>;
  deleteTeamsNotify(): Promise<TeamsNotifySettings>;
}

const HELP = 'use "sand notify", "sand notify teams set" (the URL on standard input), "sand notify teams test", or "sand notify teams off"';

/** Personal Teams Workflows configuration. The URL is read once and never printed. */
export async function notifyCommand(
  client: NotifyClient,
  args: string[],
  options: { json?: boolean; readUrl: (prompt: string) => Promise<string> },
  out: (line: string) => void = console.log,
): Promise<number> {
  const [channel, action, ...rest] = args;
  if (args.length === 0 || (channel === "teams" && action === undefined)) {
    if (args.length > 1 || channel && channel !== "teams") throw new SandError("invalid", HELP);
    const settings = await client.getNotifySettings();
    if (options.json) {
      out(JSON.stringify(settings, null, 2));
      return 0;
    }
    out(`Teams personal webhook: ${settings.url}${settings.host ? ` (${settings.host})` : ""}`);
    if (settings.defaultChannel) out("Deployment channel: active; no question text is sent there.");
    out(`Events: ${settings.events.length ? settings.events.join(", ") : "none"}`);
    out(`Question text: ${settings.text ? "on" : "off"}`);
    if (settings.lastError) out(`Last delivery status: ${settings.lastError}`);
    return 0;
  }
  if (channel !== "teams" || rest.length !== 0 || !action) throw new SandError("invalid", HELP);
  if (action === "set") {
    const url = (await options.readUrl("Teams Workflows webhook URL: ")).trim();
    if (!url) throw new SandError("invalid", "no Teams Workflows webhook URL was read from standard input");
    const settings = await client.putTeamsNotify({ url });
    out(options.json ? JSON.stringify(settings, null, 2) : `Stored the Teams webhook (${settings.host ?? "host hidden"}); the URL is sealed and will not be shown again.`);
    return 0;
  }
  if (action === "test") {
    const result = await client.testTeamsNotify();
    out(options.json ? JSON.stringify(result, null, 2) : `Teams test message sent (HTTP ${result.status}).`);
    return 0;
  }
  if (action === "off") {
    const settings = await client.deleteTeamsNotify();
    out(options.json ? JSON.stringify(settings, null, 2) : "Removed the personal Teams webhook.");
    return 0;
  }
  throw new SandError("invalid", HELP);
}
