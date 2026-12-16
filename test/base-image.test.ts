import { afterEach, expect, test } from "bun:test";
import { BASE_IMAGE_REMOTE, baseImagePlan, ensureBaseImage, parseRecipeLabel } from "../src/cli/base-image.ts";
import { DEFAULT_IMAGE } from "../src/contract/types.ts";
import { IMAGE_VERSION } from "../src/version.ts";

const saved = process.env.SAND_BASE_IMAGE_REMOTE;
afterEach(() => {
  if (saved === undefined) delete process.env.SAND_BASE_IMAGE_REMOTE;
  else process.env.SAND_BASE_IMAGE_REMOTE = saved;
});

test("an old or missing local image gets the image of the current recipe", () => {
  expect(baseImagePlan(39, 46)).toEqual({ action: "pull", ref: `${BASE_IMAGE_REMOTE}:recipe-46`, hasLocal: true });
  expect(baseImagePlan(null, 46)).toEqual({ action: "pull", ref: `${BASE_IMAGE_REMOTE}:recipe-46`, hasLocal: false });
  expect(baseImagePlan(46, 46)).toEqual({ action: "keep" });
  // A local build of a newer recipe (a change in images/base before its release) stays.
  expect(baseImagePlan(47, 46)).toEqual({ action: "keep" });
  // An empty remote turns the pull off.
  expect(baseImagePlan(39, 46, "")).toEqual({ action: "keep" });
});

test("the recipe label of the image", () => {
  expect(parseRecipeLabel("39\n")).toBe(39);
  expect(parseRecipeLabel("")).toBeNull();
  expect(parseRecipeLabel("<no value>")).toBeNull();
});

function fakeDocker(results: Record<string, { exitCode: number; stdout?: string }>) {
  const calls: string[] = [];
  const run = async (args: string[]) => {
    calls.push(args.join(" "));
    const result = results[args[0] === "image" ? "inspect" : args[0]!] ?? { exitCode: 0 };
    return { exitCode: result.exitCode, stdout: result.stdout ?? "" };
  };
  return { run, calls };
}

test("an old local image: pull the current recipe and tag it as the default image", async () => {
  delete process.env.SAND_BASE_IMAGE_REMOTE;
  const docker = fakeDocker({ inspect: { exitCode: 0, stdout: "39\n" } });
  const notes: string[] = [];
  await ensureBaseImage(docker.run, (text) => notes.push(text), false);
  const ref = `${BASE_IMAGE_REMOTE}:recipe-${IMAGE_VERSION}`;
  expect(docker.calls.slice(1)).toEqual([`pull --quiet ${ref}`, `tag ${ref} ${DEFAULT_IMAGE}`]);
  expect(notes).toHaveLength(1);
});

test("a current local image: no pull", async () => {
  const docker = fakeDocker({ inspect: { exitCode: 0, stdout: `${IMAGE_VERSION}\n` } });
  await ensureBaseImage(docker.run, () => {}, false);
  expect(docker.calls).toHaveLength(1);
});

test("a failed pull: an old local image stays, with a warning", async () => {
  const docker = fakeDocker({ inspect: { exitCode: 0, stdout: "39" }, pull: { exitCode: 1 } });
  const notes: string[] = [];
  await ensureBaseImage(docker.run, (text) => notes.push(text), false);
  expect(notes[1]).toContain("warning");
  expect(docker.calls.some((call) => call.startsWith("tag"))).toBe(false);
});

test("a failed pull and no local image: an error that names the build", async () => {
  const docker = fakeDocker({ inspect: { exitCode: 1 }, pull: { exitCode: 1 } });
  await expect(ensureBaseImage(docker.run, () => {}, false)).rejects.toThrow("sand image build");
});

test("SAND_BASE_IMAGE_REMOTE gives another repository; empty turns the pull off", async () => {
  process.env.SAND_BASE_IMAGE_REMOTE = "registry.example/sand-base";
  const other = fakeDocker({ inspect: { exitCode: 0, stdout: "1" } });
  await ensureBaseImage(other.run, () => {}, false);
  expect(other.calls[1]).toBe(`pull --quiet registry.example/sand-base:recipe-${IMAGE_VERSION}`);
  process.env.SAND_BASE_IMAGE_REMOTE = "";
  const off = fakeDocker({ inspect: { exitCode: 0, stdout: "1" } });
  await ensureBaseImage(off.run, () => {}, false);
  expect(off.calls).toHaveLength(1);
});
