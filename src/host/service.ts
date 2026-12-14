/**
 * The service of the person for the local agent (docs/host-agent.md, section 6): a scheduled task at sign-in on
 * Windows, a launchd agent on macOS, a `systemd --user` unit on Linux. No administrator rights. The text of each is a
 * pure function, thus the tests check it; `installService` and `removeService` run the commands.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type ServicePlatform = "windows" | "darwin" | "linux";

export const TASK_NAME = "sand host";
export const LAUNCHD_LABEL = "dev.sand.host";
export const SYSTEMD_UNIT = "sand-host.service";

/** What the service starts, and for whom. */
export interface ServiceTarget {
  /** The program and its arguments, for example `[sand.exe, "host", "run"]`. */
  argv: string[];
  /** The home folder of the person (the folder of `~/.sand` is in it, or `SAND_HOME`). */
  userHome: string;
  /** Windows: `DOMAIN\user` of the person. */
  user?: string;
  /** macOS: the user ID of the person (for `gui/<uid>`). */
  uid?: number;
  /** The PATH of the person: launchd and systemd give a short PATH, and the agent needs the `docker` program. */
  path?: string;
}

export interface ServicePlan {
  /** The files to write. `utf16`: the file is UTF-16 LE with a byte order mark (the XML of `schtasks`). */
  files: { path: string; text: string; utf16?: boolean }[];
  /** The commands that install and start the service, in order. */
  install: string[][];
  /** The commands that stop and remove the service, in order. A failure of one is not fatal. */
  remove: string[][];
  /**
   * The commands that the agent itself runs after a revoke, before it stops with exit code 0: they take the service
   * out without a stop of the agent (the next sign-in does not start it). Then the files go.
   */
  retire: string[][];
  /** The command that tells if the service is there. Exit code 0: installed. */
  status: string[];
}

/** The program and the arguments of `sand host run` for this process (a compiled `sand`, or `bun main.ts`). */
export function agentArgv(execPath: string, main: string, home?: string): string[] {
  const program = /\.(ts|js)$/.test(main) ? [execPath, main] : [execPath];
  return [...program, "host", "run", ...(home ? ["--sand-home", home] : [])];
}

export function servicePlan(platform: ServicePlatform, target: ServiceTarget): ServicePlan {
  if (platform === "windows") return windowsPlan(target);
  if (platform === "darwin") return darwinPlan(target);
  return linuxPlan(target);
}

// ---------------------------------------------------------------------------------------------- Windows

