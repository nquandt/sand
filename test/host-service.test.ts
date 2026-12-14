import { describe, expect, test } from "bun:test";
import { acceptNetworkReach, agentBroker, agentControlUrl, computerName, disableSteps, enableNotes, hostPlatform, hostUnsupported, NETWORK_REACH_REFUSED, networkReach, parseImages, revokedSteps, statusText, unknownSteps } from "../src/cli/host.ts";
import { SandError } from "../src/contract/types.ts";
import { agentArgv, installService, launchdPlist, removeService, retireService, servicePlan, systemdEnvironment, systemdUnit, systemdWord, windowsArg, windowsTask } from "../src/host/service.ts";

/** The service of the person for the local agent (docs/host-agent.md, section 6): the generated text and commands. */

const windows = { argv: agentArgv("C:\\Users\\Ann Lee\\.sand\\bin\\sand.exe", "B:/~BUN/root/sand.exe"), userHome: "C:\\Users\\Ann Lee", user: "CORP\\ann" };
const mac = { argv: agentArgv("/Users/ann/.sand/bin/sand", "/$bunfs/root/sand"), userHome: "/Users/ann", uid: 501, path: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" };
const linux = { argv: agentArgv("/home/ann/.bun/bin/bun", "/home/ann/src/sand/src/cli/main.ts", "/home/ann/other sand"), userHome: "/home/ann", path: "/usr/local/bin:/usr/bin" };

describe("the service of the local agent", () => {
  test("the argv: a compiled sand, or bun with main.ts; SAND_HOME as --sand-home", () => {
    expect(agentArgv("/x/sand", "/$bunfs/root/sand")).toEqual(["/x/sand", "host", "run"]);
    expect(linux.argv).toEqual(["/home/ann/.bun/bin/bun", "/home/ann/src/sand/src/cli/main.ts", "host", "run", "--sand-home", "/home/ann/other sand"]);
  });

  test("Windows: a scheduled task at the sign-in of the person, no elevation, no window, restart only after a failure", () => {
    const text = windowsTask(windows);
    expect(text).toBe(`<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>sand host: the local agent of sand (docs/host-agent.md). Remove it with "sand host disable".</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>CORP\\ann</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>CORP\\ann</UserId>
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
      <Arguments>--headless &quot;C:\\Users\\Ann Lee\\.sand\\bin\\sand.exe&quot; host run</Arguments>
    </Exec>
  </Actions>
</Task>
`);
    const plan = servicePlan("windows", windows);
    expect(plan.files).toEqual([{ path: expect.stringMatching(/\.sand[\\/]host[\\/]task\.xml$/), text, utf16: true }]);
    expect(plan.install).toEqual([
      ["schtasks", "/Create", "/TN", "sand host", "/XML", plan.files[0]!.path, "/F"],
      ["schtasks", "/Run", "/TN", "sand host"],
    ]);
    expect(plan.remove).toEqual([["schtasks", "/End", "/TN", "sand host"], ["schtasks", "/Delete", "/TN", "sand host", "/F"]]);
  });

  test("Windows command line quoting", () => {
    expect(windowsArg("plain")).toBe("plain");
    expect(windowsArg("a b")).toBe('"a b"');
    expect(windowsArg('say "hi"')).toBe('"say \\"hi\\""');
    expect(windowsArg("C:\\dir with space\\")).toBe('"C:\\dir with space\\\\"');
    expect(windowsArg("")).toBe('""');
  });

  test("macOS: a launchd agent of the person, with the PATH, restart only after a failure", () => {
    expect(launchdPlist(mac)).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.sand.host</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/ann/.sand/bin/sand</string>
    <string>host</string>
    <string>run</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key>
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
`);
    const plan = servicePlan("darwin", mac);
    expect(plan.files[0]!.path.replace(/\\/g, "/")).toBe("/Users/ann/Library/LaunchAgents/dev.sand.host.plist");
    expect(plan.install).toEqual([["launchctl", "bootout", "gui/501/dev.sand.host"], ["launchctl", "bootstrap", "gui/501", plan.files[0]!.path]]);
    expect(plan.remove).toEqual([["launchctl", "bootout", "gui/501/dev.sand.host"]]);
  });

  test("Linux: a systemd user unit, quoted, restart only after a failure and at most 5 in 10 minutes", () => {
    expect(systemdUnit(linux)).toBe(`[Unit]
Description=sand host: the local agent of sand (docs/host-agent.md)
StartLimitIntervalSec=600
StartLimitBurst=5

[Service]
Type=simple
ExecStart="/home/ann/.bun/bin/bun" "/home/ann/src/sand/src/cli/main.ts" "host" "run" "--sand-home" "/home/ann/other sand"
Environment="PATH=/usr/local/bin:/usr/bin"
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`);
    expect(systemdWord('a"b\\c%d$e')).toBe('"a\\"b\\\\c%%d$$e"');
    // Environment= does not expand "$": a PATH with "$" stays as it is.
    expect(systemdEnvironment('PATH=/opt/$x:/a"b%c')).toBe('"PATH=/opt/$x:/a\\"b%%c"');
    expect(systemdUnit({ ...linux, path: "/opt/$x/bin" })).toContain('Environment="PATH=/opt/$x/bin"\n');
    const plan = servicePlan("linux", linux);
    expect(plan.files[0]!.path.replace(/\\/g, "/")).toBe("/home/ann/.config/systemd/user/sand-host.service");
    expect(plan.install).toEqual([
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "sand-host.service"],
      ["systemctl", "--user", "restart", "sand-host.service"],
    ]);
    expect(plan.status).toEqual(["systemctl", "--user", "is-enabled", "sand-host.service"]);
    // After a revoke the agent disables the unit with no stop of itself.
    expect(plan.retire).toEqual([["systemctl", "--user", "disable", "sand-host.service"]]);
  });

  test("retire (after a revoke): Windows deletes the task, macOS only the file; then the files go", async () => {
    const { mkdtempSync, writeFileSync, existsSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    expect(servicePlan("windows", windows).retire).toEqual([["schtasks", "/Delete", "/TN", "sand host", "/F"]]);
    expect(servicePlan("darwin", mac).retire).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), "sand-retire-"));
    try {
      const file = join(dir, "sand-host.service");
      writeFileSync(file, "x");
      const ran: string[][] = [];
      await retireService({ files: [{ path: file, text: "x" }], install: [], remove: [], retire: [["systemctl", "--user", "disable", "u"]], status: [] }, async (argv) => {
        ran.push(argv);
        return { exitCode: 1, output: "no unit" };
      });
      expect(ran).toEqual([["systemctl", "--user", "disable", "u"]]);
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("install writes the files and runs the commands; a failed command stops it, except a bootout", async () => {
    const { mkdtempSync, readFileSync, existsSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const home = mkdtempSync(join(tmpdir(), "sand-svc-"));
    try {
      const ran: string[][] = [];
      const plan = servicePlan("windows", { ...windows, userHome: home });
      await installService(plan, async (argv) => (ran.push(argv), { exitCode: 0, output: "" }));
      const raw = readFileSync(plan.files[0]!.path);
      expect([...raw.subarray(0, 2)]).toEqual([0xff, 0xfe]);
      expect(raw.subarray(2).toString("utf16le")).toBe(plan.files[0]!.text);
      expect(ran).toEqual(plan.install);

      const failing = servicePlan("linux", { ...linux, userHome: home });
      await expect(installService(failing, async () => ({ exitCode: 1, output: "no user bus" }))).rejects.toThrow("no user bus");
      const darwin = servicePlan("darwin", { ...mac, userHome: home });
      await installService(darwin, async (argv) => ({ exitCode: argv[1] === "bootout" ? 3 : 0, output: "" }));

      await removeService(plan, async () => ({ exitCode: 1, output: "not there" }));
      expect(existsSync(plan.files[0]!.path)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the options of sand host enable", () => {
    expect(parseImages(undefined)).toEqual([]);
    expect(parseImages("ghcr.io/acme/dev:1, sand-base:latest")).toEqual(["ghcr.io/acme/dev:1", "sand-base:latest"]);
    expect(() => parseImages("--privileged")).toThrow("not an image name");
    expect(computerName(undefined, "ANN-PC")).toBe("ANN-PC");
    expect(computerName(" laptop ", "x")).toBe("laptop");
    expect(() => computerName("a\nb")).toThrow();
    expect(hostPlatform("win32")).toBe("windows");
    expect(hostPlatform("freebsd")).toBeNull();
  });
});

describe("sand host enable: the checks and the notes", () => {
  test("the control plane: https, or http on this computer only", () => {
    expect(agentControlUrl("https://sand.example.com")).toBe("https://sand.example.com");
    expect(agentControlUrl("http://localhost:8787")).toBe("http://localhost:8787");
    expect(agentControlUrl("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    expect(agentControlUrl("http://[::1]:8787")).toBe("http://[::1]:8787");
    expect(() => agentControlUrl("http://sand.example.com")).toThrow("https");
    expect(() => agentControlUrl("http://10.0.0.5:8787")).toThrow("https");
    expect(() => agentControlUrl("ftp://localhost")).toThrow("https");
    // Only an address of this computer: a name that starts with "127." is a name of a different host.
    expect(agentControlUrl("http://127.8.9.10:8787")).toBe("http://127.8.9.10:8787");
    for (const value of ["http://127.evil.example", "http://127.0.0.1.nip.io:8787", "http://localhost.evil.example", "http://128.0.0.1", "http://[::2]:8787", "http://0.0.0.0:8787"]) {
      expect(() => agentControlUrl(value)).toThrow("https");
    }
  });

  test("macOS with Intel is refused with the reason; Linux gets the note of loginctl enable-linger", () => {
    expect(hostUnsupported("darwin", "x64")).toContain("macOS with Intel");
    expect(hostUnsupported("darwin", "arm64")).toBeNull();
    expect(hostUnsupported("linux", "x64")).toBeNull();
    expect(hostUnsupported("win32", "x64")).toBeNull();
    expect(enableNotes("linux", "ann")).toEqual([expect.stringContaining("loginctl enable-linger ann")]);
    expect(enableNotes("windows", "ann")).toEqual([]);
    expect(enableNotes("darwin", "ann")).toEqual([]);
  });

  test("the steps of a revoke: stop the sandboxes, then the service, then the files; a failed step does not stop the rest", async () => {
    const steps: string[] = [];
    await revokedSteps({
      stopAll: async () => {
        steps.push("stop");
        throw new Error("no docker");
      },
      retire: async () => void steps.push("retire"),
      forget: () => void steps.push("forget"),
      log: (line) => void steps.push(`log: ${line}`),
    });
    expect(steps).toEqual(["stop", "log: the stop of the sandboxes failed: no docker", "retire", "forget"]);
  });

  test("sand host disable stops the sandboxes of the agent before the revoke; a failed revoke stops nothing else", async () => {
    const steps: string[] = [];
    const stopped = await disableSteps({
      removeService: async () => void steps.push("service"),
      stopAll: async () => (steps.push("stop"), ["sbx_1", "sbx_2"]),
      revoke: async () => {
        steps.push("revoke");
        throw new SandError("backend", "no network");
      },
      forget: () => void steps.push("forget"),
      log: (line) => void steps.push(`log: ${line}`),
      warn: (line) => void steps.push(`warn: ${line}`),
    });
    expect(stopped).toEqual(["sbx_1", "sbx_2"]);
    expect(steps).toEqual([
      "service", "stop", "log: Stopped the sandboxes of the agent: sbx_1, sbx_2.", "revoke",
      "warn: the control plane did not revoke this computer: no network. Revoke it in Settings of the web app.", "forget",
    ]);
    // A failed stop is a warning; the revoke and the delete of the files go on.
    const second: string[] = [];
    await disableSteps({
      removeService: async () => {},
      stopAll: async () => {
        throw new Error("no docker");
      },
      revoke: async () => void second.push("revoke"),
      forget: () => void second.push("forget"),
      log: () => {},
      warn: (line) => void second.push(`warn: ${line}`),
    });
    expect(second).toEqual([expect.stringContaining("warn: the stop of the sandboxes of the agent failed: no docker"), "revoke", "forget"]);
  });

  test("a computer that the control plane does not know: the sandboxes stop, the files stay, the person runs enable again", async () => {
    const lines: string[] = [];
    await unknownSteps({ stopAll: async () => ["sbx_1"], log: (line) => void lines.push(line) });
    expect(lines).toEqual(["stopped the sandboxes sbx_1", expect.stringContaining('Run "sand host enable" again')]);
    expect(statusText({ kind: "unknown" })).toContain('run "sand host enable" again');
    expect(statusText({ kind: "unauthorized", reason: "status 401 with no error code of sand" })).toBe("not reached (status 401 with no error code of sand)");
    expect(statusText({ kind: "revoked" })).toBe("revoked this computer");
  });

  test("the network reach: printed at each enable; accepted with the flag, a yes, or an earlier acceptance", async () => {
    const now = () => new Date("2026-12-14T10:00:00Z");
    const run = async (parts: { flag?: boolean; accepted?: string; tty?: boolean; answer?: boolean; docker?: boolean }) => {
      const printed: string[] = [];
      const asked: string[] = [];
      const result = await acceptNetworkReach({
        docker: parts.docker ?? false, flag: parts.flag ?? false, accepted: parts.accepted, tty: parts.tty ?? false, now,
        ask: async (question) => (asked.push(question), parts.answer ?? false),
        print: (line) => void printed.push(line),
      }).catch((error: unknown) => error);
      return { result, printed, asked };
    };
    const text = networkReach(false).join("\n");
    for (const part of ["the internet", "10.0.0.0/8", "192.168.0.0/16", "host.docker.internal", "Docker", "no limit"]) expect(text).toContain(part);
    expect(networkReach(true).join("\n")).toContain("the number of containers has no limit");

    // No terminal and no flag: refused, with the message, and no question.
    const refused = await run({});
    expect(refused.result).toBeInstanceOf(SandError);
    expect((refused.result as SandError).message).toBe(NETWORK_REACH_REFUSED);
    expect(refused.printed).toEqual(networkReach(false));
    expect(refused.asked).toEqual([]);
    // The flag: accepted now, no question.
    expect(await run({ flag: true })).toMatchObject({ result: "2026-12-14T10:00:00.000Z", asked: [] });
    // A terminal: the question; only a yes accepts.
    expect(await run({ tty: true, answer: true })).toMatchObject({ result: "2026-12-14T10:00:00.000Z", asked: [expect.stringContaining("[y/N]")] });
    expect((await run({ tty: true, answer: false })).result).toBeInstanceOf(SandError);
    // An earlier acceptance (computer.json): no question again, the first time stays.
    expect(await run({ accepted: "2026-12-01T08:00:00.000Z" })).toMatchObject({ result: "2026-12-01T08:00:00.000Z", asked: [] });
  });

  test("the Docker broker of the agent: off unless enable had --docker", () => {
    expect(agentBroker(null)).toBe(false);
    expect(agentBroker({})).toBe(false);
    expect(agentBroker({ docker: false })).toBe(false);
    expect(agentBroker({ docker: true })).toBeUndefined();
  });
});
