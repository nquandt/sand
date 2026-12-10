/**
 * The repository list of a deployment (`gitRepositories`, docs/repository-approvals.md, section 3): the patterns, the
 * matcher, and the check of the setting. A file of its own, not in index.ts: the bridge of the base image imports
 * index.ts, and the list is a control plane part.
 *
 * A pattern is a host and a path prefix, compared on whole path parts with no difference of case:
 * `github.com/nquandt` matches `nquandt/sand` (the GitHub key) and `github.com/NQuandt/x`, never `nquandt-x/y`.
 * No wildcard, no regular expression, no scheme, no credential.
 */
import { isRepoKey } from "./index.ts";

/** The most patterns in each list. */
export const MAX_PATTERNS = 200;

/** What a deployment does with a repository outside the list: ask the owner of the sandbox, or refuse. */
export type OutsideMode = "ask" | "deny";

/** The checked setting. Patterns are in the canonical form of `repoPattern` (lower case). */
export interface GitRepositories {
  read: string[];
  write: string[];
  outside: OutsideMode;
}

/** The access that the list gives to one repository key. */
export interface ListAccess {
  read: boolean;
  write: boolean;
}

const GITHUB_HOSTS = new Set(["github.com", "www.github.com", "ssh.github.com"]);
const PART = /^[a-z0-9._~-]+(?: [a-z0-9._~-]+)*$/;
const HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/**
 * The canonical form of a pattern: lower case, the host first, with the parts of a repository key after it. GitHub
 * keys (`owner/name`) get the host `github.com` here. Azure DevOps forms (`<org>.visualstudio.com/...`,
 * `.../_git/...`) become `dev.azure.com/<org>/<project>/<repo>`. Null: not a valid pattern.
 */
export function repoPattern(text: unknown): string | null {
  if (typeof text !== "string") return null;
  let value = text.trim().toLowerCase();
  if (!value || value.length > 300) return null;
  // No scheme, credential, port, query, wildcard or regular expression.
  if (/[*?[\]()^$+|\\{}:@#%!,;=&'"<>`]/.test(value) || value.includes("//")) return null;
  value = value.replace(/\/+$/, "").replace(/\.git$/, "");
  const parts = value.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  let host = parts.shift()!;
  if (!HOST.test(host)) return null;
  let rest = parts;
  if (GITHUB_HOSTS.has(host)) {
    host = "github.com";
    if (rest.length > 2) return null;
  } else if (host.endsWith(".visualstudio.com") && host !== "vs-ssh.visualstudio.com") {
    const organization = host.slice(0, -".visualstudio.com".length);
    if (rest[0] === "defaultcollection") rest = rest.slice(1);
    host = "dev.azure.com";
    rest = [organization, ...rest];
  } else if (host === "ssh.dev.azure.com" || host === "vs-ssh.visualstudio.com") {
    return null;
  }
  if (host === "dev.azure.com") {
    const git = rest.indexOf("_git");
    if (git >= 0) {
      // <org>/<project>/_git/<repo> or <org>/_git/<repo> (the project has the name of the repository).
      if (rest.length !== git + 2 || git < 1 || git > 2) return null;
      const repo = rest[git + 1]!;
      rest = git === 2 ? [rest[0]!, rest[1]!, repo] : [rest[0]!, repo, repo];
    }
    if (rest.length > 3) return null;
  } else if (rest.length > 8) {
    return null;
  }
  if (!rest.every((part) => PART.test(part))) return null;
  // A space only in Azure DevOps names.
  if (host !== "dev.azure.com" && rest.some((part) => part.includes(" "))) return null;
  return [host, ...rest].join("/");
}

/** The key of a repository with its host, in lower case: `owner/name` becomes `github.com/owner/name`. Null: no key. */
export function hostedKey(key: string): string | null {
  if (!isRepoKey(key)) return null;
  const parts = key.toLowerCase().split("/");
  return (parts.length === 2 ? ["github.com", ...parts] : parts).join("/");
}

/** True: the pattern (canonical form) matches the key, on whole path parts, with no difference of case. */
export function matchesPattern(key: string, pattern: string): boolean {
  const full = hostedKey(key);
  if (!full) return false;
  const have = full.split("/");
  const want = pattern.split("/");
  return want.length <= have.length && want.every((part, index) => part === have[index]);
}

/** The access of the list to a key. A `write` pattern is also a `read` pattern. */
export function listAccess(list: GitRepositories, key: string): ListAccess {
  const write = list.write.some((pattern) => matchesPattern(key, pattern));
  return { read: write || list.read.some((pattern) => matchesPattern(key, pattern)), write };
}

/** The text of a key in a message: the GitHub key with its host (`github.com/owner/name`). */
export function displayKey(key: string): string {
  return key.split("/").length === 2 ? `github.com/${key}` : key;
}

/**
 * Check the setting `gitRepositories` (the deploy profile, `--git-repositories`, SAND_GIT_REPOSITORIES). Null or
 * not set: no list (no limit). Throws with a message that names the field and the value.
 */
export function parseGitRepositories(value: unknown): GitRepositories | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error('gitRepositories must be an object { read, write, outside } or null');
  const item = value as Record<string, unknown>;
  const unknown = Object.keys(item).find((key) => !["read", "write", "outside"].includes(key));
  if (unknown !== undefined) throw new Error(`gitRepositories has the field "${unknown.slice(0, 40)}", which is not known; use read, write, outside`);
  const list = (field: "read" | "write"): string[] => {
    const raw = item[field] ?? [];
    if (!Array.isArray(raw)) throw new Error(`gitRepositories.${field} must be a list of patterns`);
    if (raw.length > MAX_PATTERNS) throw new Error(`gitRepositories.${field} has more than ${MAX_PATTERNS} patterns`);
    const seen = new Set<string>();
    return raw.map((text) => {
      const pattern = repoPattern(text);
      if (!pattern) {
        throw new Error(`gitRepositories.${field}: ${JSON.stringify(String(text).slice(0, 100))} is not a pattern (a host and a path prefix, for example github.com/owner; no wildcard, scheme or credential)`);
      }
      if (seen.has(pattern)) throw new Error(`gitRepositories.${field} has ${pattern} two times`);
      seen.add(pattern);
      return pattern;
    });
  };
  const outside = item.outside ?? "ask";
  if (outside !== "ask" && outside !== "deny") throw new Error('gitRepositories.outside must be "ask" or "deny"');
  return { read: list("read"), write: list("write"), outside };
}

/** The text of SAND_GIT_REPOSITORIES (JSON). Empty or not set: no list. */
export function parseGitRepositoriesText(text: string | undefined, name = "SAND_GIT_REPOSITORIES"): GitRepositories | null {
  if (text === undefined || text.trim() === "" || text.trim() === "null") return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${name} must be JSON: { read, write, outside }`);
  }
  return parseGitRepositories(value);
}