const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/** One argument of a Windows command line (the rules of CommandLineToArgvW). */
export function windowsArg(value: string): string {
  if (value !== "" && !/[\s"]/.test(value)) return value;
  let out = '"';
  let slashes = 0;
  for (const char of value) {
    if (char === "\\") {
      slashes += 1;
      continue;
    }
    if (char === '"') out += "\\".repeat(slashes * 2 + 1) + '"';
    else out += "\\".repeat(slashes) + char;
    slashes = 0;
  }
  return `${out}${"\\".repeat(slashes * 2)}"`;
}

/**
 * The scheduled task: at the sign-in of the person, with the rights of the person (no elevation). `conhost.exe
 * --headless` runs the program with no window. Exit code 0 (a revoke) is not a failure, thus no restart.
 */
export function windowsTask(target: ServiceTarget): string {
  if (!target.user) throw new Error("the scheduled task needs the user name");
  const args = ["--headless", ...target.argv].map(windowsArg).join(" ");
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>sand host: the local agent of sand (docs/host-agent.md). Remove it with "sand host disable".</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${xml(target.user)}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xml(target.user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>conhost.exe</Command>
      <Arguments>${xml(args)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

function windowsPlan(target: ServiceTarget): ServicePlan {
  const file = join(target.userHome, ".sand", "host", "task.xml");
  return {
    files: [{ path: file, text: windowsTask(target), utf16: true }],
    install: [
      ["schtasks", "/Create", "/TN", TASK_NAME, "/XML", file, "/F"],
      ["schtasks", "/Run", "/TN", TASK_NAME],
    ],
    remove: [
      ["schtasks", "/End", "/TN", TASK_NAME],
      ["schtasks", "/Delete", "/TN", TASK_NAME, "/F"],
    ],
    // The task that runs now goes on until the agent stops.
    retire: [["schtasks", "/Delete", "/TN", TASK_NAME, "/F"]],
    status: ["schtasks", "/Query", "/TN", TASK_NAME],
  };
}

// ------------------------------------------------------------------------------------------------ macOS

/** The launchd agent: at load and at each sign-in; a restart only after a failure (`SuccessfulExit` false). */
export function launchdPlist(target: ServiceTarget): string {
  const strings = target.argv.map((arg) => `    <string>${xml(arg)}</string>`).join("\n");
  const env = target.path
    ? `  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(target.path)}</string>
  </dict>
`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${strings}
  </array>
${env}  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>60</integer>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`;
}

function darwinPlan(target: ServiceTarget): ServicePlan {
  if (target.uid === undefined) throw new Error("the launchd agent needs the user ID");
  const file = join(target.userHome, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  const domain = `gui/${target.uid}`;
  return {
    files: [{ path: file, text: launchdPlist(target) }],
    install: [
      // A second enable: take the old agent out first. Its failure (no agent) is not fatal; see installService.
      ["launchctl", "bootout", `${domain}/${LAUNCHD_LABEL}`],
      ["launchctl", "bootstrap", domain, file],
    ],
    remove: [["launchctl", "bootout", `${domain}/${LAUNCHD_LABEL}`]],
    // A `bootout` stops the agent itself: only the file goes. Exit code 0 is no failure (no restart), and with no file
    // the next sign-in does not load it.
    retire: [],
    status: ["launchctl", "print", `${domain}/${LAUNCHD_LABEL}`],
  };
}

// ------------------------------------------------------------------------------------------------ Linux

/**
 * One word of `ExecStart=`: in double quotes, with `\`, `"`, `%` and `$` escaped. systemd expands `$NAME` in a
 * command line, thus `$` becomes `$$`.
 */
export function systemdWord(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
}

/**
 * One value of `Environment=`: in double quotes, with `\`, `"` and `%` escaped. systemd does not expand `$` there: a
 * `$$` would stay two characters.
 */
export function systemdEnvironment(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;
}

/**
 * The user unit: at the start of the session of the person; a restart only after a failure, at most 5 in 10 minutes.
 * No `After=network-online.target`: a user unit cannot wait for a system target (the agent waits for the network).
 */
export function systemdUnit(target: ServiceTarget): string {
  return `[Unit]
Description=sand host: the local agent of sand (docs/host-agent.md)
StartLimitIntervalSec=600
StartLimitBurst=5

[Service]
Type=simple
ExecStart=${target.argv.map(systemdWord).join(" ")}
${target.path ? `Environment=${systemdEnvironment(`PATH=${target.path}`)}\n` : ""}Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`;
}

function linuxPlan(target: ServiceTarget): ServicePlan {
  const file = join(target.userHome, ".config", "systemd", "user", SYSTEMD_UNIT);
  return {
    files: [{ path: file, text: systemdUnit(target) }],
    install: [
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", SYSTEMD_UNIT],
      ["systemctl", "--user", "restart", SYSTEMD_UNIT],
    ],
    remove: [
      ["systemctl", "--user", "disable", "--now", SYSTEMD_UNIT],
      ["systemctl", "--user", "daemon-reload"],
    ],
    // No `--now`: that stops the agent itself. Exit code 0 is no failure (no restart).
    retire: [["systemctl", "--user", "disable", SYSTEMD_UNIT]],
    status: ["systemctl", "--user", "is-enabled", SYSTEMD_UNIT],
  };
}

// ------------------------------------------------------------------------------------------- the commands

export type CommandRunner = (argv: string[]) => Promise<{ exitCode: number; output: string }>;

export const runCommand: CommandRunner = async (argv) => {
  const child = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exitCode, output: `${stdout}${stderr}`.trim() };
};

/** Write the files and run the install commands. The `bootout` of macOS may fail (no agent yet). */
export async function installService(plan: ServicePlan, run: CommandRunner = runCommand): Promise<void> {
  for (const file of plan.files) {
    mkdirSync(dirname(file.path), { recursive: true });
    writeFileSync(file.path, file.utf16 ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(file.text, "utf16le")]) : file.text);
  }
  for (const argv of plan.install) {
    const result = await run(argv);
    if (result.exitCode !== 0 && argv[1] !== "bootout") throw new Error(`"${argv.join(" ")}" failed (exit code ${result.exitCode}): ${result.output}`);
  }
}

/** Run the remove commands and delete the files. A command that fails (nothing to remove) is not fatal. */
export async function removeService(plan: ServicePlan, run: CommandRunner = runCommand): Promise<void> {
  for (const argv of plan.remove) await run(argv);
  for (const file of plan.files) rmSync(file.path, { force: true });
}

/** After a revoke, in the agent: take the service out with no stop of the agent, then delete the files. */
export async function retireService(plan: ServicePlan, run: CommandRunner = runCommand): Promise<void> {
  for (const argv of plan.retire) await run(argv).catch(() => {});
  for (const file of plan.files) rmSync(file.path, { force: true });
}

/** True: the service is installed. */
export async function serviceInstalled(plan: ServicePlan, run: CommandRunner = runCommand): Promise<boolean> {
  return (await run(plan.status).catch(() => ({ exitCode: 1, output: "" }))).exitCode === 0;
}
