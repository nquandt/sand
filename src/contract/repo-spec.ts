// The repository spec of a new sandbox (docs/repositories-design.md, slices R1, R2, R4): the checks and the clone
// commands. Not in src/contract/repo.ts, because the bridge in the base image imports that file.
import { cleanRepoKey } from "@sand/repo-key";

// ---------------------------------------------------------------- the repository spec (docs/repositories-design.md)

/** The most repositories that a new sandbox clones (slice R1; it was 5). */
export const MAX_CLONES = 20;
/** The most commits of a shallow clone (`depth`). */
export const MAX_CLONE_DEPTH = 1000;
/** The partial clone filters that a spec can name. */
export const CLONE_FILTERS = ["blob:none", "tree:0"] as const;
export type CloneFilter = (typeof CLONE_FILTERS)[number];

/**
 * One repository to clone into a new sandbox: the shared spec of the session API, the CLI and the web app
 * (docs/repositories-design.md, section 3). It maps 1 to 1 to `workspace.repositories[]` of platform ADR 0013.
 */
export interface RepoSpec {
  /** The canonical key (`owner/name`, `dev.azure.com/<org>/<project>/<repo>`, `<host>/<path>`). Never a URL. */
  repo: string;
  /** A branch, a tag, or a commit ID (40 or 64 hexadecimal characters, lower case). Not there: the default branch. */
  ref?: string;
  /** 1 to MAX_CLONE_DEPTH. Not there: the full history. */
  depth?: number;
  filter?: CloneFilter;
  /** The folder under /workspace. Not there: the last part of the key. */
  into?: string;
}

/** The answer of `GET /v1/repositories/check`: never a credential. */
export interface RepositoryCheck {
  /** The canonical key. */
  repo: string;
  /** The Git host of the control plane that serves the key. Null: none. */
  host: string | null;
  login: "ok" | "missing";
  /** True: the login (or the Git policy of an agent owner) can read the repository. */
  reachable: boolean;
  defaultBranch: string | null;
  /** The address that a clone in a sandbox uses (the gitconfig sends it to the Git proxy). Null: no Git host. */
  cloneUrl: string | null;
  /**
   * The access that the repository list of the deployment gives (`gitRepositories`, docs/repository-approvals.md).
   * Not there (or null): the deployment has no list (no limit), or the control plane is older than the list.
   * `outside`: "ask", a person who selects a key outside the list approves it for the new sandbox; "deny", refused.
   */
  list?: { read: boolean; write: boolean; outside?: "ask" | "deny" } | null;
}

/** A spec that is not valid. The message names the item and the field; it never has a credential of a URL. */
export class RepoSpecError extends Error {}

