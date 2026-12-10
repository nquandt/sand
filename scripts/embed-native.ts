import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ReleaseTarget } from "../src/contract/release.ts";

/**
 * The folder of an installed OMP package. Bun workspaces use the isolated linker, which does not
 * hoist transitive packages to the root node_modules, so look there first and then in node_modules/.bun.
 */
export function ompPackageDir(root: string, name: string): string {
  const hoisted = join(root, "node_modules/@oh-my-pi", name);
  if (existsSync(hoisted)) return hoisted;
  const store = join(root, "node_modules/.bun");
  const entry = existsSync(store) ? readdirSync(store).find((dir) => dir.startsWith(`@oh-my-pi+${name}@`)) : undefined;
  return entry ? join(store, entry, "node_modules/@oh-my-pi", name) : hoisted;
}

/** Embed the pinned OMP addons using the native loader's existing extraction contract. */
export async function nativeEmbedPlugin(root: string, target: ReleaseTarget, out: string): Promise<Bun.BunPlugin> {
  const platformTag = target.replace("windows-", "win32-");
  const core = await Bun.file(join(ompPackageDir(root, "pi-natives"), "package.json")).json();
  const leaf = ompPackageDir(root, `pi-natives-${platformTag}`);
  const manifest = await Bun.file(join(leaf, "package.json")).json();
  if (manifest.version !== core.version) throw new Error(`native addon version mismatch for ${platformTag}`);
  const filenames = readdirSync(leaf).filter((name) => name.endsWith(".node")).sort();
  if (filenames.length === 0) throw new Error(`no native addons for ${platformTag}`);
  const files = [];
  const imports = [];
  for (const [index, filename] of filenames.entries()) {
    const path = join(leaf, filename);
    const compressed = join(out, `${platformTag}-${filename}.zstd`);
    await Bun.write(compressed, Bun.zstdCompressSync(await Bun.file(path).bytes()));
    imports.push(`import addon${index} from ${JSON.stringify(compressed)} with { type: "file" };`);
    const variant = filename.includes("-baseline.") ? "baseline" : filename.includes("-modern.") ? "modern" : "default";
    files.push(`{variant:${JSON.stringify(variant)},filename:${JSON.stringify(filename)},size:${statSync(path).size},zstdPath:addon${index}}`);
  }
  const contents = `${imports.join("\n")}\nexport const embeddedAddon = {platformTag:${JSON.stringify(platformTag)},version:${JSON.stringify(core.version)},files:[${files.join(",")}]};`;
  return {
    name: "sand-omp-native",
    setup(build) {
      build.onLoad({ filter: /[\\/]pi-natives[\\/]native[\\/]embedded-addon\.js$/ }, () => ({ contents, loader: "js" }));
    },
  };
}
