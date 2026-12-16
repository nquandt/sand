/**
 * The base image of a Docker sandbox (docs/docker-design.md, "The base image"). The cloud uses the image of the current
 * recipe; a computer has a local `sand-base:latest` that can be old (built once with "sand image build"). Before a new
 * Docker sandbox with the default image, `sand new` pulls the image of the current recipe from the registry
 * (`<remote>:recipe-<recipe>`, the image that the deploy pushes) and tags it `sand-base:latest`. A local image of the
 * current recipe or newer stays (for example one from "sand image build"). SAND_BASE_IMAGE_REMOTE gives another
 * repository; an empty value turns the pull off.
 */
import { DEFAULT_IMAGE, SandError } from "../contract/types.ts";
import { IMAGE_VERSION } from "../version.ts";

/** The public repository of the base images that the deploy pushes (`recipe-<recipe>` tags). */
export const BASE_IMAGE_REMOTE = "ghcr.io/nquandt/sand-base";

export type BaseImagePlan = { action: "keep" } | { action: "pull"; ref: string; hasLocal: boolean };

/** What to do with the local default image of recipe `local` (null: no image, or no recipe label). */
export function baseImagePlan(local: number | null, wanted: number = IMAGE_VERSION, remote: string = BASE_IMAGE_REMOTE): BaseImagePlan {
  if (local !== null && local >= wanted) return { action: "keep" };
  if (!remote) return { action: "keep" };
  return { action: "pull", ref: `${remote}:recipe-${wanted}`, hasLocal: local !== null };
}

/** The recipe label of a local image. Null: no such image, or no label. */
export function parseRecipeLabel(output: string): number | null {
  const text = output.trim();
  return /^[0-9]{1,6}$/.test(text) ? Number(text) : null;
}

export interface DockerRunner {
  /** Run the Docker client; `show`: its output goes to the terminal. */
  (args: string[], show: boolean): Promise<{ exitCode: number; stdout: string }>;
}

/** Make sure that the default image has the current recipe. `note` gets one line for the person. */
export async function ensureBaseImage(docker: DockerRunner, note: (text: string) => void, show: boolean): Promise<void> {
  const remote = process.env.SAND_BASE_IMAGE_REMOTE ?? BASE_IMAGE_REMOTE;
  const inspect = await docker(["image", "inspect", "--format", '{{index .Config.Labels "sand.image.version"}}', DEFAULT_IMAGE], false);
  const local = inspect.exitCode === 0 ? parseRecipeLabel(inspect.stdout) : null;
  const plan = baseImagePlan(inspect.exitCode === 0 ? (local ?? 0) : null, IMAGE_VERSION, remote);
  if (plan.action === "keep") return;
  note(`the local ${DEFAULT_IMAGE} has the recipe ${local ?? "(none)"}; pulling ${plan.ref} (once for each recipe)...`);
  const pulled = await docker(["pull", ...(show ? [] : ["--quiet"]), plan.ref], show);
  if (pulled.exitCode === 0) {
    const tagged = await docker(["tag", plan.ref, DEFAULT_IMAGE], false);
    if (tagged.exitCode === 0) return;
  }
  if (plan.hasLocal) {
    note(`warning: the pull of ${plan.ref} failed; the sandbox uses the local ${DEFAULT_IMAGE} (recipe ${local ?? "unknown"})`);
    return;
  }
  throw new SandError("backend", `the base image ${plan.ref} could not be pulled, and there is no local ${DEFAULT_IMAGE}. Run "sand image build", or check the network.`);
}
