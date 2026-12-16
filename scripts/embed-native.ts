import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReleaseTarget } from "../src/contract/release.ts";

/**
 * The folder of an installed OMP package. Bun workspaces use the isolated linker, which does not
 * hoist transitive packages to the root node_modules, so look there first and then in node_modules/.bun.
 * With a version, only that version: an old install can keep more than one version in node_modules/.bun.
 */
export function ompPackageDir(root: string, name: string, version?: string): string {
  const hoisted = join(root, "node_modules/@oh-my-pi", name);
  if (existsSync(hoisted) && (!version || packageVersion(hoisted) === version)) return hoisted;
  const store = join(root, "node_modules/.bun");
  const prefix = `@oh-my-pi+${name}@${version ?? ""}`;
  const entry = existsSync(store)
    ? readdirSync(store).find((dir) => (version ? dir === prefix || dir.startsWith(`${prefix}_`) : dir.startsWith(prefix)))
    : undefined;
  return entry ? join(store, entry, "node_modules/@oh-my-pi", name) : hoisted;
}

function packageVersion(dir: string): string | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
  } catch {
    return undefined;
  }
}

/** The version of pi-natives in the CLI: the one that pi-ai (a direct dependency) pins. */
export function nativesVersion(root: string): string {
  const ai = JSON.parse(readFileSync(join(ompPackageDir(root, "pi-ai"), "package.json"), "utf8"));
  const version = ai.dependencies?.["@oh-my-pi/pi-natives"];
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+/.test(version)) {
    throw new Error(`pi-ai does not pin an exact version of @oh-my-pi/pi-natives (${String(version)})`);
  }
  return version;
}

/** The folder of the leaf package with the native addon of a target, in the version of the CLI. */
export function nativeLeafDir(root: string, target: ReleaseTarget): string {
  return ompPackageDir(root, `pi-natives-${target.replace("windows-", "win32-")}`, nativesVersion(root));
}

/**
 * The value of `embeddedAddon` in pi-natives/native/embedded-addon.js for one target. The contract of pi-natives
 * 19.x (see the typedef in that file): one `file` with its name, size, xxHash64 (hex) and the path of its zstd frame.
 * pi-natives 18.x had `files: [...]`; the loader of 19.x then finds no file, extracts nothing, and the catalog of the
 * CLI does not load.
 */
export async function embeddedAddonFor(root: string, target: ReleaseTarget, out: string) {
  const platformTag = target.replace("windows-", "win32-");
  const version = nativesVersion(root);
  const core = ompPackageDir(root, "pi-natives", version);
  if (packageVersion(core) !== version) throw new Error(`@oh-my-pi/pi-natives ${version} is not installed`);
  const leaf = nativeLeafDir(root, target);
  if (packageVersion(leaf) !== version) throw new Error(`native addon version mismatch for ${platformTag}`);
  const filenames = readdirSync(leaf).filter((name) => name.endsWith(".node")).sort();
  if (filenames.length !== 1) {
    throw new Error(`pi-natives ${version} must have one native addon for ${platformTag}: ${filenames.join(", ") || "none"}`);
  }
  const filename = filenames[0]!;
  const bytes = await Bun.file(join(leaf, filename)).bytes();
  const zstdPath = join(out, `${platformTag}-${filename}.zstd`);
  await Bun.write(zstdPath, Bun.zstdCompressSync(bytes));
  const hash = Bun.hash.xxHash64(bytes).toString(16).padStart(16, "0");
  return { platformTag, version, file: { filename, size: bytes.length, hash, zstdPath } };
}

/** Embed the pinned OMP addon with the native loader's extraction contract (embeddedAddonFor). */
export async function nativeEmbedPlugin(root: string, target: ReleaseTarget, out: string): Promise<Bun.BunPlugin> {
  const addon = await embeddedAddonFor(root, target, out);
  const { zstdPath, ...file } = addon.file;
  const contents =
    `import addon from ${JSON.stringify(zstdPath)} with { type: "file" };\n` +
    `export const embeddedAddon = {platformTag:${JSON.stringify(addon.platformTag)},version:${JSON.stringify(addon.version)},` +
    `file:{...${JSON.stringify(file)},zstdPath:addon}};`;
  return {
    name: "sand-omp-native",
    setup(build) {
      build.onLoad({ filter: /[\\/]pi-natives[\\/]native[\\/]embedded-addon\.js$/ }, () => ({ contents, loader: "js" }));
    },
  };
}
