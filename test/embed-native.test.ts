import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { embeddedAddonFor, nativesVersion, ompPackageDir } from "../scripts/embed-native.ts";
import { isReleaseTarget } from "../src/contract/release.ts";

// The release programs embed the OMP native addon (scripts/embed-native.ts). The loader of pi-natives reads the
// embedded value; when its contract changes, the programs extract nothing, the model catalog does not load, and
// models.yml gets no context window limits. This test gives the value to the loader of the installed pi-natives.

const root = join(import.meta.dir, "..");
const target = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!isReleaseTarget(target))("embedded OMP native addon", () => {
  test("the loader of pi-natives extracts the embedded addon", async () => {
    const out = mkdtempSync(join(tmpdir(), "sand-embed-"));
    dirs.push(out);
    if (!isReleaseTarget(target)) throw new Error(target);
    const addon = await embeddedAddonFor(root, target, out);

    const core = ompPackageDir(root, "pi-natives", nativesVersion(root));
    const loaderPath = join(core, "native", "loader-state.js");
    // The loader takes the file of the embedded value only with this key (matchingEmbeddedAddonFile).
    expect(readFileSync(loaderPath, "utf8")).toContain("embeddedAddon.file");
    const loader = await import(loaderPath);
    const targetDir = join(out, "natives", addon.version);
    loader.extractEmbeddedAddon({ file: addon.file, targetDir });

    const extracted = loader.embeddedAddonPath(targetDir, addon.file) as string;
    expect(extracted).toBe(join(targetDir, `embedded-${addon.file.hash}`, addon.file.filename));
    expect(statSync(extracted).size).toBe(addon.file.size);
    expect(addon.platformTag).toBe(target.replace("windows-", "win32-"));
    expect(addon.file.hash).toMatch(/^[0-9a-f]{16}$/);
  }, 120_000);
});
