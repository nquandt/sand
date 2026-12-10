/**
 * Canonical repository keys shared by sand sessions and the services that bind repositories.
 *
 * - GitHub: `owner/name`.
 * - Azure DevOps: `dev.azure.com/<org>/<project>/<repo>`; all URL forms of one repository give the same key.
 * - Other hosts: `<host>/<path>`, for example `gitlab.example.com/group/sub/name`.
 * - The Git proxy of sand (`<proxy or control plane>/git/<host>/<repository>`, the remote that `git remote get-url`
 *   gives in a sandbox): the key of `<host>/<repository>`, for the hosts that the proxy serves (GitHub, Azure DevOps).
 *
 * A key has no scheme, user name, password, token, port, or `.git`. `repoKey` builds it from a Git remote URL and
 * drops everything else, so a remote with a credential never gets into the store. Characters in each part are ASCII
 * from `A-Za-z0-9._~-`. Azure DevOps names may also hold single inner spaces. Non-ASCII names are refused rather than
 * risk a visually ambiguous key.
 */

/** The most repositories a session, sandbox, or service project may keep. */
export const MAX_REPOS = 20;
const MAX_KEY = 300;

const GITHUB: Record<string, true> = { "github.com": true, "www.github.com": true, "ssh.github.com": true };

function clean(segments: string[]): string[] | null {
  const out: string[] = [];
  for (let segment of segments) {
    try {
      segment = decodeURIComponent(segment);
    } catch {
      return null;
    }
    // No credential, no separator, no control character, and no dot-only folder in a key.
    if (!segment || segment === "." || segment === "..") return null;
    out.push(segment);
  }
  return out;
}

function strip(path: string): string[] {
  const parts = path.replace(/\\/g, "/").split("/").filter((part) => part.length > 0);
  const last = parts.length - 1;
  if (last >= 0) parts[last] = parts[last]!.replace(/\.git$/i, "");
  return parts.filter((part) => part.length > 0);
}

/** The hosts that the Git proxy of sand serves under `/git/<host>/` (src/control/git.ts, src/control/azure-devops.ts). */
const PROXIED: Record<string, true> = { ...GITHUB, "dev.azure.com": true };

function isAzureHost(hostName: string): boolean {
  return hostName === "dev.azure.com" || hostName === "ssh.dev.azure.com" || hostName === "vs-ssh.visualstudio.com" || hostName.endsWith(".visualstudio.com");
}

/**
 * The key of a path of the Git proxy: `[<prefix>/]git/<proxied host>/<repository>`. In a sandbox, the gitconfig
 * rewrites a Git host URL to `<proxy>/git/<host>/...` (src/client/gateway.ts), so `git remote get-url` gives the proxy
 * form: `http://sand-proxy:3128/git/github.com/owner/name` (credentials outside) or
 * `https://<control plane>/git/github.com/owner/name`. Undefined: not that form (no `git` segment followed by a
 * proxied host), and the key of the outer host stays as it is.
 */
function unproxy(parts: string[]): string | null | undefined {
  const at = parts.findIndex((part, index) => part === "git" && Object.hasOwn(PROXIED, (parts[index + 1] ?? "").toLowerCase()));
  if (at < 0) return undefined;
  const host = parts[at + 1]!.toLowerCase();
  let rest = parts.slice(at + 2);
  // Azure DevOps SSH through the proxy: dev.azure.com/<org>/ssh/<project>/<repo> (src/control/azure-devops.ts).
  if (host === "dev.azure.com" && rest.length === 4 && rest[1] === "ssh") rest = [rest[0]!, rest[2]!, rest[3]!];
  return build(host, rest.join("/"));
}

