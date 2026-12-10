export interface AzureCliSpawn {
  (
    command: string[],
    options: { stdin: "ignore"; stdout: "pipe"; stderr: "ignore" },
  ): { stdout: ReadableStream<Uint8Array>; exited: Promise<number> };
}

export interface AzureCliTokenOptions {
  tenantId?: string;
  /** Sand CLI can ask the Windows command interpreter to launch az.cmd. */
  commandInterpreter?: boolean;
  spawn: AzureCliSpawn;
}

/** Obtain an access token without exposing the process output or diagnostics. */
export async function azureCliToken(scope: string, options: AzureCliTokenOptions): Promise<string> {
  const args = ["az", "account", "get-access-token", "--scope", scope];
  if (options.tenantId) args.push("--tenant", options.tenantId);
  args.push("--query", "accessToken", "-o", "tsv");
  const command = options.commandInterpreter ? ["cmd", "/c", ...args] : args;
  try {
    const child = options.spawn(command, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    const token = stdout.trim();
    if (exitCode !== 0 || !token) throw new Error("no token");
    return token;
  } catch {
    throw new Error("Azure CLI did not return an access token");
  }
}
