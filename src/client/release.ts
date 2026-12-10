import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join, resolve } from "node:path";
import { SandError } from "../contract/types.ts";
import { type ReleaseManifest, type ReleaseTarget } from "../contract/release.ts";

/**
 * The installation of `sand` on a computer, and its update.
 *
 *   <home>/bin/sand                  the loader: the command on the PATH. An update does not change it.
 *   <home>/versions/<version>/sand   one complete program for each version
 *   <home>/current.json              the pointer: which version the loader starts
 *
 * The loader is a `sand` program too. At its start it reads the pointer and
 * starts the program of the current version. An update writes a new version
 * folder and then changes the pointer. Thus an update replaces no file that runs,
 * and a rollback is a change of the pointer.
 */

/** The format number of current.json. */
export const POINTER_SCHEMA = 1;
/** The loader sets this variable for the program that it starts. That program then does not look at the pointer. */
export const LOADED_VARIABLE = "SAND_LOADED";

export interface Pointer {
  schema: number;
  current: string;
  /** The version before the last update. Null: there is none. */
  previous: string | null;
}

const exe = (platform: string = process.platform) => (platform === "win32" ? "sand.exe" : "sand");
const same = (a: string, b: string) =>
  process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

export const binDir = (home: string) => join(home, "bin");
export const loaderPath = (home: string) => join(binDir(home), exe());
export const versionsDir = (home: string) => join(home, "versions");
export const programPath = (home: string, version: string) => join(versionsDir(home), version, exe());
const pointerPath = (home: string) => join(home, "current.json");

/** True: this process is one built program. False: `bun` runs the source. */
export function isBuilt(): boolean {
  return import.meta.path.includes("$bunfs") || import.meta.path.includes("~BUN");
}

export function readPointer(home: string): Pointer | null {
  try {
    const value = JSON.parse(readFileSync(pointerPath(home), "utf8")) as Partial<Pointer>;
    if (typeof value.current !== "string" || !/^[\w.-]+$/.test(value.current)) return null;
    return { schema: POINTER_SCHEMA, current: value.current, previous: typeof value.previous === "string" ? value.previous : null };
  } catch {
    return null;
  }
}

function writePointer(home: string, pointer: Pointer): void {
  // A rename puts the complete file in position. A reader never gets a part of it.
  const part = `${pointerPath(home)}.${process.pid}.part`;
  writeFileSync(part, JSON.stringify(pointer, null, 2) + "\n");
  renameSync(part, pointerPath(home));
}

/**
 * The program that the loader must start. Null: this process is the correct one.
 * `execPath` is the program of this process.
 */
export function loaderTarget(home: string, execPath: string, env: Record<string, string | undefined>): string | null {
  if (env[LOADED_VARIABLE]) return null;
  const pointer = readPointer(home);
  if (!pointer) return null;
  const path = programPath(home, pointer.current);
  if (!existsSync(path) || same(path, execPath)) return null;
  return path;
}

/** Start the program of the current version with the same arguments, and give its exit code. */
export async function runProgram(path: string, argv: string[]): Promise<number> {
  // The terminal sends Ctrl+C to the two processes. The program that does the work decides what to do with it.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    try {
      process.on(signal, () => {});
    } catch {
      // This system does not have the signal.
    }
  }
  const child = Bun.spawn([path, ...argv], {
    stdio: ["inherit", "inherit", "inherit"],
    env: { ...process.env, [LOADED_VARIABLE]: "1" },
  });
  return child.exited;
}

/** Delete the version folders that the pointer does not use. A file that runs stays (the delete fails). */
function prune(home: string, pointer: Pointer): void {
  let names: string[] = [];
  try {
    names = readdirSync(versionsDir(home));
  } catch {
    return;
  }
  for (const name of names) {
    if (name === pointer.current || name === pointer.previous) continue;
    try {
      rmSync(join(versionsDir(home), name), { recursive: true, force: true });
    } catch {
      // On Windows a program that runs cannot be deleted. The next update tries again.
    }
  }
}

