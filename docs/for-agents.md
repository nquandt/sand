# For agents: learn sand from the CLI

This page is for an agent (or a script) that must use and configure `sand` with no other source.
All the user docs are in the `sand` program. You need no access to the source repository or to the internet.

## Find the information

| You want to | Run |
| --- | --- |
| See the list of topics | `sand docs` |
| Read one topic | `sand docs <topic>`, for example `sand docs guide` |
| Find a word in all topics | `sand docs --search <text>` |
| See all commands and options | `sand help` |
| See the help of one command | `sand help <command>` or `sand <command> --help` |
| Know the version of sand, the control plane, and the base image | `sand version` |
| See the configuration | `sand config` |

The docs in the program are for the version of that program. Read them, not a copy from a different version.

## A first session

Do these steps in this sequence. Stop at the first step that fails, and read the topic in the right column.

| Step | Command | Topic |
| --- | --- | --- |
| 1. Make sure that the control plane is configured. | `sand config` | `configuration` |
| 2. Make sure that the computer is signed in. | `sand login` (it shows the logins) | `guide` |
| 3. Make a sandbox from a local Git checkout. | `sand new <name> --from <path> --harness omp` | `agents` |
| 4. Give a prompt and wait for the result. | `sand send <name> "<prompt>" --wait` | `turns` |
| 5. Read the result. | `sand result <name> --json` | `turns` |
| 6. Get the work back as a Git ref. | `sand pull <name>` | `git` |
| 7. Remove the sandbox when the work is done. | `sand delete <name>` | `guide` |

`sand signin` and `sand login <provider>` open a browser and need a person. If a command tells you to sign in, stop and ask the person to run that command.

## Rules for an agent

- Do not try to get a token, a login, or a key. The control plane keeps the logins. A sandbox never holds one.
- Do not run `gh auth login` in a sandbox. Git requests go through the Git proxy of the control plane (`sand docs git`).
- Push a feature branch. A push to `main`, `master`, or the default branch fails on purpose.
- Restore packages with the feed settings of the project and the real feed URLs. Never look for a feed token: Sand adds the credential outside the sandbox (`sand docs guide`, "Package feeds").
- `docker`, `docker compose` and `docker build` work as on a computer. A message that starts with `sand:` is a rule of Sand, not a fault: do not try a way around it.
- Use `--json` where a command has it, and read the exit code. `sand wait` and `sand result` give their exit codes in `sand help wait` and `sand help result`.
- `sand delete` removes the sandbox and its data. Run `sand pull` first.

## Where to read more

| Subject | Topic |
| --- | --- |
| Install, sign in, logins, the first sandbox | `guide` |
| Harnesses, models, sessions, approval mode | `agents` |
| Prompts with no terminal (subagent use) | `turns` |
| Terminal, VS Code, and file copy | `web` |
| Git access and the Git rules | `git` |
| Settings and environment variables | `configuration` |
| What does not change between versions | `stable-surface` |
| All commands and options | `cli` |
