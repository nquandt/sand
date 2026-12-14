# User guide

This guide is for an engineer who uses `sand`. You need no access to the source repository.
You need the address of the control plane of your organization. Your team gives you that address.

`sand` gives you sandboxes: isolated computers for an agent or for your own work.
A sandbox is in the cloud or on your computer (Docker). The agent in a sandbox uses the model logins that you give one time.

## 1. Install

1. Open the address of the control plane in a browser.
2. Sign in with your work account.
3. Open Settings. Go to the section "The sand CLI".
4. Select the system of your computer in "Computer". Select "Get the install command".
5. Paste the command in a terminal (on Windows: PowerShell).
6. Open a new terminal.
7. Run `sand version`.

The command does three things:

- It downloads the `sand` program from the control plane.
- It installs the program in the folder `~/.sand` and puts `~/.sand/bin` on the `PATH`.
- It writes the settings of the control plane to `~/.sand/config.json`.

The command works for 10 minutes. After that time, select "Get the install command" again.

If you already have the program file from a different source, run it with these arguments:

```
<program> install --control https://<address of the control plane> --path
```

## 2. Sign in

Do these steps one time for each computer.

```
sand signin
```

The browser opens for the sign-in with your work account.
On a computer with no browser, use `sand signin --device`. It shows a code that you type in a browser on a different device.
`sand` keeps the sign-in in the credential store of the operating system. You do not sign in again while you use `sand`.

## 3. Log in to the model providers

Do these steps one time. The logins are for all your computers and all your sandboxes.

```
sand login
sand login github-copilot
sand login github
```

- `sand login` with no name shows the providers and the status of each login.
- `sand login github-copilot` gives the agents access to the models of GitHub Copilot.
- `sand login github` gives the sandboxes Git access to GitHub (`git clone`, `git push`).
- `sand login azure-devops` gives the sandboxes Git access to the Azure DevOps organizations of the deployment. It
  uses your sand sign-in, thus there is usually no page to open. If your tenant needs one more step, it shows a code.

The control plane keeps the logins and refreshes them. A sandbox never holds a login.
You can also do the logins on the page of the control plane, in the section "Logins".

Set the models that a new agent session uses:

```
sand config models github-copilot/<model>
```

## 4. Make a sandbox and start the agent

In the folder of a Git checkout:

```
sand new fix1 --backend azure --from . --harness omp
sand agent fix1
```

- `--backend azure` makes the sandbox in the cloud. The control plane makes it. You need no cloud account.
- `--from .` copies the checkout into the sandbox, with the work that is not committed. Ignored files are not copied.
- `--harness omp` selects the agent program. `omp` is the only harness for a new sandbox.
- `sand agent` opens the agent session in your terminal.

One step does the same: `sand agent fix1 --new --backend azure --from .` makes the sandbox if it does not exist,
then opens the agent session. With no name, the sandbox gets the name of the `--from` folder:
`sand agent --new --from .`. `sand code <name> --new` does the same for VS Code. Without `--new`, `sand agent` and
`sand code` in a terminal ask "Make it now?" when no sandbox has the name. `sand new` stays for a sandbox that you
want to set up before you connect.

For omp, `sand agent` is the same as `sand chat` (preview). The control plane tracks the chat session of the sandbox, and the web chat shows the same session. Type a prompt and press Enter. Type `/help` for the commands. Type `/quit` to disconnect. The agent continues in the sandbox.

You can also open the agent session on the page of the control plane, for example on a telephone.

With no `--backend`, `sand` makes the sandbox in Docker on your computer.
A local sandbox needs Docker and the base image `sand-base:latest`. The installed program cannot build that image. Ask your team for the image.

## 5. Get the work back

```
sand pull fix1
git diff HEAD refs/sand/fix1/<branch>
git merge refs/sand/fix1/<branch>
```

`sand pull` writes the work of the sandbox to the Git ref `refs/sand/<name>/<branch>` in your checkout.
It does not change your files, your index, or your branches. You decide when to merge.

