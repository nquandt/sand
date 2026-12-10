/**
 * The hand-off of the work of a sandbox to an engineer (docs/git.md, "When a push fails"), and the tools.
 * connectSandbox writes these files: the command `sand-handoff`, the skills for the agents, and a hint
 * in the instruction files of omp and Claude Code. The command shows the commands that pull the
 * commits to a computer and push them from there.
 */

const HOME = "/state/home";
/** The command. `~/.local/bin` is on the PATH of the sandbox. */
export const HANDOFF_PATH = `${HOME}/.local/bin/sand-handoff`;
/** The folders of the skills, for each harness. */
const SKILL_DIRS = [`${HOME}/.claude/skills`, `${HOME}/.omp/agent/skills`];
/** The instruction files that get the hint. The rest of each file stays the same. */
export const HINT_PATHS = [`${HOME}/.claude/CLAUDE.md`, `${HOME}/.omp/agent/AGENTS.md`];

const SCRIPT = `#!/bin/sh
# Written by sand. Do not edit: sand writes this file again.
# sand-handoff: the commands that take the work of this sandbox to the computer of an engineer.
# Run it in a Git repository under /workspace. It changes nothing.
name=@NAME@
top=$(git rev-parse --show-toplevel 2>/dev/null) || {
  echo "sand-handoff: run this command in a Git repository under /workspace" >&2
  exit 1
}
repo=$(basename "$top")
branch=$(git -C "$top" symbolic-ref --quiet --short HEAD 2>/dev/null) || branch=""
url=$(git -C "$top" config --get remote.origin.url 2>/dev/null) || url=""
# The address of the Git host, not the address of the sand proxy.
public=$(printf '%s' "$url" | sed -E \\
  -e 's#^https?://[^/]+(/[^/]+)*/git/([a-z0-9.-]+)/#https://\\2/#' \\
  -e 's#^git@([^:]+):#https://\\1/#' \\
  -e 's#^ssh://git@([^/]+)/#https://\\1/#')
web=\${public%.git}
b=\${branch:-"<branch>"}
target=$b
case "$b" in main|master|"<branch>") target="sand/$name" ;; esac
default=$(git -C "$top" symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null) || default=""
[ -n "$default" ] && [ "origin/$b" = "$default" ] && target="sand/$name"

echo "Sandbox:    $name"
echo "Repository: $top"
echo "Branch:     \${branch:-(no branch: detached HEAD)}"
echo "Git host:   \${public:-(no remote origin)}"
if [ -n "$(git -C "$top" status --porcelain 2>/dev/null)" ]; then
  echo
  echo "WARNING: the repository has work that is not committed. \\"sand pull\\" copies only commits."
  echo "Commit the work (git add --all && git commit -m ...), then run sand-handoff again."
fi
base=""
if [ -n "$branch" ] && git -C "$top" rev-parse --verify --quiet "refs/remotes/origin/$branch" >/dev/null; then
  base="origin/$branch"
elif [ -n "$default" ]; then
  base="$default"
fi
echo
if [ -n "$base" ]; then
  echo "The commits that are not on $base:"
  git -C "$top" log --oneline "$base..HEAD" | head -n 20
else
  echo "The last commits:"
  git -C "$top" log --oneline -n 5
fi
echo
echo "The engineer runs these commands on a computer with the sand CLI and a login to the Git host:"
echo
[ -n "$public" ] && echo "  git clone $public $repo        # skip this step if a clone is there"
echo "  sand pull $name $repo --into $repo --start"
echo "  git -C $repo log --oneline -n 5 refs/sand/$name/$b"
echo "  git -C $repo push origin refs/sand/$name/$b:refs/heads/$target"
case "$web" in
  https://*github*) echo "  # Then open the pull request: $web/pull/new/$target" ;;
esac
echo
echo "The engineer can also change the work before the push:"
echo "  git -C $repo switch -c $target refs/sand/$name/$b"
`;

export const HANDOFF_SKILL = `---
name: sand-handoff
description: Use in a sand sandbox when a git push fails (the Git host or the sand proxy refuses it, for example a change in .github/workflows or a protected branch), or when an engineer must commit, push, or open the pull request on their own computer.
---

# Give the work of this sandbox to an engineer

This sandbox is a sand sandbox. Git goes through the sand proxy with the GitHub login of the owner. Some pushes cannot go from the sandbox:

- The proxy refuses a push to \`main\`, \`master\`, or the default branch. Push a feature branch. Then open the pull request with the GitHub tools of the MCP gateway (\`github__*\`). If the gateway has no GitHub tools, give the user the address of the pull request from the output of \`sand-handoff\`.
- GitHub refuses a push that changes \`.github/workflows/*\` if the GitHub App of sand has no "Workflows" permission.
- Other refusals of the Git host: branch protection, rules, or a missing permission.

Do not try to go around a refusal. Do not change the remote, do not use another token, and do not remove the commit.

## Procedure

1. Commit all the work in the repository: \`git add --all && git commit -m "<message>"\`.
2. Run \`sand-handoff\` in the repository folder under \`/workspace\`.
3. Give the full output of \`sand-handoff\` to the engineer, with the reason that the push failed.
4. Stop. The engineer pulls the commits with \`sand pull\` and pushes them from their computer.

\`sand-handoff\` changes nothing. It shows the sandbox name, the branch, the commits that are not on the Git host, and the commands for the engineer.
`;

