import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { baseDigest, imageFiles, inputPaths, RECIPE_LOCK } from "../scripts/base-recipe.ts";
import { IMAGE_VERSION } from "../src/version.ts";

// The inputs and their digest are in scripts/base-recipe.ts (CI also reads the list: it builds the base image on a pull
// request that changes one of them).
export { importClosure } from "../scripts/base-recipe.ts";

// A deploy rebuilds the sand-base disk only when IMAGE_VERSION changes. Thus a change in
// images/base (or in a program that the image builds) without a new recipe never reaches the sandboxes (see commit ca32bb1).
// images/base/recipe.lock keeps one line "<recipe> <sha256>" for each recipe.
const root = join(import.meta.dir, "..");
const base = join(root, "images", "base");
const LOCK = RECIPE_LOCK;

function lock(): Array<{ recipe: number; digest: string }> {
  return readFileSync(join(base, LOCK), "utf8").split("\n").map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => {
      const [recipe, digest] = line.split(/\s+/);
      return { recipe: Number(recipe), digest: digest ?? "" };
    });
}

test("each recipe in images/base/recipe.lock is unique", () => {
  const entries = lock();
  expect(new Set(entries.map((e) => e.recipe)).size).toBe(entries.length);
  expect(new Set(entries.map((e) => e.digest)).size).toBe(entries.length);
  for (const e of entries) expect(e.digest).toMatch(/^[0-9a-f]{64}$/);
});

test("the digest has the bridge, the proxy, the Docker broker and sand-link", () => {
  const names = imageFiles().map((f) => f.name);
  for (const n of ["/src/bridge/main.ts", "/src/bridge/omp.ts", "/src/proxy/proxy.ts", "/src/docker-broker/broker.ts", "/src/docker-broker/forwarder.ts", "/src/docker-broker/names.ts", "/src/contract/types.ts", "/packages/repo-key/src/index.ts", "/link/Cargo.lock", "Dockerfile"]) {
    expect(names).toContain(n);
  }
});

test("a change in images/base has a new IMAGE_VERSION", () => {
  const digest = baseDigest();
  const current = lock().find((e) => e.recipe === IMAGE_VERSION);
  const message = `images/base changed (digest ${digest}). Increase IMAGE_VERSION in src/version.ts and add the line "${IMAGE_VERSION + 1} ${digest}" to images/base/${LOCK}.`;
  if (!current) throw new Error(`images/base/${LOCK} has no line for recipe ${IMAGE_VERSION}. Add "${IMAGE_VERSION} ${digest}".`);
  if (current.digest !== digest) throw new Error(message);
  expect(Math.max(...lock().map((e) => e.recipe))).toBe(IMAGE_VERSION);
});

test("the input paths of CI are the files of the digest, with recipe.lock", () => {
  const paths = inputPaths();
  expect(paths).toContain("images/base/Dockerfile");
  expect(paths).toContain("images/base/recipe.lock");
  expect(paths).toContain("src/bridge/main.ts");
  expect(paths).toContain("link/Cargo.lock");
  expect(paths.length).toBe(imageFiles().length + 1);
  for (const path of paths) expect(path).not.toMatch(/^\/|\\/);
});
