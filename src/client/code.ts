import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SandError } from "../contract/types.ts";
import type { SandboxExec } from "./link.ts";

/**
 * The SSH access of "sand code" (see docs/web.md, "SSH and VS Code").
 *
 * All files are in SAND_HOME/ssh. sand does not change ~/.ssh:
 * - id_ed25519, id_ed25519.pub: the key of this computer for the SSH service of sandboxes.
 * - known_hosts: the host key of each sandbox, with the alias sand-<sandbox ID>.
 *   sand reads the host key through the backend (an authenticated channel).
 * - config: one "Host sand-<name>" block for each sandbox. The ProxyCommand is
 *   "sand ssh-proxy <name>": it goes through sand-link, never through a TCP port.
 */

const decoder = new TextDecoder();

export const sshFolder = (home: string) => join(home, "ssh");
export const sshConfigPath = (home: string) => join(sshFolder(home), "config");
export const sshHost = (name: string) => `sand-${name}`;

/** Make the SSH key of this computer if it does not exist. Return the public key (one line). */
export async function ensureClientKey(home: string, keygen = "ssh-keygen"): Promise<string> {
  const folder = sshFolder(home);
  mkdirSync(folder, { recursive: true });
  const key = join(folder, "id_ed25519");
  if (!existsSync(key)) {
    let child;
    try {
      child = Bun.spawn([keygen, "-q", "-t", "ed25519", "-N", "", "-C", "sand", "-f", key], { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
    } catch {
      throw new SandError("unsupported", "this computer has no ssh-keygen; install the OpenSSH client");
    }
    const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    if (code !== 0) throw new SandError("backend", `ssh-keygen failed: ${stderr.trim() || `exit code ${code}`}`);
  }
  return readFileSync(`${key}.pub`, "utf8").trim();
}

/**
 * Give the public key to the SSH service of the sandbox, and get its host key. Run it
 * after ensureLink, which starts the service. The arguments go as arguments, not in the script.
 * Output: the host public key.
 */
const PREPARE_SCRIPT =
  'd="$HOME/.sand/ssh"; ' +
  '[ -x /usr/sbin/sshd ] && [ -f "$d/host_ed25519.pub" ] || { echo "no SSH service" >&2; exit 7; }; ' +
  'grep -qxF -- "$1" "$d/authorized_keys" 2>/dev/null || printf "%s\\n" "$1" >>"$d/authorized_keys"; ' +
  'cat "$d/host_ed25519.pub"';

/** Return the host public key of the sandbox ("ssh-ed25519 AAAA..."). */
export async function prepareSandboxSsh(engine: SandboxExec, name: string, publicKey: string): Promise<string> {
  if (!/^ssh-ed25519 [A-Za-z0-9+/=]+( [^\r\n]*)?$/.test(publicKey)) throw new SandError("invalid", "the SSH key of this computer is not valid");
  const result = await engine.exec(name, { argv: ["sh", "-c", PREPARE_SCRIPT, "sh", publicKey], cwd: "/tmp" });
  if (result.exitCode === 7) {
    throw new SandError("unsupported", `the image of "${name}" has no SSH service; it needs the base image recipe 5. Build the image again, then make a new sandbox`);
  }
  if (result.exitCode !== 0) {
    throw new SandError("backend", `the SSH preparation failed: ${decoder.decode(result.stderr).trim() || `exit code ${result.exitCode}`}`);
  }
  const [type, key] = decoder.decode(result.stdout).trim().split(/\s+/);
  if (type !== "ssh-ed25519" || !key || !/^[A-Za-z0-9+/=]+$/.test(key)) throw new SandError("backend", "the sandbox gave no valid host key");
  return `${type} ${key}`;
}

/**
 * Write the host key of the sandbox to known_hosts. Return "same", "new" or "changed".
 * "changed": the file had a different key for the same sandbox ID.
 */
export function rememberHostKey(home: string, sandboxId: string, hostKey: string): "same" | "new" | "changed" {
  mkdirSync(sshFolder(home), { recursive: true });
  const path = join(sshFolder(home), "known_hosts");
  const alias = `sand-${sandboxId}`;
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((line) => line.trim() !== "") : [];
  const old = lines.find((line) => line.split(" ")[0] === alias);
  const line = `${alias} ${hostKey}`;
  if (old === line) return "same";
  writeFileSync(path, [...lines.filter((item) => item.split(" ")[0] !== alias), line].join("\n") + "\n");
  return old ? "changed" : "new";
}

/** Quote one word for an ssh_config file. "%" is a token character there. */
const quote = (word: string) => {
  if (/["\r\n]/.test(word)) throw new SandError("invalid", `the path ${word} cannot be in an SSH configuration`);
  const escaped = word.replace(/%/g, "%%");
  return /[\s#]/.test(escaped) || escaped === "" ? `"${escaped}"` : escaped;
};
/** A path for an ssh_config file: forward slashes also work on Windows. */
const sshPath = (path: string) => quote(path.replace(/\\/g, "/"));

/**
 * Write the block "Host sand-<name>" to SAND_HOME/ssh/config. The blocks of the
 * other sandboxes stay. `proxy` is the command that starts "sand ssh-proxy <name>".
 */
export function writeHostConfig(home: string, options: { name: string; sandboxId: string; proxy: string[] }): string {
  const folder = sshFolder(home);
  const host = sshHost(options.name);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(options.name)) throw new SandError("invalid", `the sandbox name "${options.name}" cannot be an SSH host name`);
  const block = [
    `Host ${host}`,
    `  HostName ${host}`,
    "  User sand",
    `  HostKeyAlias sand-${options.sandboxId}`,
    `  IdentityFile ${sshPath(join(folder, "id_ed25519"))}`,
    "  IdentitiesOnly yes",
    `  UserKnownHostsFile ${sshPath(join(folder, "known_hosts"))}`,
    "  StrictHostKeyChecking yes",
    "  PasswordAuthentication no",
    "  KbdInteractiveAuthentication no",
    "  ForwardAgent no",
    "  ForwardX11 no",
    "  ServerAliveInterval 30",
    // Each word of the command is a path or a word with no "\". Some ssh programs give the
    // command to a POSIX shell, which removes "\". Thus all words get forward slashes.
    `  ProxyCommand ${options.proxy.map(sshPath).join(" ")}`,
    "",
  ].join("\n");
  mkdirSync(folder, { recursive: true });
  const path = sshConfigPath(home);
  const text = existsSync(path) ? readFileSync(path, "utf8") : "# Made by sand (sand code). sand changes the blocks of its sandboxes.\n\n";
  // The blocks start at a line "Host ...". Replace the block of this host, keep the others.
  const parts = text.split(/^(?=Host )/m);
  const kept = parts.filter((part) => part.split("\n")[0]?.trim() !== `Host ${host}`);
  writeFileSync(path, [...kept.map((part) => part.replace(/\n*$/, "\n\n")), block].join(""));
  return path;
}

/** The command that runs this sand program again: the built program, or bun with the source file. */
export function sandCommand(built: boolean, execPath: string, script: string | undefined): string[] {
  return built || !script ? [execPath] : [execPath, script];
}