function build(host: string, path: string): string | null {
  const hostName = host.toLowerCase();
  const parts = strip(path);
  let key: string[] | null = null;
  // A proxy path is looked for only under a host that is not a Git host itself: `github.com/git/github.com` is the
  // repository "github.com" of the owner "git".
  if (!Object.hasOwn(GITHUB, hostName) && !isAzureHost(hostName)) {
    const inner = unproxy(parts);
    if (inner !== undefined) return inner;
  }
  if (Object.hasOwn(GITHUB, hostName)) {
    if (parts.length !== 2) return null;
    key = clean(parts);
  } else if (isAzureHost(hostName)) {
    let organization: string | undefined;
    let rest = parts;
    if (hostName.endsWith(".visualstudio.com") && hostName !== "vs-ssh.visualstudio.com") {
      organization = hostName.slice(0, -".visualstudio.com".length);
      if (rest[0]?.toLowerCase() === "defaultcollection") rest = rest.slice(1);
    } else if (hostName === "ssh.dev.azure.com" || hostName === "vs-ssh.visualstudio.com") {
      // ssh: v3/<org>/<project>/<repo>
      if (rest[0] !== "v3") return null;
      rest = rest.slice(1);
      organization = rest.shift();
    } else {
      organization = rest.shift();
    }
    if (!organization) return null;
    const git = rest.findIndex((part) => part === "_git");
    let project: string | undefined;
    let repo: string | undefined;
    if (git >= 0) {
      // https: [<project>/]_git/<repo>. With no project, the project has the name of the repository.
      if (git > 1 || rest.length !== git + 2) return null;
      repo = rest[git + 1];
      project = git === 1 ? rest[0] : repo;
    } else {
      if (rest.length !== 2) return null;
      [project, repo] = rest as [string, string];
    }
    if (!project || !repo) return null;
    key = clean(["dev.azure.com", organization, project, repo]);
  } else {
    if (parts.length < 2 || parts.length > 8 || !/^[a-z0-9.-]+$/.test(hostName)) return null;
    key = clean([hostName, ...parts]);
  }
  if (!key) return null;
  const text = key.join("/");
  // The same test as for a key that comes from outside: a key that `repoKey` makes is always a key.
  return isRepoKey(text) ? text : null;
}

/**
 * The key of a Git remote URL, or null (no usable remote: a local path, an empty text, a URL that is not a
 * repository). https, http, ssh, git, and the short form `user@host:path` are known.
 */
export function repoKey(remote: string | null | undefined): string | null {
  const text = (remote ?? "").trim();
  if (!text || text.length > 2000) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    if (/^file:/i.test(text)) return null;
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return null;
    }
    if (!url.hostname) return null;
    return build(url.hostname, url.pathname);
  }
  // A Windows path (C:\\x or C:/x) and a path of a folder are not a remote.
  if (/^[A-Za-z]:[\\/]/.test(text) || /^[./\\~]/.test(text)) return null;
  const short = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(text);
  if (!short) return null;
  return build(short[1]!, short[2]!);
}

const SAFE_PART = /^[A-Za-z0-9._~-]+$/;
const AZURE_PART = /^[A-Za-z0-9._~-]+(?: [A-Za-z0-9._~-]+)*$/;

/** True: the text is a key in canonical form (no scheme, no credential, only the characters above). */
export function isRepoKey(value: string): boolean {
  if (value.length === 0 || value.length > MAX_KEY) return false;
  const parts = value.split("/");
  if (parts.length < 2) return false;
  const azure = parts[0] === "dev.azure.com";
  if (azure && parts.length !== 4) return false;
  // `github.com/owner/name` is not canonical: the key of GitHub is `owner/name`.
  if (/^(www\.|ssh\.)?github\.com$/i.test(parts[0]!)) return false;
  return parts.every((part) => part !== "." && part !== ".." && (azure ? AZURE_PART : SAFE_PART).test(part));
}

/**
 * A key from a text that can be a key or a remote URL (the body of a request, a capture). Null: neither.
 * A URL becomes its key, thus a credential in it is dropped. `github.com/owner/name` becomes `owner/name`.
 * A key in the proxy form that an older `repoKey` made (`sand-proxy/git/github.com/owner/name`) becomes the key of
 * the repository (`owner/name`).
 */
export function cleanRepoKey(value: string | null | undefined): string | null {
  const text = (value ?? "").trim();
  if (!text) return null;
  if (isRepoKey(text)) {
    const parts = text.split("/");
    if (parts.length > 3 && parts[0]!.toLowerCase() !== "dev.azure.com") {
      const inner = unproxy(parts.slice(1));
      if (inner !== undefined) return inner;
    }
    return text;
  }
  if (/^(www\.)?github\.com\//i.test(text)) return repoKey(`https://${text}`);
  return repoKey(text);
}
