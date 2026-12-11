/**
 * Get the pinned iroh-relay release binary of n0, the same version as the iroh crate of sand-iroh (Cargo.toml:
 * iroh =1.6.0), checked against its sha256. It goes to tools/sand-iroh/target/iroh-relay/ (not in Git). Since 0.32.0
 * neither the tests nor the relay image use it: the relay is tools/sand-relay (the iroh-relay crate of the same version
 * with the grant tokens). RELAY_VERSION is still the version of the relay image tag (scripts/deployment-config.ts).
 *
 *   bun tools/sand-iroh/fetch-relay.ts
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const RELAY_VERSION = "1.6.0";

/** The release files of iroh-relay v1.6.0 and their sha256. */
export const RELAY_FILES: Record<string, { file: string; sha256: string }> = {
  "win32-x64": { file: "iroh-relay-v1.6.0-x86_64-pc-windows-msvc.zip", sha256: "d7daf9a18ac12222cf64e020c5defaa2657f534bf3f41cb6e2e4d153065b0c61" },
  "linux-x64": { file: "iroh-relay-v1.6.0-x86_64-unknown-linux-musl.tar.gz", sha256: "273c04f3d7c1d6367276b6b08c84fc573c519233d3bfd6ae826d4b03e8d61167" },
  "linux-arm64": { file: "iroh-relay-v1.6.0-aarch64-unknown-linux-musl.tar.gz", sha256: "1085ee6a158a1aa83837e0a646e13342085581c2432191b3657bf60f953e93da" },
  "darwin-x64": { file: "iroh-relay-v1.6.0-x86_64-apple-darwin.tar.gz", sha256: "27fa0bee0e4f9aca95fe73a3053d38f6f190998189984efba0c7db9bfc1bbb61" },
  "darwin-arm64": { file: "iroh-relay-v1.6.0-aarch64-apple-darwin.tar.gz", sha256: "51c494224b2a8ce515bc8122f2545f02b4a8617f9343b1b31a232a3fa53604e0" },
};

/** Where the tests look for iroh-relay (or SAND_IROH_RELAY_BIN). */
export function relayPath(root: string): string {
  return join(root, "tools/sand-iroh/target/iroh-relay", process.platform === "win32" ? "iroh-relay.exe" : "iroh-relay");
}

export async function fetchRelay(root: string): Promise<string> {
  const target = relayPath(root);
  if (existsSync(target)) return target;
  const pin = RELAY_FILES[`${process.platform}-${process.arch}`];
  if (!pin) throw new Error(`no pinned iroh-relay for ${process.platform}-${process.arch}`);
  const url = `https://github.com/n0-computer/iroh/releases/download/v${RELAY_VERSION}/${pin.file}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: status ${response.status}`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== pin.sha256) throw new Error(`${pin.file}: the sha256 is ${sha256}, not the pinned ${pin.sha256}`);
  const dir = join(root, "tools/sand-iroh/target");
  mkdirSync(dir, { recursive: true });
  const work = mkdtempSync(join(dir, "relay-"));
  try {
    const archive = join(work, pin.file);
    writeFileSync(archive, bytes);
    // The tar of Windows (bsdtar) reads the zip; a GNU tar first on the PATH (Git Bash) does not.
    const tarProgram = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:/Windows", "System32", "tar.exe") : "tar";
    const tar = Bun.spawnSync([tarProgram, "-xf", pin.file], { cwd: work, stderr: "pipe" });
    if (tar.exitCode !== 0) throw new Error(`tar: ${new TextDecoder().decode(tar.stderr)}`);
    const name = process.platform === "win32" ? "iroh-relay.exe" : "iroh-relay";
    const found = [name, ...readdirSync(work).map((sub) => join(sub, name))].map((path) => join(work, path)).find((path) => existsSync(path));
    if (!found) throw new Error(`${pin.file} has no ${name}`);
    mkdirSync(join(dir, "iroh-relay"), { recursive: true });
    renameSync(found, target);
    return target;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const root = join(import.meta.dir, "../..");
  const path = await fetchRelay(root);
  const version = Bun.spawnSync([path, "--version"]).stdout.toString().trim();
  if (!version.includes(RELAY_VERSION)) throw new Error(`${path} is ${version}, not ${RELAY_VERSION}`);
  console.log(`${path}: ${version}`);
}
