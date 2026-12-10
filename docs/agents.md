# Agents and sessions

A harness is an agent program that runs in a sandbox. `src/harness/registry.ts` defines the supported harnesses. The base image has their start scripts.

## Choose a harness

| Harness | What it is | Source |
|---|---|---|
| `omp` | OMP (oh-my-pi). It has a chat bridge for the web app and CLI. | `src/harness/registry.ts`, `images/base/sand-harness-omp` |

Set the harness when you create a sandbox:

```sh
sand new <name> --from <path> --harness omp
```

`sand agent <name> --harness <name>` can select a harness for that start. Without this option, `sand agent` uses the harness saved with the sandbox.

## Select a model

Set OMP's default model priority in `~/.sand/config.json`, under `omp.defaultModels`. Use `sand config models <provider/model>...` to write the list. OMP uses the first listed provider that has a login in the control plane. The code is in `src/client/config.ts`.

Use `--model <provider/model>` where the CLI command supports it: `sand new`, `sand agent`, and `sand send`. `sand new --prompt` and `sand send` use the selected model for the prompt or session. `src/cli/main.ts` applies the option.

## Sessions and terminals

The control plane stores session records, events, and transcript state in `src/control/sessions/store.ts`. It keeps one chat session on a sandbox at a time for its owner. `src/control/sessions/api.ts` handles session commands. `src/control/sessions/hub.ts` streams updates to clients.

For OMP with a control plane, `sand agent <name>` opens the tracked chat session. The web chat and the `sand agent` TUI show the same session. The bridge runs in the sandbox (`src/bridge/main.ts`).

`sand attach <name>` opens a shell in the sandbox. `sand detach <name>` disconnects its terminal clients. It does not stop the agent. These commands do not make another chat session. The terminal keeper is `images/base/sand-session.c`.

## Approval mode

The default approval mode is `auto`. It applies to a new session unless you select another mode. The control plane stores the mode in `src/control/sessions/store.ts`.

- Use `sand new --approval auto|ask` to set the mode for a new OMP chat session. This option needs a control plane and `--harness omp`.
- Use `sand session mode <name> auto|ask` to change an existing chat session.
- Use `sand agent --approval auto|ask` to set approval for a terminal session.
- Change the mode in the web session view. The web app also applies `Auto` and `Ask` to chat sessions.

`Auto` allows open tool approvals. `Ask` shows approval requests. The web app and control plane keep these choices with the session. See [Control plane](control-plane.md).

## Prompts without a terminal

Use `sand send`, `sand wait`, and `sand result` to give work and collect its result. With the control plane and a chat bridge, prompts enter the shared session queue. Without that bridge, `sand send` uses the in-sandbox turn path.

```sh
sand new <name> --harness omp --from <path> --prompt "<first prompt>"
sand send <name> "<next prompt>"
sand wait <name>
sand result <name>
```

`sand new --prompt` creates the sandbox and sends its first prompt. `sand wait` waits for the latest sent prompt. `sand result` shows the answer, status, model, and uncommitted files. These commands are preview. See [Turns: use a sandbox as a subagent](turns.md).

## Agent identities and Git access

An agent identity gives a sandbox access to Azure without putting an Entra credential in the sandbox. The control plane checks the identity and provides access through the identity endpoint. See [Agent identities](agent-identity.md).

The sandbox has no Git token. Git requests go through the control plane's Git proxy. See [Git access](git.md).

## Get the work back

Run `sand pull <name>` to write sandbox changes to a Git ref in your checkout. It does not change your current files, index, or branches. Review the ref before you merge it.

```sh
sand pull <name>
git diff HEAD refs/sand/<name>/<branch>
```

A Git push from the sandbox cannot change `main`, `master`, or the repository's default branch. Push a feature branch, then open a pull request. The agent can open the pull request with the GitHub tools of the MCP gateway (`github__*`), when the gateway has them (see [GitHub from a sandbox](git.md#github-from-a-sandbox) and [MCP](mcp.md)). Else the agent gives you the address from `sand-handoff`.

## If something does not work

| Symptom | Try this |
|---|---|
| `sand` is not a known command. | Open a new terminal. If needed, add `~/.sand/bin` to `PATH`. |
| A command asks you to sign in again. | Run `sand signin`. |
| The agent has no model. | Run `sand login`, check the login status, then set `sand config models`. |
| The first request is slow. | The control plane may be starting after sleep. Wait and try again. |
| A session does not see a new login. | Exit the session and run `sand agent` again. |

See the full [If something does not work](guide.md#9-if-something-does-not-work) list in the user guide.
