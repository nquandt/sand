import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { IMAGE_VERSION } from "../src/version.ts";

// A deploy rebuilds the sand-base disk only when IMAGE_VERSION changes. Thus a change in
// images/base (or in a program that the image builds) without a new recipe never reaches the sandboxes (see commit ca32bb1).
// images/base/recipe.lock keeps one line "<recipe> <sha256>" for each recipe.
const root = join(import.meta.dir, "..");
const base = join(root, "images", "base");
const LOCK = "recipe.lock";

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

// The image also has programs that its Dockerfile builds or copies from outside images/base: sand-bridge (compiled
// from src/bridge/main.ts and its imports), the egress proxy (src/proxy/proxy.ts and its imports), the Docker broker
// and the port forwarder (src/docker-broker/broker.ts and forwarder.ts with names.ts, from recipe 17) and sand-link (link/). Their files are in the digest too (from recipe
// 11). The lines of recipes 10 and older have the digest of images/base only.
const IMAGE_ENTRIES = ["src/bridge/main.ts", "src/proxy/proxy.ts", "src/docker-broker/broker.ts", "src/docker-broker/forwarder.ts", "src/docker-host/tunnel.ts", "src/docker-host/dial.ts"];
const IMAGE_TREES = ["link/src", "tools/sand-iroh/src"];
const IMAGE_FILES = ["link/Cargo.toml", "link/Cargo.lock", "tools/sand-iroh/Cargo.toml", "tools/sand-iroh/Cargo.lock"];

/** The files that an entry imports, with the entry, not the node: modules. "@sand/<package>" is packages/<package>/src. */
export function importClosure(entries: string[]): string[] {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const seen = new Set<string>();
  const visit = (path: string) => {
    if (seen.has(path)) return;
    seen.add(path);
    const source = readFileSync(path, "utf8").replace(/^#!.*/, "");
    for (const { path: spec } of transpiler.scanImports(source)) {
      let target: string;
      if (spec.startsWith(".")) target = join(dirname(path), spec);
      else if (spec.startsWith("@sand/")) {
        const [, pkg, ...rest] = spec.split("/");
        target = join(root, "packages", pkg!, "src", ...(rest.length ? rest : ["index.ts"]));
      } else if (spec.startsWith("node:")) continue;
      else throw new Error(`${relative(root, path)} imports "${spec}": the image build has no node_modules for it`);
      if (!existsSync(target) && existsSync(`${target}.ts`)) target = `${target}.ts`;
      if (!existsSync(target)) throw new Error(`${relative(root, path)} imports "${spec}", and ${relative(root, target)} does not exist`);
      visit(target);
    }
  };
  for (const entry of entries) visit(join(root, entry));
  return [...seen];
}

function imageFiles(): Array<{ name: string; path: string }> {
  const fromBase = files(base).filter((p) => relative(base, p) !== LOCK).map((path) => ({ name: relative(base, path), path }));
  const fromRoot = [...importClosure(IMAGE_ENTRIES), ...IMAGE_TREES.flatMap((d) => files(join(root, d))), ...IMAGE_FILES.map((f) => join(root, f))]
    .map((path) => ({ name: `/${relative(root, path)}`, path }));
  return [...fromBase, ...fromRoot].map((f) => ({ ...f, name: f.name.replaceAll("\\", "/") }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function baseDigest(): string {
  const hash = createHash("sha256");
  for (const { name, path } of imageFiles()) {
    // Git checks out text with LF; normalize CRLF so a Windows checkout gets the same digest.
    const body = readFileSync(path).toString("latin1").replaceAll("\r\n", "\n");
    hash.update(`${name}\0${body.length}\0`).update(body, "latin1");
  }
  return hash.digest("hex");
}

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
