#!/usr/bin/env bun
/**
 * Build the `sand` programs and the chat bridge of one release.
 *
 *   bun scripts/build-release.ts [--out <folder>] [--targets linux-x64,windows-x64] [--no-bridge]
 *
 * The result is the folder `dist/release/<version>` with one program for each
 * target and the file `manifest.json` (version, commit, SHA-256 and size of each program).
 * The build is a cross build: one computer makes the programs for all targets.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  BRIDGE_BUNDLE_FILE,
  BRIDGE_BUNDLE_MIN_IMAGE,
  BRIDGE_FILE,
  BRIDGE_MIN_IMAGE,
  MANIFEST_FILE,
  RELEASE_SCHEMA,
  RELEASE_TARGETS,
  isReleaseTarget,
  releaseFile,
  type ReleaseManifest,
} from "../src/contract/release.ts";
import { VERSION } from "../src/version.ts";
import { nativeEmbedPlugin, ompPackageDir } from "./embed-native.ts";

const root = join(import.meta.dir, "..");
const { values } = parseArgs({
  options: { out: { type: "string" }, targets: { type: "string" }, "no-bridge": { type: "boolean" } },
});
const targets = (values.targets ?? RELEASE_TARGETS.join(",")).split(",").map((text) => {
  const target = text.trim();
  if (!isReleaseTarget(target)) throw new Error(`unsupported release target: ${target}`);
  return target;
});
const out = values.out ?? join(root, "dist", "release", VERSION);
mkdirSync(out, { recursive: true });

if (targets.some((target) => !existsSync(ompPackageDir(root, `pi-natives-${target.replace("windows-", "win32-")}`)))) {
  const install = Bun.spawn(["bun", "install", "--frozen-lockfile", "--os", "*", "--cpu", "*"], { cwd: root, stdout: "inherit", stderr: "inherit" });
  if (await install.exited !== 0) throw new Error("cannot install pinned cross-platform native addons");
}

async function sha256(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
  return hasher.digest("hex");
}

const commit = (await Bun.$`git -C ${root} rev-parse HEAD`.nothrow().quiet().text()).trim() || null;
const manifest: ReleaseManifest = {
  schema: RELEASE_SCHEMA,
  version: VERSION,
  commit,
  builtAt: new Date().toISOString(),
  targets: {},
};

for (const target of targets) {
  const file = releaseFile(target);
  const path = join(out, file);
  const nativeDir = mkdtempSync(join(tmpdir(), "sand-native-build-"));
  try {
    const build = await Bun.build({
      entrypoints: [join(root, "src", "cli", "main.ts")],
      compile: { target: `bun-${target}` as Bun.Build.CompileTarget, outfile: path },
      plugins: [await nativeEmbedPlugin(root, target, nativeDir)],
    });
    if (!build.success) throw new AggregateError(build.logs, `release build failed for ${target}`);
  } finally {
    rmSync(nativeDir, { recursive: true, force: true });
  }
  const size = statSync(path).size;
  manifest.targets[target] = { file, sha256: await sha256(path), size };
  console.log(`${file}  ${(size / 1_000_000).toFixed(0)} MB  ${manifest.targets[target]!.sha256}`);
}

// The chat bridge for sandboxes (linux-x64, as in the image). The build puts the version in the program: the
// bridge tells it to the control plane, which then knows when a sandbox runs an old bridge.
if (!values["no-bridge"]) {
  const path = join(out, BRIDGE_FILE);
  const build = await Bun.build({
    entrypoints: [join(root, "src", "bridge", "main.ts")],
    compile: { target: "bun-linux-x64-baseline", outfile: path },
    define: { "process.env.SAND_BRIDGE_VERSION": JSON.stringify(VERSION) },
  });
  if (!build.success) throw new AggregateError(build.logs, "release build failed for the bridge");
  const size = statSync(path).size;
  manifest.bridge = { file: BRIDGE_FILE, sha256: await sha256(path), size, minImage: BRIDGE_MIN_IMAGE };
  console.log(`${BRIDGE_FILE}  ${(size / 1_000_000).toFixed(0)} MB  ${manifest.bridge.sha256}  (image ${BRIDGE_MIN_IMAGE} or newer)`);
  // The same bridge for the Bun of the image: a download of about 0.1 MB in place of about 100 MB.
  const bundle = await Bun.build({
    entrypoints: [join(root, "src", "bridge", "main.ts")],
    target: "bun",
    minify: true,
    define: { "process.env.SAND_BRIDGE_VERSION": JSON.stringify(VERSION) },
  });
  if (!bundle.success || bundle.outputs.length !== 1) throw new AggregateError(bundle.logs, "release build failed for the bridge bundle");
  const bundlePath = join(out, BRIDGE_BUNDLE_FILE);
  await Bun.write(bundlePath, bundle.outputs[0]!);
  const bundleSize = statSync(bundlePath).size;
  manifest.bridge.bundle = { file: BRIDGE_BUNDLE_FILE, sha256: await sha256(bundlePath), size: bundleSize, minImage: BRIDGE_BUNDLE_MIN_IMAGE };
  console.log(`${BRIDGE_BUNDLE_FILE}  ${(bundleSize / 1000).toFixed(0)} kB  ${manifest.bridge.bundle.sha256}  (image ${BRIDGE_BUNDLE_MIN_IMAGE} or newer)`);
}

await Bun.write(join(out, MANIFEST_FILE), JSON.stringify(manifest, null, 2) + "\n");
console.log(`sand ${VERSION}: ${targets.length} programs and ${MANIFEST_FILE} in ${out}`);
