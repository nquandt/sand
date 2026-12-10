import { checkRepoSpecs, MAX_CLONE_DEPTH, parseRepoOption, repoFolder, RepoSpecError, type RepositoryCheck, type RepoSpec } from "../contract/repo-spec.ts";
import { SandError } from "../contract/types.ts";

/**
 * `sand new --repo <key-or-URL>[@<ref>] [--depth <n>]` (docs/repositories-design.md, slice R2): the specs of the
 * options, checked with the rules of the session API. `--depth` is for each `--repo`. `folders` are the folders of
 * the `--from` checkouts: a clone cannot have one of them.
 */
export function repoOptions(values: string[] | undefined, depthText: string | undefined, folders: Iterable<string> = []): RepoSpec[] {
  const items = values ?? [];
  if (depthText !== undefined && items.length === 0) throw new SandError("invalid", "--depth needs --repo");
  let depth: number | undefined;
  if (depthText !== undefined) {
    depth = /^\d{1,4}$/.test(depthText) ? Number(depthText) : Number.NaN;
    if (!(depth >= 1 && depth <= MAX_CLONE_DEPTH)) throw new SandError("invalid", `--depth must be a whole number from 1 to ${MAX_CLONE_DEPTH}`);
  }
  let specs: RepoSpec[];
  try {
    specs = checkRepoSpecs(items.map((text) => {
      const { repo, ref } = parseRepoOption(text);
      return { repo, ...(ref !== undefined ? { ref } : {}), ...(depth !== undefined ? { depth } : {}) };
    }));
  } catch (error) {
    if (!(error instanceof RepoSpecError)) throw error;
    // The CLI names the option, not the item of the API body.
    const item = /^repos\[(\d+)\][.:]?\s*(.*)$/s.exec(error.message);
    // "sand new" has no --into: the hint of the API does not fit.
    const text = (item ? `--repo ${items[Number(item[1])]}: ${item[2]}` : error.message).replace(/; give "into".*$/s, "");
    throw new SandError("invalid", text);
  }
  const taken = new Set([...folders].map((folder) => folder.toLowerCase()));
  for (const spec of specs) {
    if (taken.has(repoFolder(spec).toLowerCase())) throw new SandError("invalid", `--repo ${spec.repo} and a --from path have the folder name "${repoFolder(spec)}"`);
  }
  return specs;
}

/**
 * Check each spec with the control plane before the sandbox exists: a Git host serves it, the person has a login, and
 * the login can read it. Gives the clone address of each spec (the organization of Azure DevOps as the control plane
 * has it: the gitconfig rewrite of the sandbox matches it).
 */
export async function cloneTargets(specs: RepoSpec[], check: (repo: string) => Promise<RepositoryCheck>): Promise<{ spec: RepoSpec; url: string; outsideList?: true }[]> {
  const out: { spec: RepoSpec; url: string; outsideList?: true }[] = [];
  for (const spec of specs) {
    const answer = await check(spec.repo);
    if (!answer.host || !answer.cloneUrl) throw new SandError("invalid", `no Git host of the control plane serves ${spec.repo}`);
    if (answer.login === "missing") {
      const provider = answer.host === "dev.azure.com" ? "azure-devops" : "github";
      throw new SandError("invalid", `you have no ${answer.host} login, thus the sandbox cannot clone ${spec.repo}. Run: sand login ${provider}`);
    }
    // The repository list of the deployment (docs/repository-approvals.md, section 4). With `outside: "ask"`, the
    // selection of the person is the approval for the new sandbox (Q4); the CLI asks for the grant after the record.
    if (answer.list && !answer.list.read && answer.list.outside !== "ask") {
      throw new SandError("invalid", `${spec.repo} is not on the repository list of this deployment (gitRepositories), thus the sandbox cannot clone it; an operator can add it`);
    }
    if (!answer.reachable) throw new SandError("invalid", `${spec.repo} is not reachable with your ${answer.host} login (it does not exist, or the login cannot read it)`);
    out.push({ spec, url: answer.cloneUrl, ...(answer.list && !answer.list.read ? { outsideList: true } : {}) });
  }
  return out;
}
