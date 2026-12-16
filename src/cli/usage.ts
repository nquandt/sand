// The help text of the CLI. `sand help` prints it, and `scripts/cli-docs.ts` makes docs/cli.md from it.
/**
 * The credentials mode of a new docker sandbox. It follows the control plane address; there is no option (owner
 * decision 2026-12-02: `sand new --credentials` removed in 0.12.0). "outside" needs a control plane at an https://
 * address. With no control plane there is no sandbox token, and an http:// control plane is only for the development
 * of sand: then the mode is "inside".
 */
export function defaultLocalCredentials(controlUrl: string | undefined): "outside" | "inside" {
  if (!controlUrl) return "inside";
  try {
    return new URL(controlUrl).protocol === "https:" ? "outside" : "inside";
  } catch {
    return "inside";
  }
}

/** The error of the removed option `--credentials`. */
export const CREDENTIALS_REMOVED =
  'the option --credentials was removed in 0.12.0. The credentials mode of a docker sandbox follows the control plane address: "outside" with an https:// control plane, "inside" with no control plane or an http:// one. Remove --credentials from the command';

export interface UsageValues { version: string; defaultImage: string; harnesses: string[] }

export function usage({ version, defaultImage, harnesses }: UsageValues): string {
  return `sand ${version} - sandboxes for agent work and dev environments

Usage:
  sand docs [<topic>] [--search <text>]    Read the docs that are in this program. No topic: the
                                           list of topics. Start with: sand docs for-agents.
  sand help [<command>]                    Show this text, or the help of one command.
                                           sand <command> --help is the same.
  sand new <name> [--from <path>]... [--repo <key-or-URL>[@<ref>]]... [--depth <n>]
                  [--harness <name>] [--image <image>]
                  [--backend <kind>] [--env KEY=VALUE]...
                  [--prompt <text> | --prompt-file <path>] [--model <provider/model>] [--approval auto|ask]
                  [--max-time <time>] [--questions parent|human|off] [--escalate-after <time>]
                  [--profile <name> | --no-profile] [--mcp <server>=<JSON entry>]...
                  [--label KEY=VALUE]... [--fresh] [--cpus <n>] [--memory <MiB>] [--disk <GiB>]
                  [--egress open|deny|allow-list] [--allow-host <host>]...
                  [--feed <name>]... [--no-default-feeds]
                                           A name is not unique: a name in use makes one more
                                           sandbox. --label: an opaque label (sand only stores,
                                           shows and filters it). --fresh: a new sandbox like the
                                           newest one with the name (backend, harness, --from
                                           checkouts, size, egress, labels), with an empty
                                           workspace and a new session. The old one stays.
                                           --cpus, --memory, --disk: the size (default: the
                                           backend; azure: 1 CPU, 2048 MiB, 20 GiB; --cpus 2
                                           gives 4096 MiB). Azure: CPU in steps of 0.25, at most
                                           2048 MiB of memory and 20 GiB of disk per CPU.
                                           --egress: the egress of the sandbox (default: the
                                           backend; open). deny: only the control plane.
                                           allow-list: also each --allow-host (a name, or
                                           *.<domain>). Azure: open or deny.
                                           --feed, --no-default-feeds: deprecated since 0.25.0
                                           (removed in a future release); they change only
                                           the public feeds. A sandbox gets the feeds with a
                                           credential that it may use without them.
                                           --approval needs a control plane and --harness omp; without a prompt it creates the chat session.
                                           --questions: who gets the questions of the agent (parent: this caller,
                                           and the owner; human: the owner only; off: the agent has no ask tool
                                           and decides or reports). With --prompt the default is parent, which
                                           escalates to the owner after 30 minutes (--escalate-after changes it).
                                           --profile: the defaults of a profile (default: the
                                           profile of "sand profile use"). --mcp: one more MCP server.
                                           --repo: clone in the sandbox through the Git proxy of
                                           the control plane (no local checkout); see Options.
  sand agent <name> [--harness <name>] [--model <provider/model>] [--approval auto|ask] [--questions <route>] [--link]
                    [--new-token]          Open the agent session. For omp with a control plane:
                                           the same as sand chat. Other harnesses: the terminal
                                           UI of the harness. Ctrl-\\ detaches.
  sand agent [<name>] --new [--from <path>]... [--backend <kind>] [--harness <name>]
                                           Make the sandbox if it does not exist (omp by default),
                                           then open the agent session. No name: the name of the
                                           first --from folder. Without --new, a terminal asks.
  sand detach <name>                       Disconnect the terminals. The agent continues.
  sand send <name> [<prompt>] [--model <provider/model>] [--max-time <time>] [--wait] [--through-input]
                    [--steer | --interrupt] [--questions parent|human|off] [--escalate-after <time>]
                                           Queue a prompt in the chat session when the control
                                           plane and harness support it; otherwise use a
                                           background turn. No prompt: read standard input.
                                           --steer: send it into the running turn at the next
                                           tool boundary (no running turn: a normal prompt).
                                           --interrupt: stop the running turn, then send it as
                                           the next turn. Both need the chat session.
                                           --through-input: with --wait, print each question once
                                           to standard error and keep waiting.
                                           --questions: as for sand new; a session that sand send
                                           makes is parent by default; else the route stays.
  sand wait <name> [--timeout <time>] [--through-input] [--json]
                                           Wait for the latest sent prompt. Exit: 0 done,
                                           1 failed, 4 needs input, 124 timeout, 2 bad --timeout.
                                           --through-input prints questions once and keeps waiting.
                                           --max-time is enforced here by sending a session interrupt.
  sand result <name> [--json] [--turn <n>]  Show the final answer and repository changes.
                                           --turn applies only to the in-sandbox turn path.
                                           Exit: 0 done, 1 failed, 3 running, 4 needs input.
  sand requests <name> [--all] [--json]    List open requests; --all adds answered ones of the last prompt.
  sand answer <name> <request ID> <answer>... [--json <file|->] [--message <text>]
                                           Answer an agent question or approve a tool request.
  sand escalate <name> <request ID> [--note <text>]
                                           Give an open request of a parent session to the owner
                                           (the request stays open; the first answer wins).
                                           Exit: 0 escalated, 1 refused or not open, 2 bad arguments.
  sand attach <name> [--link] [-- <command>...]
                                           Open a shell in the sandbox.
  sand exec <name> -- <command> [args...]  Run one command.
  sand signin [--device]                   Sign in to Entra one time for this computer.
                                           --device: type a code in a browser on any device.
  sand signout                             Remove the Entra sign-in from this computer.
  sand login [<provider>]                  Log in to a model provider or a Git host (github,
                                           azure-devops) one time for all sandboxes. The
                                           control plane keeps the login.
                                           With no provider: show the logins.
  sand logout <provider>                   Remove the login from the control plane.
  sand control [status]                    Show the control plane, your sign-in and your
                                           logins (the same as sand login with no provider).
  sand feeds [<sandbox>]                   The package feeds of the control plane (no sandbox),
                                           or the feeds of a sandbox: each route, the credential
                                           kind (never a value) and the egress hosts.
  sand identities                          (Preview.) Show the agent identities that you can
                                           give to a sandbox. They move to Agent Plane.
  sand admin agent-login <identity> <provider>
                                           Administrators: sign in a provider login for the
                                           agent owner agent:<identity> (an agent host).
  sand usage [--days <n>]                  Show the model tokens that your sandboxes used
                                           (default: the last 7 days).
  sand approvals [--all] [--json]          Show the open Git access requests of your sandboxes
                                           (a repository outside the list of the deployment).
  sand approve <request ID>                Give that sandbox the access (read 30 days, write 7).
  sand deny <request ID>                   Refuse it (the sandbox cannot ask again for 24 h).
  sand grants [<sandbox>] [--json]         Show the live Git grants of your sandboxes.
  sand revoke <grant ID>                   End a Git grant at the next Git request.
  sand git-failures [<request ID> | <sandbox ID>] [--all] [--json]
                                           Show the failed Git requests of your sandboxes: the
                                           stage, the reason, the refresh of the login and the
                                           answer of the Git host. The request ID (git_...) is in
                                           the message to Git. --all: of all users (an admin).
  sand services [list] [--json]            List configured service grants.
  sand services grant <name|appId>         Let an app-only service act for you.
  sand services revoke <name|appId>        Stop a service acting for you at once.
  sand sessions [list] [--archived] [--limit <n>]
                                           (Preview.) Show your sessions: chat sessions, captured
                                           sessions, and one terminal session for each sandbox.
                                           --limit: at most n sessions (for show: n items; for
                                           search: n hits).
  sand sessions show <id>                  (Preview.) Show one session and its transcript.
  sand chat <name> [--prompt <text>] [--questions parent|human|off] [--json]
                                           (Preview.) Open the chat session of the sandbox in the
                                           terminal. The web chat shows the same session. With no
                                           session, make one and start its bridge (omp only).
                                           Type /help in the client. --json: show the session only.
  sand sessions search <text>              (Preview.) Find the transcript items that contain the text.
  sand session mode <name> auto|ask        Set the session's tool approval policy live.
                                           Auto allows open tool approvals; Ask shows them.
  sand mcp <name> [--json]                 Write the MCP servers of the sandbox into the harness
                                           settings again (gateways, profile, repository
                                           .sand/mcp.json), and list them.
  sand gateway [--json]                    List the MCP gateways of the deployment and the admin
                                           catalog, with the state of your key.
  sand gateway login|logout <name>         Store or remove your key for a personKey gateway (the
                                           key on standard input, or a prompt). It stays in the
                                           control plane, sealed; it never goes into a sandbox.
  sand notify [--json]                     Show the safe status of your Teams notification route.
  sand notify teams set|test|off           Set the webhook from standard input, send a test,
                                           or remove your personal webhook. The URL is never shown.
  sand host enable [--name <name>] [--image <image>[,<image>...]] [--docker]
                   [--accept-network-reach]
                                           (Preview.) Register this computer with your sign-in and
                                           run the local agent as your service (no admin rights):
                                           the web app can then make Docker sandboxes here. These
                                           sandboxes reach the internet, the local network and the
                                           services on this computer: you accept this at a prompt,
                                           or with --accept-network-reach (no terminal).
                                           --docker: the sandboxes get the Docker commands.
                                           Not on macOS with Intel. On Linux the service runs while
                                           you are signed in (loginctl enable-linger: at boot).
  sand host disable                        Stop and remove the service, stop the sandboxes of the
                                           agent, and revoke this computer.
  sand host status [--json]                Show the registration, the service and the control plane.
  sand profile [list|show [<name>]]        List the profiles, or show one.
  sand profile use <name> | --off          Set or clear the default profile of sand new.
  sand profile set|unset <name> <key> [<value>]
                                           key: backend, image, harness, env.<VAR>, feeds
                                           (deprecated since 0.25.0; comma-separated names).
  sand profile mcp add|rm <name> <server> [<JSON entry>]
                                           Add or remove an MCP server of a profile.
  sand profile rm <name>                   Remove a profile.
  sand config                              Show the configuration.
  sand config models <provider/model>...   Set the default models, in the sequence of priority.
  sand config control <address>            Get the settings of a control plane and write them
                                           to the configuration.
  sand pull <name> [<repo>] [--into <path>] [--start]
                                           Get the work as a Git ref, for each repository.
  sand cp <path> <name>:<path> [--start]   Copy a file or a folder into the sandbox.
  sand cp <name>:<path> <path> [--start]   Copy a file or a folder from the sandbox.
                                           A relative path in the sandbox is in /workspace.
                                           Egress open and sand-link on this computer: through
                                           sand-link. Else: through the file API of the
                                           backend (in memory).
  sand code <name> [<folder>] [--start] [--no-open]
                                           Open the sandbox in VS Code (Remote - SSH). The
                                           SSH connection goes through sand-link.
  sand code [<name>] --new [--from <path>]... [--backend <kind>]
                                           Make the sandbox if it does not exist, then open it.
  sand list [--name <name>] [--label KEY=VALUE]...
                                           List the sandboxes. --label: all must match.
  sand label <name> [KEY=VALUE | KEY-]...  Set (KEY=VALUE) or remove (KEY-) opaque labels. No
                                           change: show the labels.
  sand show <name>                         The record as JSON. A cloud sandbox also has
                                           "dockerHost": its Docker host and the disk image
                                           of it ("image"), or null.
  sand stop <name>
  sand start <name>
  sand suspend <name>
  sand retire <name> [--interrupt]         Save the session of a cloud sandbox and remove
                                           its compute. The next prompt, or "sand start",
                                           makes new compute and restores the session.
                                           The control plane also retires a cloud sandbox
                                           with no activity for 48 hours (operator setting).
  sand keep <name> [--off]                 Do not retire the cloud sandbox when it has no
                                           use (--off: retire it again).
  sand roll <name> [--interrupt]           Move the cloud sandbox to the current image now:
                                           save the session, make new compute, restore.
                                           The control plane does this by itself after a
                                           new image recipe, when no turn runs.
  sand roll <name> --hold | --allow        Do not move the sandbox to a new image by itself
                                           (--allow: move it again).
  sand move <name> --to <backend> [--image <image>] [--interrupt]
                                           Move the sandbox to a different backend. The
                                           move waits for the turn to end (--interrupt:
                                           interrupt it), saves the session, and the new
                                           sandbox restores it. The source stays as a
                                           rollback copy.
  sand move <name> --rollback              Go back to the rollback copy.
  sand move <name> --discard               Remove the rollback copy.
  sand move <name> --abort                 Repair a move that did not complete.
  sand delete <name>                       Delete one sandbox. A name that more than one sandbox
                                           has is refused: give the ID.
  sand events <name>
  sand reconcile
  sand image build [--image <image>]       Build the base image (${defaultImage}).
                                           --image: a different tag for the image.
  sand --version, -v                       Print the version of sand.
  sand version                             Show the versions of sand, the control plane,
                                           and the base image.
  sand update [--check] [--rollback]       Get the version of sand that the control plane has.
                                           --check: only tell if the versions are different.
                                           --rollback: go back to the version before the update.
  sand install [--control <address>] [--path]
                                           Install this program in SAND_HOME (the first time).
                                           --control: also write the settings of the control
                                           plane to the configuration.
                                           --path: also put SAND_HOME/bin on the PATH.

Names and IDs:
  A <name> argument is a name, a sandbox ID, or the start of an ID (at least 4
  characters, with or without "sbx_"; "sand list" shows the IDs). Many sandboxes
  can have one name: a name selects the newest of them, and sand writes a note
  with the short IDs of the others.

Options:
  --from <path>     Copy this local Git checkout into /workspace/<folder name>.
                    Use the option again for each more repository. If a
                    copy fails, sand removes the new sandbox (it has no token
                    yet): run the same command again.
  --repo <key-or-URL>[@<ref>]
                    For "sand new": clone this repository in the sandbox into
                    /workspace/<name>, through the Git proxy of the control
                    plane, with your Git login. A key: owner/name (GitHub),
                    dev.azure.com/<org>/<project>/<repo> (Azure DevOps), or a
                    Git URL. <ref>: a branch, a tag or a commit ID. Repeat for
                    each more repository (at most 20). Needs a control plane,
                    and a cloud sandbox or --harness.
  --depth <n>       For "sand new --repo": a shallow clone of n commits
                    (1 to 1000), for each --repo.
  --harness <name>  Agent program: ${harnesses.join(", ")}.
  --link            Connect directly to the connection program in the sandbox
                    (sand-link), not through the backend.
  --new-token       (Preview.) For a sandbox with the credentials outside: the
                    control plane makes a new sandbox token, sets new egress
                    rules, and revokes the old token. Use it if the requests of
                    the sandbox get 401 with a message about the egress proxy.
  --start           For pull, cp and code: start the sandbox if it is stopped.
                    Without it, these commands need a sandbox that runs.
  --no-open         For code: prepare the SSH host, but do not start VS Code.
  --json            Write JSON output.
  --search <text>   For docs: find the lines that contain the text, in all topics.
  --help            Show this text, or with a command, the help of the command.

Environment:
  SAND_HOME      Folder for the catalog. Default: ~/.sand
  SAND_BACKEND   Default backend. Default: docker
  SAND_CONTROL_TOKEN
                 An Entra token for the control plane. Default: the sign-in
                 ("sand signin") gives the token.
  SAND_AZURE_TOKEN
                 An Entra token for the azure backend. Same default.
  SAND_ENTRA_STORE
                 "file": keep the sign-in in a file in SAND_HOME, not in the
                 credential store of the operating system.
  SAND_AZURE_SUBSCRIPTION, SAND_AZURE_RESOURCE_GROUP, SAND_AZURE_GROUP,
  SAND_AZURE_REGION
                 Where the azure backend makes sandboxes. They have priority
                 over "azure" in config.json.
  SAND_DOCKER    The Docker client program. Default: docker
  SAND_DEBUG     "1": print the stack trace of an error that stops sand.
`;
}