The sandbox must run. If it is stopped, `sand pull` stops with an error and does not start it.
Run `sand start fix1` first, or add `--start`. `sand pull` never gives old contents of a stopped sandbox.

If you did `sand login github`, the agent can also push a branch from the sandbox.

If a push from the sandbox fails, the agent runs `sand-handoff` in the sandbox and gives you its output. The output has the commands that pull the commits to your computer and push them from there (docs/git.md, "When a push fails").
For a sandbox that the web page made, clone the repository first, then run `sand pull <name> <repo> --into <clone>`.

### The tools of a project

The base image has no toolchains of a project (for example the .NET SDK). It has `mise`. The agent installs the missing tools with mise: the skill `sand-tools` has the procedure.

- mise reads `mise.toml` or `.tool-versions` of a repository in `/workspace` with no trust prompt. Without these files, the agent uses the version files of the project, for example `global.json`.
- The tools go into `~/.local/share/mise` on `/state`. They stay when the sandbox stops.
- The downloads go to the hosts of each tool. A sandbox with egress rules can block a host. [not verified in a cloud sandbox]

### Docker in the sandbox

The agent uses `docker`, `docker compose` and `docker build` as on a computer. On Azure the containers run in a Docker
host of the sandbox, which starts at the first Docker command (that command can take about a minute).

- A build uses BuildKit (the builder `sand` of the sandbox). `FROM` an image that you built or tagged in the sandbox
  works.
- A refusal of Sand starts with `sand:`, for example `sand: privileged containers are not allowed`. It is a rule, not
  a fault: do not try a way around it.
- With the egress `deny`, a pull from Docker Hub (also a `# syntax=` line) needs a public Docker Hub feed in the
  catalog of the control plane. Ask your team.
- A `RUN` step that restores packages from a feed with a credential needs one line in the Dockerfile and one flag:
  see "The certificate authority of the sandbox" in `docs/docker-design.md`.

### Package feeds

When your team puts the feeds of your organization in the catalog of the control plane, `dotnet restore`, `npm ci`
and the other clients work in the sandbox with the real feed URLs of the project (`NuGet.config`, `.npmrc`) and no
token in the sandbox. You select nothing: the sandbox gets each feed that you may use. `sand feeds <name>` shows them.
A request that Sand refuses (a write, or a feed that the sandbox does not get) gets `403` or `405` with a `sand:`
message. The options `--feed` and `--no-default-feeds` are deprecated.

## 6. Daily commands

| Command | Function |
|---|---|
| `sand list` | Show your sandboxes and their state. |
| `sand show <name>` | Show one sandbox. |
| `sand attach <name>` | Open a shell in the sandbox. |
| `sand exec <name> -- <command>` | Run one command in the sandbox. |
| `sand stop <name>` | Stop the sandbox. Its files stay. |
| `sand start <name>` | Start the sandbox again. |
| `sand delete <name>` | Remove the sandbox and its files. |
| `sand usage` | Show the model tokens that your sandboxes used. |
| `sand services` | List configured service grants and their expiry. |
| `sand services grant <name|appId>` | Grant or renew access for an app-only service. |
| `sand services revoke <name|appId>` | Revoke access; the service stops acting for you at once. |
| `sand cp <path> <name>:<path>` | Copy a file or a folder to the sandbox. |
| `sand cp <name>:<path> <path>` | Copy a file or a folder from the sandbox. |
| `sand code <name> [<folder>]` | Open the sandbox in VS Code (Remote-SSH). |

`sand cp`, `sand pull` and `sand code` need a sandbox that runs. They do not start a stopped sandbox unless you add `--start`.
For example, `sand services grant planner` lets the service `planner` act for you with an app-only token. Run `sand services` to see grant state and expiry, or `sand services revoke planner` to stop it. sand web offers the same controls under **Settings → Services**.

A cloud sandbox stops after 15 minutes with no activity. `sand agent` and `sand start` start it again.