const SPEC_FIELDS = new Set(["repo", "ref", "baseBranch", "depth", "filter", "into"]);
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
/** A folder name: no separator, no `.` or `..`, not `.git`, no `-` first; ADO names can have single inner spaces. */
const FOLDER = /^[A-Za-z0-9._~][A-Za-z0-9._~-]*(?: [A-Za-z0-9._~-]+)*$/;
const MAX_FOLDER = 100;
const MAX_REF = 255;
const REF_CHARS = /^[A-Za-z0-9_][A-Za-z0-9._/+#-]*$/;

/** True: the ref is a commit ID (40 or 64 hexadecimal characters). */
export function isCommitRef(ref: string): boolean {
  return COMMIT.test(ref);
}

/**
 * True: a branch or tag name that the clone can give to Git as one argument. Stricter than
 * `git check-ref-format`: no `-` first (never an option), no `..`, no `@`, no `//`, no part that starts with `.`
 * or ends with `.lock`, no `/` or `.` at the end, no space or control character.
 */
export function isSafeRef(ref: string): boolean {
  if (ref.length === 0 || ref.length > MAX_REF || !REF_CHARS.test(ref)) return false;
  if (ref.includes("..") || ref.includes("//") || ref.endsWith("/") || ref.endsWith(".")) return false;
  return ref.split("/").every((part) => part.length > 0 && !part.startsWith(".") && !part.toLowerCase().endsWith(".lock"));
}

/** True: a safe folder name under /workspace. */
export function isSafeFolder(folder: string): boolean {
  return folder.length <= MAX_FOLDER && FOLDER.test(folder) && folder !== "." && folder !== ".." && folder.toLowerCase() !== ".git";
}

/** The folder of a spec under /workspace: `into`, else the last part of the key. */
export function repoFolder(spec: Pick<RepoSpec, "repo" | "into">): string {
  return spec.into ?? spec.repo.split("/").at(-1)!;
}

/**
 * Check one item of `repos` and give its spec. `repo` is a key or a Git URL: the spec has the key, thus a credential
 * in a URL is dropped. `baseBranch` is an alias of `ref`. A field that the spec does not know is an error.
 */
export function checkRepoSpec(value: unknown, index = 0): RepoSpec {
  const at = `repos[${index}]`;
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new RepoSpecError(`${at} must be an object with "repo"`);
  const item = value as Record<string, unknown>;
  const unknown = Object.keys(item).find((key) => !SPEC_FIELDS.has(key));
  if (unknown !== undefined) {
    throw new RepoSpecError(`${at} has the field "${unknown.slice(0, 40)}", which is not known; use repo, ref, depth, filter, into`);
  }
  if (typeof item.repo !== "string" || item.repo.trim() === "") throw new RepoSpecError(`${at}.repo must be a repository key or a Git URL`);
  const repo = cleanRepoKey(item.repo);
  if (!repo) throw new RepoSpecError(`${at}.repo is not a repository key (owner/name, <host>/<path>) or a supported Git URL`);
  const spec: RepoSpec = { repo };

  for (const field of ["ref", "baseBranch"] as const) {
    if (item[field] !== undefined && typeof item[field] !== "string") throw new RepoSpecError(`${at}.${field} must be a text`);
  }
  const ref = item.ref as string | undefined;
  const alias = item.baseBranch as string | undefined;
  if (ref !== undefined && alias !== undefined && ref !== alias) throw new RepoSpecError(`${at} has "ref" and "baseBranch" with different values; give one`);
  const wanted = ref ?? alias;
  if (wanted !== undefined) {
    if (isCommitRef(wanted)) spec.ref = wanted.toLowerCase();
    else if (isSafeRef(wanted)) spec.ref = wanted;
    else throw new RepoSpecError(`${at}.ref must be a branch, a tag (letters, digits and . _ / + # -, at most ${MAX_REF}) or a commit ID (40 or 64 hexadecimal characters)`);
  }

  if (item.depth !== undefined) {
    const depth = item.depth;
    if (typeof depth !== "number" || !Number.isInteger(depth) || depth < 1 || depth > MAX_CLONE_DEPTH) {
      throw new RepoSpecError(`${at}.depth must be a whole number from 1 to ${MAX_CLONE_DEPTH}`);
    }
    spec.depth = depth;
  }
  if (item.filter !== undefined) {
    if (typeof item.filter !== "string" || !(CLONE_FILTERS as readonly string[]).includes(item.filter)) {
      throw new RepoSpecError(`${at}.filter must be ${CLONE_FILTERS.map((name) => `"${name}"`).join(" or ")}`);
    }
    spec.filter = item.filter as CloneFilter;
  }
  if (item.into !== undefined) {
    if (typeof item.into !== "string" || !isSafeFolder(item.into)) {
      throw new RepoSpecError(`${at}.into must be one folder name under /workspace (letters, digits and . _ ~ -, at most ${MAX_FOLDER}; no "/", no "." or "..")`);
    }
    spec.into = item.into;
  }
  if (spec.into === undefined && !isSafeFolder(repoFolder(spec))) {
    throw new RepoSpecError(`${at}: the folder name "${repoFolder(spec)}" of ${repo} is not safe; give "into"`);
  }
  return spec;
}

/** Check a list of specs: each item, at most MAX_CLONES, and no two items with the same folder (any case). */
export function checkRepoSpecs(value: unknown): RepoSpec[] {
  if (!Array.isArray(value)) throw new RepoSpecError('"repos" must be a list');
  if (value.length > MAX_CLONES) throw new RepoSpecError(`a new sandbox clones ${MAX_CLONES} repositories at most`);
  const specs = value.map((item, index) => checkRepoSpec(item, index));
  const folders = new Set<string>();
  for (const spec of specs) {
    const folder = repoFolder(spec).toLowerCase();
    if (folders.has(folder)) throw new RepoSpecError(`two repositories have the folder name "${folder}"; give "into" to one of them`);
    folders.add(folder);
  }
  return specs;
}

/**
 * The text of the CLI and the web app: `<key-or-URL>[@<ref>]`. The ref is the text after the last `@` when the text
 * before it is a key or a URL and the text after it is a ref. Thus `git@github.com:o/r.git` and
 * `https://org@dev.azure.com/...` stay one address.
 */
export function parseRepoOption(text: string): { repo: string; ref?: string } {
  const value = text.trim();
  const at = value.lastIndexOf("@");
  if (at > 0) {
    const head = value.slice(0, at);
    const ref = value.slice(at + 1);
    if (cleanRepoKey(head) && !ref.includes(":") && (isCommitRef(ref) || isSafeRef(ref))) return { repo: head, ref };
  }
  return { repo: value };
}

/**
 * The fixed shell text that runs one clone step: it loads the variables of the sandbox (the certificate of an egress
 * proxy for Git), goes to /workspace, and runs the arguments that follow as the command. The fields of a spec are
 * never in a shell text: each is one argument (`sh -c CLONE_PRELUDE sh <argv...>`).
 */
export const CLONE_PRELUDE = '. /etc/sand-env 2>/dev/null; mkdir -p /workspace && cd /workspace && exec "$@"';

/**
 * The Git commands of one clone, in order, each an argv list, run in /workspace. `url` is the address of the Git
 * host; the gitconfig of the sandbox sends it to the Git proxy. The spec must be checked (checkRepoSpec).
 * - no ref: `git clone`; a branch or a tag: `git clone --branch <ref>`;
 * - a commit: `git clone --no-checkout`, `git fetch origin <commit>` (with the same depth), `git checkout --detach`.
 * A folder that exists and is not empty makes `git clone` fail: the clone never changes a folder that is there.
 */
export function cloneSteps(url: string, spec: RepoSpec): string[][] {
  const folder = repoFolder(spec);
  const depth = spec.depth !== undefined ? [`--depth=${spec.depth}`] : [];
  const filter = spec.filter !== undefined ? [`--filter=${spec.filter}`] : [];
  if (spec.ref !== undefined && isCommitRef(spec.ref)) {
    return [
      ["git", "clone", "--quiet", "--no-checkout", ...depth, ...filter, "--", url, folder],
      ["git", "-C", folder, "fetch", "--quiet", ...depth, "origin", spec.ref],
      ["git", "-C", folder, "checkout", "--quiet", "--detach", spec.ref],
    ];
  }
  const branch = spec.ref !== undefined ? ["--branch", spec.ref] : [];
  return [["git", "clone", "--quiet", ...depth, ...filter, ...branch, "--", url, folder]];
}

/** A Git access request of a sandbox (`GET /v1/git-access`, docs/repository-approvals.md, section 6.6). Keys only. */
export interface GitAccessRequestView {
  /** `acc_` and 24 hexadecimal characters. */
  id: string;
  sandboxId: string;
  /** The key with its host, in lower case (`github.com/owner/name`). */
  repo: string;
  access: "read" | "write";
  status: "open" | "approved" | "denied" | "expired";
  createdAt: string;
  /** The end of an open request (24 h after it was made). */
  expiresAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  grantId: string | null;
}

/** A Git grant of a sandbox (`GET /v1/git-grants`): an approval, a selection at creation, or the migration. */
export interface GitGrantView {
  /** `grt_` and 24 hexadecimal characters. */
  id: string;
  sandboxId: string | null;
  repo: string;
  access: "read" | "write";
  via: "approval" | "create" | "migration";
  grantedBy: string;
  requestId: string | null;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  endReason: string | null;
}

/** A record `git.failed` (docs/git.md, "Failed Git requests"). */
export interface GitFailureView {
  at: string;
  requestId: string;
  stage: string;
  reason: string;
  status: number;
  sandboxId?: string;
  host?: string;
  repository?: string;
  operation?: string;
  refresh?: string;
  upstream?: { status: number; code?: string; ids: Record<string, string> };
  [field: string]: unknown;
}
