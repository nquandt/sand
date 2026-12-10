/**
 * The repositories in the workspace folders of the sandbox, for the `hello` of the bridge (0.9.6).
 * The control plane uses them only for a session that has no repository (a sandbox made with `sand new --from`
 * before the CLI told the control plane its remotes). The bridge sends the key of each `origin` remote
 * (src/contract/repo.ts), never the URL: a URL can hold a token.
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { MAX_REPOS, repoKey } from "../contract/repo.ts";

/** Run `git remote get-url origin` in a folder. Null: no Git repository, no origin, or no answer in time. */
export type RemoteReader = (folder: string) => Promise<string | null>;

export const readOrigin: RemoteReader = async (folder) => {
  try {
    const child = Bun.spawn(["git", "-c", "safe.directory=*", "-C", folder, "remote", "get-url", "origin"], {
      stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const timer = setTimeout(() => child.kill(), 3000);
    try {
      const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return code === 0 ? text.trim() || null : null;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
};

function isRepository(folder: string): boolean {
  try {
    // A folder has `.git` as a directory; a worktree or a submodule has it as a file.
    statSync(join(folder, ".git"));
    return true;
  } catch {
    return false;
  }
}

/** The time that the whole discovery may take. The hello of the bridge waits for it, thus it is short. */
export const DISCOVERY_BUDGET_MS = 3000;

/**
 * The keys of the repositories in `roots` (each folder itself, then its folders, by name). A folder with no Git
 * repository or no origin remote adds nothing: no repository is invented. The folders are read in parallel and the
 * whole discovery has a time budget; a folder that has not answered in time adds nothing.
 *
 * The agent controls these folders (it can write a `.git/config`), so the result is DISPLAY ONLY on the control
 * plane. `safe.directory=*` is needed because the bridge runs as another user than the owner of /workspace; it
 * would let git read a config of a folder that another user owns, but the only command is `remote get-url`, which
 * runs no hook, no helper and no external program, and its output is reduced to a key (src/contract/repo.ts).
 */
export async function discoverRepos(roots: string[], read: RemoteReader = readOrigin, budgetMs: number = DISCOVERY_BUDGET_MS): Promise<string[]> {
  const folders: string[] = [];
  for (const root of roots) {
    if (isRepository(root)) folders.push(root);
    let names: string[] = [];
    try {
      names = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name).sort();
    } catch {
      continue;
    }
    for (const name of names.slice(0, 50)) {
      const folder = join(root, name);
      if (isRepository(folder)) folders.push(folder);
    }
  }
  const unique = [...new Set(folders)].slice(0, 100);
  const answers: (string | null | undefined)[] = unique.map(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const all = Promise.all(unique.map(async (folder, index) => {
    answers[index] = await read(folder).catch(() => null);
  }));
  await Promise.race([all, new Promise<void>((resolve) => { timer = setTimeout(resolve, budgetMs); })]);
  clearTimeout(timer);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const answer of answers) {
    const key = repoKey(answer);
    if (!key || seen.has(key.toLowerCase())) continue;
    seen.add(key.toLowerCase());
    out.push(key);
    if (out.length >= MAX_REPOS) break;
  }
  return out;
}