Caution: Do `sand pull` before `sand delete`. A delete removes all files of the sandbox.

### Copy files

- A path in the sandbox that is not absolute is in `/workspace`. `fix1:` alone is `/workspace`.
- A copy of a folder makes a new folder. It does not merge into a folder that is there: the copy stops with an error.
  A copy of a file replaces a file.
- If the destination is a folder that is there, the copy goes into it with the same name.
- A copy that does not complete does not change the destination.
- Links and special files from the sandbox are not written on your computer. `sand cp` tells you how many it did not write.
- The copy goes directly to the sandbox (sand-link). The sandbox must have the base image recipe 5 or newer.

### VS Code

`sand code` needs VS Code with the extension "Remote - SSH", the program `ssh`, and the program `sand-link` on your computer.
Put `sand-link` in `~/.sand/bin`. Your team gives you the file (see "Not built" in `docs/release.md`).

1. Run `sand code fix1`. The first time, it makes an SSH key in `~/.sand/ssh` and writes the file `~/.sand/ssh/config`.
2. One time on each computer, tell VS Code about that file. Do one of these:
   - Add this line at the top of `~/.ssh/config`: `Include "<home>/.sand/ssh/config"`. `sand code` prints the exact line.
   - Or set the VS Code setting `remote.SSH.configFile` to `<home>/.sand/ssh/config`.
3. Run `sand code fix1` again. VS Code opens a window for the host `sand-fix1`, in the folder of the workspace.

The SSH connection goes through `sand-link`. The sandbox has no public SSH port and no password.
`sand` does not change `~/.ssh/config`. Use `--no-open` to write the settings and not start VS Code.
To test with no VS Code: `ssh -F ~/.sand/ssh/config sand-fix1 true`.

While the SSH connection is open, `sand` keeps a cloud sandbox active [not verified]. If the sandbox stops, VS Code loses the connection. Run `sand start fix1`, then reload the VS Code window.

## 7. Give a prompt with no terminal (preview)

```
sand send fix1 "Make the test test/api.test.ts pass" --wait
sand result fix1
```

`sand send` gives one prompt to the agent. The agent works in the background.
`sand wait` waits for the end. `sand result` shows the answer and the changes.
These commands are a preview and can change. See `docs/turns.md`.

## 8. Update

```
sand update
```

The control plane has one version of `sand`. `sand update` gets that version.
`sand` writes a note when the control plane has a newer version. There is no automatic update.

| Command | Function |
|---|---|
| `sand version` | Show the version of your `sand` and of the control plane. |
| `sand update --check` | Tell if the versions are different. |
| `sand update --rollback` | Go back to the version from before the update. |

## 9. If something does not work

| Symptom | What to do |
|---|---|
| `sand` is not a known command. | Open a new terminal. If that does not help, put `~/.sand/bin` on the `PATH`. |
| The download command gives the status 401. | The command is older than 10 minutes. Get a new command from the page. |
| Windows or macOS blocks the program. | Tell your team. The programs have no signature at this time. |
| "this control plane accepts sand ... or newer" | Run `sand update`. |
| A command asks for a sign-in again. | Run `sand signin`. |
| "this user is not admitted to this control plane" | Tell your team. An administrator of the control plane must admit you. |
| The agent has no model. | Run `sand login` and look at the status. Then run `sand config models ...`. |
| The first request is slow. | The control plane sleeps when nobody uses it. Its start can take 30 seconds. |
| A session does not see a new login. | Stop the session (`/exit`) and run `sand agent` again. |

To remove `sand` from a computer: run `sand signout`, delete the folder `~/.sand`, and remove `~/.sand/bin` from the `PATH`.

## More information

- `sand --help`: all commands and options.
- `docs/stable-surface.md`: the commands and files that do not change in a version line.
- `docs/turns.md`: prompts with no terminal.
- `docs/git.md`: Git access from a sandbox.
- `docs/release.md`: how the versions get to your computer.