/** The skill for the tools of a project: mise in the base image. */
export const TOOLS_SKILL = `---
name: sand-tools
description: Use in a sand sandbox when a command, a language runtime, an SDK, or a CLI tool is missing (for example "command not found" for dotnet, node, go, java, cargo, or terraform), or before the first build or test of a project. mise installs the tools with no sudo, and they stay when the sandbox stops.
---

# Install the missing tools with mise

The base image of sand has no toolchains of a project. It has \`mise\` (https://mise.jdx.dev). mise installs the tools in \`~/.local/share/mise\`, on the volume \`/state\`. Thus the tools stay when the sandbox stops. The shims folder \`~/.local/share/mise/shims\` is on the PATH of each process.

If \`mise\` is not there (an old image), tell the engineer that the sandbox needs a new base image. Then continue with the tools that are there.

## Procedure

1. Find the tools and the versions of the project. Look in this sequence:
   1. \`mise.toml\`, \`.mise.toml\`, or \`.tool-versions\` in the repository: run \`mise install\` in the repository, then go to step 3.
   2. The version files: \`global.json\` (the .NET SDK), \`.nvmrc\` or \`.node-version\`, \`package.json\` ("engines", "packageManager"), \`.python-version\`, \`go.mod\` (the line \`go\`), \`rust-toolchain.toml\`, \`.java-version\`, \`.terraform-version\`.
   3. The CI files, for example \`.github/workflows/*.yml\` (\`actions/setup-dotnet\` with \`dotnet-version\`, \`actions/setup-node\` with \`node-version\`).
2. Install each tool: \`mise use --global <tool>@<version>\`. Examples: \`mise use --global dotnet@10\`, \`mise use --global node@22\`. Use \`mise registry\` to find the name of a tool.
   - Do not add \`mise.toml\` to the repository, unless the engineer asks for it.
3. Check each tool: \`<tool> --version\`. If the shell does not find it, run \`mise reshim\` and \`hash -r\`.
4. Tell the engineer which tools and versions you installed, and why.

## Problems

- Do not run \`mise self-update\`. The base image gives the version of mise.
- GitHub gives "rate limit exceeded": mise reads the GitHub API for some tools, with no token. Wait and try again. Do not put a token in the sandbox.
- The network refuses a download: the egress rules of the sandbox block the host. Tell the engineer the host. Do not try to go around the rules.
- A system library is missing: \`sudo apt-get install --yes <package>\`. Tell the engineer, because the next base image can have it.
`;

/** The skills of sand, by name. */
export const SKILLS: Record<string, string> = { "sand-handoff": HANDOFF_SKILL, "sand-tools": TOOLS_SKILL };

/**
 * The files of older versions of sand that connectSandbox removes: the command `sand-github` and its skill
 * (removed in favor of the GitHub tools of the MCP gateway). Then an old sandbox no longer tells the agent to use them.
 */
export const RETIRED_PATHS = [`${HOME}/.local/bin/sand-github`, ...SKILL_DIRS.map((dir) => `${dir}/sand-github`)];

/** The path of each skill file, with its text. */
export function skillFiles(): { path: string; text: string }[] {
  return SKILL_DIRS.flatMap((dir) => Object.entries(SKILLS).map(([name, text]) => ({ path: `${dir}/${name}/SKILL.md`, text })));
}

export const HANDOFF_HINT = `<!-- sand:begin -->
## The sand sandbox

This is a sand sandbox. Git goes through the sand proxy with the GitHub login of the owner.

- Do not push to \`main\`, \`master\`, or the default branch: the proxy refuses it. Push a feature branch.
- To read, open, comment on, or review a GitHub pull request, use the GitHub tools of the MCP gateway (\`github__*\`). If you see only \`tool_search\` and \`call_tool\`, search for the GitHub tools. If the gateway has no GitHub tools, push the branch and give the user the address of the pull request from the output of \`sand-handoff\`. Never run \`gh auth login\`, and never look for a token.
- If a tool call is refused, give the message to the user. Do not try to go around the refusal.
- Before a commit, run \`cat ~/.sand/git-identity-warning\`. If it is not empty, tell the user its text before you commit. Do not invent a Git identity, and do not commit as a placeholder identity without telling the user.
- If a push fails (the Git host or the proxy refuses it, for example for a change in \`.github/workflows\`), do not try to go around the refusal. Commit the work, run \`sand-handoff\` in the repository, and give its full output to the engineer. The skill \`sand-handoff\` has the procedure.
- If a tool of the project is missing (for example \`dotnet\`, \`node\`, or \`go\`), install it with \`mise\`. The skill \`sand-tools\` has the procedure.
- Package feeds (NuGet, npm, and others): use the project's own feed settings (its \`nuget.config\` or \`.npmrc\`) with the real feed URLs and no credential. Sand adds the credential outside the sandbox. Never look for a token or a PAT, and never put one in \`nuget.config\`, \`.npmrc\`, or an environment variable. If a feed is refused (a message that starts with \`sand:\`), give the message to the user. Do not try another way to reach the feed.
<!-- sand:end -->
`;

/** The script of `sand-handoff` for a sandbox. */
export function handoffScript(sandboxName: string): string {
  return SCRIPT.replace("@NAME@", `'${sandboxName.replace(/'/g, "'\\''")}'`);
}

/** The text of an instruction file with the hint of sand: it replaces an old hint, or it goes at the end. */
export function withHint(text: string): string {
  const start = text.indexOf("<!-- sand:begin -->");
  const end = text.indexOf("<!-- sand:end -->");
  if (start !== -1 && end > start) {
    let after = end + "<!-- sand:end -->".length;
    if (text[after] === "\n") after++;
    return text.slice(0, start) + HANDOFF_HINT + text.slice(after);
  }
  if (!text) return HANDOFF_HINT;
  return `${text.endsWith("\n") ? text : `${text}\n`}\n${HANDOFF_HINT}`;
}