function setCurrent(home: string, version: string): Pointer {
  const old = readPointer(home);
  const previous = old && old.current !== version && existsSync(programPath(home, old.current)) ? old.current : (old?.previous ?? null);
  const pointer: Pointer = { schema: POINTER_SCHEMA, current: version, previous: previous === version ? null : previous };
  writePointer(home, pointer);
  prune(home, pointer);
  return pointer;
}

function copyProgram(from: string, to: string): void {
  mkdirSync(join(to, ".."), { recursive: true });
  const part = `${to}.${process.pid}.part`;
  copyFileSync(from, part);
  chmodSync(part, 0o755);
  renameSync(part, to);
}

/** True: the folder of the loader is on the PATH. */
export function onPath(home: string, path: string = process.env.PATH ?? ""): boolean {
  return path.split(delimiter).some((entry) => entry !== "" && same(entry, binDir(home)));
}

/** Put the loader in position if it is not there. `execPath` must be a built `sand` program. */
function ensureLoader(home: string, execPath: string): boolean {
  if (existsSync(loaderPath(home))) return false;
  copyProgram(execPath, loaderPath(home));
  return true;
}

export interface InstallResult {
  version: string;
  previous: string | null;
  loader: string;
  /** True: this call made the loader. */
  loaderMade: boolean;
  onPath: boolean;
}

/**
 * Install the program of this process: copy it to its version folder, make the
 * loader, and point to the version. This needs no control plane.
 */
export function installSelf(home: string, execPath: string, version: string): InstallResult {
  const path = programPath(home, version);
  if (!existsSync(path)) copyProgram(execPath, path);
  const loaderMade = ensureLoader(home, execPath);
  const pointer = setCurrent(home, version);
  return { version, previous: pointer.previous, loader: loaderPath(home), loaderMade, onPath: onPath(home) };
}

/** The part of the control plane client that an update uses. */
export interface ReleaseSource {
  release(): Promise<ReleaseManifest>;
  downloadRelease(target: ReleaseTarget): Promise<Response>;
}

export interface UpdateResult extends InstallResult {
  /** False: the version was installed before this call. */
  changed: boolean;
}

/** Ask a program for its version. A different text or null: it did not start or gave no version. */
async function versionOf(path: string): Promise<string | null> {
  try {
    const child = Bun.spawn([path, "version", "--json"], {
      stdout: "pipe",
      stderr: "ignore",
      // No control plane address: the program must answer with no network.
      env: { ...process.env, [LOADED_VARIABLE]: "1", SAND_HOME: join(path, "..", ".check") },
    });
    const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    rmSync(join(path, "..", ".check"), { recursive: true, force: true });
    if (code !== 0) return `exit code ${code}`;
    return (JSON.parse(text) as { version?: string }).version ?? null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function sha256File(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
  return hasher.digest("hex");
}

/**
 * Get the version of `sand` that the control plane has, and point to it.
 * `execPath`: a built `sand` program that becomes the loader if there is none. Null: do not make a loader.
 */
export async function updateProgram(options: {
  home: string;
  source: ReleaseSource;
  target: ReleaseTarget;
  execPath: string | null;
  log?: (line: string) => void;
  /** Ask a program for its version. The default starts the program. */
  check?: (path: string) => Promise<string | null>;
}): Promise<UpdateResult> {
  const { home, source, target } = options;
  const log = options.log ?? (() => {});
  const manifest = await source.release();
  const program = manifest.targets[target];
  if (!program) throw new SandError("unsupported", `the release ${manifest.version} of the control plane has no program for ${target}`);
  const version = manifest.version;
  if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) throw new SandError("backend", `the release has the version "${version}", which is not a version number`);
  const path = programPath(home, version);
  const before = readPointer(home);
  let changed = false;

  if (!existsSync(path)) {
    log(`Download sand ${version} for ${target} (${(program.size / 1_000_000).toFixed(0)} MB).`);
    mkdirSync(join(path, ".."), { recursive: true });
    // The name keeps its ending: Windows starts only a file with the ending ".exe".
    const part = join(path, "..", `part-${process.pid}-${exe()}`);
    try {
      const response = await source.downloadRelease(target);
      const writer = Bun.file(part).writer();
      let size = 0;
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        writer.write(chunk);
        size += chunk.byteLength;
      }
      await writer.end();
      // The sum is of the file on the disk, not of the bytes from the network.
      const sum = await sha256File(part);
      if (size !== program.size || sum !== program.sha256.toLowerCase()) {
        throw new SandError("backend", `the download of sand ${version} is not correct (SHA-256 ${sum}, ${size} bytes). The installed version did not change.`);
      }
      chmodSync(part, 0o755);
      let told: string | null = null;
      // On Windows the system can hold a new program for a moment (for example a virus scan).
      for (let attempt = 0; attempt < 5 && told !== version; attempt += 1) {
        if (attempt > 0) await Bun.sleep(1000);
        told = await (options.check ?? versionOf)(part);
      }
      if (told !== version) {
        throw new SandError(
          "backend",
          `the new program does not start on this computer${told ? ` (its answer: ${told})` : ""}. The installed version did not change.`,
        );
      }
      renameSync(part, path);
    } finally {
      rmSync(part, { force: true });
    }
    changed = true;
  }
  if (before?.current !== version) changed = true;
  const loaderMade = options.execPath ? ensureLoader(home, options.execPath) : false;
  const pointer = setCurrent(home, version);
  return { version, previous: pointer.previous, loader: loaderPath(home), loaderMade, onPath: onPath(home), changed };
}

