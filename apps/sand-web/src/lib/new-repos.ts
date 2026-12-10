// The repositories of a new cloud sandbox in /new (docs/repositories-design.md, slices R2 and R4): the picker, a ref
// for each, and a check of a typed key or URL. No DOM and no framework code.
import type { RepositoryCheck } from "@sand/client-core/types.ts";

/** The state of the check of one typed repository. */
export type RepoCheckState =
  | { state: "checking" }
  | { state: "ok"; defaultBranch: string | null; outsideList?: true }
  | { state: "bad"; message: string };

/** True: the key is not in the list of the Git login (the person typed it), thus the control plane must check it first. */
export function needsCheck(key: string, listed: readonly string[]): boolean {
  const lower = key.toLowerCase();
  return !listed.some((item) => item.toLowerCase() === lower);
}

/** The state of an answer of `GET /v1/repositories/check`, with a message for the person. */
export function checkState(answer: RepositoryCheck): RepoCheckState {
  if (!answer.host) return { state: "bad", message: "No Git host of this control plane serves this repository." };
  if (answer.login === "missing") {
    const name = answer.host === "dev.azure.com" ? "Azure DevOps" : "GitHub";
    return { state: "bad", message: `Sign in to ${name} under Settings to clone from ${answer.host}.` };
  }
  if (answer.list && !answer.list.read && answer.list.outside !== "ask") {
    return { state: "bad", message: "This repository is not on the repository list of this deployment. An operator can add it." };
  }
  if (!answer.reachable) return { state: "bad", message: `Your ${answer.host} login cannot read this repository, or it does not exist.` };
  return { state: "ok", defaultBranch: answer.defaultBranch, ...(answer.list && !answer.list.read ? { outsideList: true as const } : {}) };
}

/** The line of /new for a repository outside the repository list of the deployment (Q4). */
export const OUTSIDE_LIST_LINE = "Not on the list of this deployment: Sand will give this sandbox access.";

/**
 * True: the selected repository is outside the repository list of the deployment, thus the selection of the person
 * approves it for the new sandbox (docs/repository-approvals.md, Q4). A listed repository: from the list answer; a
 * typed one: from its check.
 */
export function outsideList(key: string, listed: readonly string[], outside: readonly string[], checks: Readonly<Record<string, RepoCheckState>>): boolean {
  if (needsCheck(key, listed)) {
    const check = checks[key];
    return check?.state === "ok" && check.outsideList === true;
  }
  const lower = key.toLowerCase();
  return outside.some((item) => item.toLowerCase() === lower);
}

/** True: each typed repository has a check that says reachable. A listed repository needs no check. */
export function reposReady(selected: readonly string[], listed: readonly string[], checks: Readonly<Record<string, RepoCheckState>>): boolean {
  return selected.every((key) => !needsCheck(key, listed) || checks[key]?.state === "ok");
}

/** The `repos` of the create call: each selected key with its ref, if the person typed one. */
export function repoBindings(selected: readonly string[], refs: Readonly<Record<string, string>>): { repo: string; ref?: string }[] {
  return selected.map((repo) => {
    const ref = refs[repo]?.trim();
    return { repo, ...(ref ? { ref } : {}) };
  });
}
