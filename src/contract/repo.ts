import { cleanRepoKey, MAX_REPOS, repoKey } from "@sand/repo-key";
export { cleanRepoKey, isRepoKey, MAX_REPOS, repoKey } from "@sand/repo-key";
export interface RepoRef {
  repo: string;
  baseBranch?: string;
}

/** The repositories of the workspace folders of a sandbox, in order. A folder with no remote adds nothing. */
export function reposOfWorkspaces(workspaces: { remoteUrl: string | null; branch: string | null }[]): RepoRef[] {
  const seen = new Set<string>();
  const out: RepoRef[] = [];
  for (const workspace of workspaces) {
    const repo = repoKey(workspace.remoteUrl);
    // The GitHub authorization compares in lower case, thus two keys that differ in case are one repository.
    if (!repo || seen.has(repo.toLowerCase())) continue;
    seen.add(repo.toLowerCase());
    out.push({ repo, ...(workspace.branch ? { baseBranch: workspace.branch } : {}) });
    if (out.length >= MAX_REPOS) break;
  }
  return out;
}
