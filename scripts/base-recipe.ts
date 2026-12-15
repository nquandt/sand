#!/usr/bin/env bun
/**
 * The inputs of the base image recipe (images/base/Dockerfile): the files whose digest images/base/recipe.lock keeps
 * for each recipe (test/base-recipe.test.ts checks it). A deploy makes a new sand-base disk only when IMAGE_VERSION
 * changes, so a change in these files needs a new recipe.
 *
 *   bun scripts/base-recipe.ts inputs   the repository paths of the inputs, one per line (CI builds the base image
 *                                       on a pull request that changes one of them)
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const root = join(import.meta.dir, "..");
const base = join(root, "images", "base");
export const RECIPE_LOCK = "recipe.lock";

// The image also has programs that its Dockerfile builds or copies from outside images/base: sand-bridge (compiled
// from src/bridge/main.ts and its imports), the egress proxy (src/proxy/proxy.ts and its imports), the Docker broker
// and the port forwarder (src/docker-broker/broker.ts and forwarder.ts with names.ts, from recipe 17) and sand-link (link/). Their files are in the digest too (from recipe
// 11). The lines of recipes 10 and older have the digest of images/base only.
const IMAGE_ENTRIES = ["src/bridge/main.ts", "src/proxy/proxy.ts", "src/docker-broker/broker.ts", "src/docker-broker/forwarder.ts", "src/docker-host/tunnel.ts", "src/docker-host/dial.ts"];
const IMAGE_TREES = ["link/src", "tools/sand-iroh/src"];
const IMAGE_FILES = ["link/Cargo.toml", "link/Cargo.lock", "tools/sand-iroh/Cargo.toml", "tools/sand-iroh/Cargo.lock"];

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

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

/**
 * The files of the digest, sorted by name: a file of images/base has its name in that folder ("Dockerfile"), a file
 * from the rest of the repository its path with a leading "/" ("/src/bridge/main.ts"). `path` is the file on disk.
 */
export function imageFiles(): Array<{ name: string; path: string }> {
  const fromBase = files(base).filter((p) => relative(base, p) !== RECIPE_LOCK).map((path) => ({ name: relative(base, path), path }));
  const fromRoot = [...importClosure(IMAGE_ENTRIES), ...IMAGE_TREES.flatMap((d) => files(join(root, d))), ...IMAGE_FILES.map((f) => join(root, f))]
    .map((path) => ({ name: `/${relative(root, path)}`, path }));
  return [...fromBase, ...fromRoot].map((f) => ({ ...f, name: f.name.replaceAll("\\", "/") }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The digest of the inputs (the second field of a line of recipe.lock). */
export function baseDigest(): string {
  const hash = createHash("sha256");
  for (const { name, path } of imageFiles()) {
    // Git checks out text with LF; normalize CRLF so a Windows checkout gets the same digest.
    const body = readFileSync(path).toString("latin1").replaceAll("\r\n", "\n");
    hash.update(`${name}\0${body.length}\0`).update(body, "latin1");
  }
  return hash.digest("hex");
}

/** The repository paths of the inputs (with "/" as separator), and images/base/recipe.lock. */
export function inputPaths(): string[] {
  return [`images/base/${RECIPE_LOCK}`, ...imageFiles().map((f) => relative(root, f.path).replaceAll("\\", "/"))].sort();
}

if (import.meta.main) {
  if (process.argv[2] === "inputs") {
    for (const path of inputPaths()) console.log(path);
  } else {
    console.error("usage: bun scripts/base-recipe.ts inputs");
    process.exit(2);
  }
}