/** Point to the version from before the last update. */
export function rollbackProgram(home: string): Pointer {
  const pointer = readPointer(home);
  if (!pointer?.previous) throw new SandError("bad_state", "there is no version before this one on this computer");
  if (!existsSync(programPath(home, pointer.previous))) {
    throw new SandError("bad_state", `the program of sand ${pointer.previous} is not on this computer`);
  }
  const next: Pointer = { schema: POINTER_SCHEMA, current: pointer.previous, previous: pointer.current };
  writePointer(home, next);
  return next;
}

/** The text that tells the engineer how to put the loader on the PATH. */
export interface PathOptions {
  platform?: NodeJS.Platform;
  /** The home folder of the user. */
  userHome?: string;
  /** The value of SHELL. */
  shell?: string;
  /** Windows: the name of the user variable. A test uses a different name. */
  variable?: string;
}

/**
 * Put the folder of the loader on the PATH of new terminals.
 * Windows: the "Path" variable of the user account. Other systems: one line in the start file of the shell.
 * The answer tells where the change is, or null if the function cannot do it (then give the hint).
 */
export function addToPath(home: string, options: PathOptions = {}): string | null {
  const bin = binDir(home);
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    const variable = options.variable ?? "Path";
    const script =
      "$bin = $env:SAND_ADD_BIN; $name = $env:SAND_ADD_NAME; " +
      "$old = [Environment]::GetEnvironmentVariable($name, 'User'); " +
      "$parts = @(\"$old\" -split ';' | Where-Object { $_ -ne '' }); " +
      "if ($parts -notcontains $bin) { [Environment]::SetEnvironmentVariable($name, (($parts + $bin) -join ';'), 'User') }";
    const run = Bun.spawnSync(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...process.env, SAND_ADD_BIN: bin, SAND_ADD_NAME: variable },
      stdout: "ignore",
      stderr: "ignore",
    });
    return run.exitCode === 0 ? `the "${variable}" variable of your user account` : null;
  }
  const userHome = options.userHome ?? homedir();
  const shell = basename(options.shell ?? process.env.SHELL ?? "");
  const file =
    shell === "zsh" ? ".zshrc" : shell === "bash" ? (platform === "darwin" ? ".bash_profile" : ".bashrc") : shell === "fish" ? null : ".profile";
  if (!file) return null;
  const path = join(userHome, file);
  try {
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    if (!text.includes(bin)) {
      writeFileSync(path, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}\n# sand\nexport PATH="${bin}:$PATH"\n`);
    }
    return path;
  } catch {
    return null;
  }
}

export function pathHint(home: string): string {
  return process.platform === "win32"
    ? `Add this folder to the "Path" variable of your user account, then open a new terminal: ${binDir(home)}`
    : `Add this line to the start file of your shell, then open a new terminal: export PATH="${binDir(home)}:$PATH"`;
}
