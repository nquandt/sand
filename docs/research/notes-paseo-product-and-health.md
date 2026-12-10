# Paseo as a product and as an open-source project (UI, features, project health) — state on 2026-11-24

Notes on method: facts come from paseo.sh, its docs, the GitHub repository `getpaseo/paseo` (verified as the official repo), the GitHub REST API (queried 2026-11-24/25 UTC), the changelog, and two third-party articles. I did not install Paseo. The public web app (app.paseo.sh) shows only a connect screen without a daemon, so screen descriptions come from the website screenshots, docs and release notes, not from hands-on use. Some GitHub search counts were cut off by rate limits; those are marked.

## 1. What is Paseo, who makes it, business model, purpose, roadmap

### Takeaway
Paseo is a free, Apache-2.0 "agentic development environment" (daemon + desktop/mobile/web/CLI clients) built by one full-time maintainer, Mohamed "Mo" Boudra, with no investors; money comes from sponsors and from Paseo Hub (a hosted or self-hosted event/trigger service with a paid Pro plan). There is no public roadmap and the maintainer states that all product decisions stay with him.

### Cited Findings
- Official repo is `github.com/getpaseo/paseo`; description "Orchestrate multiple coding agents from desktop and mobile"; created 2025-10-13. — [GitHub](https://github.com/getpaseo/paseo)
- Website headline: "The agentic development environment"; page title "Run Claude Code, Codex, Copilot, OpenCode from anywhere". Current download is v0.17.4. — [paseo.sh](https://paseo.sh)
- Docs: "For agent-driven development, Paseo replaces your IDE"; desktop app for macOS, Windows, Linux with conversation, editor, terminal, diffs, browser in split panes; daemon owns agents and workspaces; clients connect directly or by optional E2EE relay. — [Why Paseo](https://paseo.sh/docs/why)
- License: LICENSE says Apache-2.0 for Paseo's own code, copyright "2025-present Mohamed Boudra"; GitHub shows "Other/NOASSERTION" because the file has a preface on third-party parts. — [LICENSE](https://raw.githubusercontent.com/getpaseo/paseo/main/LICENSE). One search snippet said AGPL-3.0; this is wrong for the current repo (possibly from an old fork or an older state) — [contradicting review confirms Apache-2.0](https://andrew.ooo/posts/paseo-review-orchestrate-coding-agents-desktop-mobile/)
- Maintainer: "Mo" (GitHub `boudra`, X `@moboudra`), a single full-time maintainer; website says there are no investors and that funding offers were declined to stay independent. — [paseo.sh](https://paseo.sh)
- Funding: GitHub Sponsors, Open Collective, Buy Me a Coffee, company sponsorship (logo placement), and Paseo Hub. First sponsor Hoplite ("Cloud coding agents") since v0.11.4 (2026-10-15). — [paseo.sh](https://paseo.sh), [changelog](https://paseo.sh/changelog)
- Paid part: Hosted Hub (hub.paseo.sh) has a Free plan (one seat, a monthly agent-run allowance, no card, no expiry) and a Pro plan (unlimited runs, more seats, team invitations). Self-hosted Hub is the same open-source software with no plans or billing. Prices are not on the docs page. — [Hub hosted docs](https://paseo.sh/docs/hub/hosted)
- The relay is optional, off until enabled, end-to-end encrypted; no telemetry, no tracking, no required Paseo account. — [docs/product.md](https://raw.githubusercontent.com/getpaseo/paseo/main/docs/product.md), [Connectivity](https://paseo.sh/docs/connectivity)
- History: started September 2025 as a push-to-talk voice interface for Claude Code (maintainer statement on HN, as reported by a reviewer). — [andrew.ooo review, 2026-11-11](https://andrew.ooo/posts/paseo-review-orchestrate-coding-agents-desktop-mobile/)
- Stated philosophy: "Paseo has a lean, opinionated core built to be extended"; "Agents are the focus"; specialized workflows belong in plugins; "Product, design, architecture, and workflow decisions remain with the maintainer"; "An alternative client can explore a different interface while using the same daemon." — [docs/product.md](https://raw.githubusercontent.com/getpaseo/paseo/main/docs/product.md)
- Roadmap: none published. CONTRIBUTING says "There is no feature request backlog or commitment to implement a discussion." — [CONTRIBUTING.md](https://raw.githubusercontent.com/getpaseo/paseo/main/CONTRIBUTING.md)

### Inferences
- The business model is "free self-hosted core + paid hosted Hub for teams and automation". Team features are where the maintainer puts the paid tier; this matters for upstream contributions in that area.
- The product statement invites alternative clients and plugins on top of the daemon/SDK. A separate UI on the Paseo daemon protocol fits the maintainer's stated direction better than large changes to the core app.

### Gaps
- Hub Pro price and the size of the Free run allowance: the docs point to paseo.sh/hub, which I did not read.
- No legal entity / company name found; the copyright holder is the person.

## 2. UI walk-through (what a user sees and does)

### Takeaway
The UI is workspace-centred: a left sidebar of projects with workspaces under them (with status groups, host name, elapsed time), and a main area of tabs and split panes that hold agent chats, terminals, files, diffs, PRs and browser tabs; the mobile app is a native client that claims full parity. A "Command Center" (palette) and an Explorer sidebar (Files / Changes) are the two other main navigation surfaces.

### Cited Findings
Sidebar and navigation
- Website screenshot: left sidebar has New workspace, History, Schedules and a plugin view ("Release Radar"); below are "Pinned" and "Workspaces" sections; tasks are grouped by status such as "Ready to review", "Working", "Done"; each row shows the machine (for example devbox, mac-mini), elapsed time and a pass badge. — [paseo.sh](https://paseo.sh)
- Docs: projects are the top level of the sidebar; each project contains its workspaces (example: project `my-app` with workspaces `main`, `fix-login-flow`, `redesign-settings`). — [Workspaces](https://paseo.sh/docs/workspaces)
- Sidebar items can be reordered and hidden (0.8.0, 2026-09-10); workspace rows show last activity by default (0.11.0, 2026-10-07); plugins can add sidebar views, header and footer items (0.11.0, 0.16.0); a sidebar usage/quota summary is on by default (0.17.2, 2026-11-22). — [changelog](https://paseo.sh/changelog)
- Command Center: search and actions for workspaces, layout, PR/MR number search (0.7.0), "command center tabs" (0.16.0); New terminal, New browser, New agent, Changes and Files are opened from it. — [changelog](https://paseo.sh/changelog), [Run parallel tasks](https://paseo.sh/docs/parallel-development)
- First-run flow (per a Windows walk-through, July 2026): "Add Project" → enter directory path → project shows in the side menu → "New Workspace" under it → chat screen → "Select Model" picks agent and model. First-run setup for Desktop and web was added in 0.15.2 (2026-11-05), with project suggestions from earlier CLI folders. — [Gigazine, 2026-07-05](https://gigazine.net/gsc_news/en/20260705-paseo/), [changelog](https://paseo.sh/changelog)

Workspace creation
- New workspace: select project, set Isolation (Project directory / New worktree / Existing worktree), choose starting ref (for example `origin/main`), choose agent and model, submit a task. A workspace can exist with no agent. Import session is on the New workspace screen. — [Workspaces](https://paseo.sh/docs/workspaces), [Run parallel tasks](https://paseo.sh/docs/parallel-development), [changelog](https://paseo.sh/changelog)

Chat / timeline view
- Website screenshot: chat in project "paseo" with a `/release-beta` slash command; the agent runs shell commands and shows a progress checklist (to-do list with done and in-progress items); a model selector sits in the composer. — [paseo.sh](https://paseo.sh)
- Chat display features from release notes: collapsible completed turns and grouped tool calls (0.14.0); expandable plan cards (0.9.0); question cards with option previews for Claude (0.12.0); permission cards (0.16.1 fixed "Claude Bypass approving actions that should have shown a permission card"); per-turn and session timing, token, cache and cost stats (0.17.2); Mermaid fullscreen viewer (0.8.0); slash and @ pickers in the composer; Enter/Cmd+Enter send choice, sent-message recall (0.14.0); Steer (redirect a running turn); Find in chat (0.9.0); Content width setting (0.11.0). — [changelog](https://paseo.sh/changelog)
- Subagents: workers "appear in the Subagents track near the composer", and the main agent is notified when a worker ends. Pi task lists and pi-subagents runs appear in the same track (0.10.0). Background task controls for Claude Code, Codex, OpenCode v2 (0.16.0). — [Orchestration](https://paseo.sh/docs/orchestration), [changelog](https://paseo.sh/changelog)
- CLI permission control exists too: `paseo permit allow` / `deny`. — [changelog 0.12.0](https://paseo.sh/changelog)

Files, diffs, git, PRs
- Explorer sidebar with Files and Changes, standalone Diff tabs, settings for where content opens, drag-and-drop tabs (0.6.0, 2026-08-25); Explorer tabs behave like workspace tabs (0.11.0); file panels (0.13.0); Find and replace in file panes (0.9.0); files are editable in the app. — [changelog](https://paseo.sh/changelog)
- Changes panel in the website screenshot: branch name, count of changed files, uncommitted +/- totals, diff view. "Change base" picker added in 0.16.0. — [paseo.sh](https://paseo.sh), [changelog](https://paseo.sh/changelog)
- PRs: Pull request tab opens automatically once per workspace (0.9.0); PR/MR watching (0.17.1); a reviewer lists commit, push, PR, checks and merge as in-app actions. The "parallel tasks" doc, however, tells users to commit and open a PR "using your normal Git workflow, either in the workspace terminal or through the agent". — [changelog](https://paseo.sh/changelog), [andrew.ooo](https://andrew.ooo/posts/paseo-review-orchestrate-coding-agents-desktop-mobile/), [Run parallel tasks](https://paseo.sh/docs/parallel-development)
- `gh` CLI must be installed and signed in on the daemon host for PR-aware worktrees and some orchestration features. — [Getting started](https://paseo.sh/docs)

Terminals, browser, services
- Terminals are tabs in a workspace; they survive daemon restarts and replay 10,000 lines on reconnect (0.15.0); image paste into terminals (0.13.0); mobile text selection and a tablet key bar. — [changelog](https://paseo.sh/changelog)
- Built-in desktop browser tabs ("New browser"), with optional browser automation tools for agents. — [Run parallel tasks](https://paseo.sh/docs/parallel-development), [docs nav: Browser](https://paseo.sh/docs)
- Per-worktree dev-server hostnames (branch-name URLs) to avoid port clashes are reported by reviewers; the docs page instead says to give each copy a different port. — [andrew.ooo](https://andrew.ooo/posts/paseo-review-orchestrate-coding-agents-desktop-mobile/); differs from [Run parallel tasks](https://paseo.sh/docs/parallel-development)

Voice, notifications, usage
- Voice: dictation and text-to-speech, local models by default (SenseVoice, Whisper downloadable), optional OpenAI speech; voice mode is opt-in since 0.14.0 (2026-10-29). — [paseo.sh](https://paseo.sh), [changelog](https://paseo.sh/changelog)
- Usage dialog/sheet: quota windows per account per provider, forecasts, OpenRouter credit balance; `paseo usage` in the CLI. — [changelog](https://paseo.sh/changelog)

Clients
- Desktop: Electron, bundles and starts its own daemon; macOS 13+, Windows, Linux. — [GitHub README](https://github.com/getpaseo/paseo), [changelog 0.8.0](https://paseo.sh/changelog)
- Mobile: native iOS and Android (Expo), "Full client and native, not a WebView", claimed full parity; foldable and tablet layouts. — [paseo.sh](https://paseo.sh), [changelog](https://paseo.sh/changelog)
- Web: hosted at app.paseo.sh, or served by the daemon itself (off by default; `features.webUi.enabled`), same version as the daemon. On 2026-11-24 app.paseo.sh opened a "Welcome to Paseo — Connect your computer to get started" screen with only "Direct connection", "Paste pairing link" and "Settings" (v0.17.4). — [Web UI docs](https://paseo.sh/docs/web-ui), [app.paseo.sh](https://app.paseo.sh)
- CLI: `paseo run` (`--provider`, `--worktree`, `--host`, `--cwd`, `--no-wait`, `--output-schema`), `paseo ls`, `attach`, `send`, `workspace create`, `schedule create --cron`, `daemon pair/status/restart`, `plugin add`, `hub init/deploy`, `usage`, `permit`. — [GitHub README](https://github.com/getpaseo/paseo), [andrew.ooo](https://andrew.ooo/posts/paseo-review-orchestrate-coding-agents-desktop-mobile/), [changelog](https://paseo.sh/changelog)
- Also: TypeScript SDK `@getpaseo/client`, Docker image `ghcr.io/getpaseo/paseo` (daemon + web UI, no agent CLIs inside), plugin system with a registry/gallery. — [GitHub README](https://github.com/getpaseo/paseo), [Getting started](https://paseo.sh/docs)

### Inferences
- The UI has no "artifact" concept; the nearest things are file panels, image previews with zoom/pan, Mermaid viewer and browser tabs. A sand "artifacts" view would be new work or a plugin.
- The UI is built for engineers (worktrees, diffs, terminals, base refs). Nothing in the docs targets users who are not engineers.

### Gaps
- No hands-on check of the timeline rendering per tool type, the exact permission-card design, or notification behaviour (push notifications on mobile are implied but I found no doc page for them).
- I did not view YouTube demos.

## 3. Connectivity user experience: many hosts, SSH, relay, direct (added on coordinator request)

### Takeaway
A user adds each daemon as a "host" in Settings → Add host, with three transports: Direct connection (host, port, optional SSL, optional password), relay pairing (QR code or pairing link), and Remote SSH (`ssh://user@host`). SSH is for Paseo Desktop and the CLI only; mobile uses relay or direct/Tailscale; the docs do not state SSH support for the web client. SSH only tunnels to a daemon that already runs on the remote machine.

### Cited Findings
- Overview statement: "Paseo Desktop and the CLI can connect through SSH. Mobile clients can connect through the Paseo relay or directly over Tailscale." — [Connectivity](https://paseo.sh/docs/connectivity)
- SSH uses the local OpenSSH client to reach a daemon that already runs; it does not install, start or configure Paseo on the remote host. Requirements: daemon started on the remote host; `ssh user@host` works with a key or agent; non-interactive SSH; respects the user's OpenSSH config; Paseo never asks for an SSH password. — [Connectivity#ssh](https://paseo.sh/docs/connectivity#ssh)
- Desktop steps: Settings → Add host → Remote SSH → enter `ssh://user@host` (optional `:2222` SSH port, optional `?daemonPort=7777`; default remote daemon address is `127.0.0.1:6767`). If the remote daemon has a password, fill "Daemon password"; it is saved with the host and sent on each connection. — [Connectivity#ssh](https://paseo.sh/docs/connectivity#ssh)
- CLI: `paseo --host ssh://user@host ls -a`; `--host` goes before the command; `run --cwd` needs a directory that exists on the remote host. — [Connectivity#ssh](https://paseo.sh/docs/connectivity#ssh)
- Relay: off until enabled. Desktop: Settings → your host → Pair a device → Enable relay → scan QR in the phone app or copy the pairing link. CLI: `paseo daemon pair`. Since 0.10.3 pairing links ask for confirmation before a connection to a new host or a host whose key/relay changed. — [Connectivity](https://paseo.sh/docs/connectivity), [changelog](https://paseo.sh/changelog)
- Direct/Tailscale: set `daemon.listen` to the tailnet IP:6767 in `~/.paseo/config.json`, restart the daemon; phone: Settings → Add host → Direct connection → Host, Port 6767, "Use SSL" off → Connect. If the host is already paired by relay, the direct connection is added to the same host (one host, several connections). — [Connectivity](https://paseo.sh/docs/connectivity)
- Web: the daemon-served UI connects to its own origin automatically; "To control a different daemon, add it as a host from the UI." The hosted app.paseo.sh welcome screen offers only "Direct connection" and "Paste pairing link" (no SSH option) as seen 2026-11-24. — [Web UI docs](https://paseo.sh/docs/web-ui), [app.paseo.sh](https://app.paseo.sh)
- Hosts in the sidebar: each workspace row shows its machine name (devbox, mac-mini in the website screenshot); host settings are reached from a host row in the sidebar / Settings → your host (Overview, Agents, Pair device, Restart daemon). Plugin navigation can "focus the destination host in the sidebar" (PR #5574, merged 2026-11-20). — [paseo.sh](https://paseo.sh), [Connectivity](https://paseo.sh/docs/connectivity), [changelog 0.17.4](https://paseo.sh/changelog), [GitHub PRs](https://github.com/getpaseo/paseo/pulls?q=is%3Apr+is%3Aclosed)
- "Connected hosts for delegating work to other machines" (0.13.0, 2026-10-24): agents and the CLI can manage agents on another reachable Paseo host. — [changelog](https://paseo.sh/changelog), [Orchestration](https://paseo.sh/docs/orchestration)
- SSH support date: 0.7.0 (2026-08-31), "SSH connections to existing remote daemons from Desktop and the CLI". — [changelog](https://paseo.sh/changelog)
- Limits and failure modes in the docs: "SSH connects but Paseo is refused" → daemon not started on the remote; "Password required" over SSH → remove and add the SSH connection again with the daemon password; password auth does not encrypt traffic (use TLS or a tunnel on networks that are not trusted); `daemon.hostnames` allowlist against DNS rebinding. — [Connectivity](https://paseo.sh/docs/connectivity), [Web UI docs](https://paseo.sh/docs/web-ui)
- Security statement on exposure: "Anyone who can reach the listening address can use your agents." Auth is one shared daemon password (bcrypt), not user accounts. — [Web UI docs](https://paseo.sh/docs/web-ui), [andrew.ooo](https://andrew.ooo/posts/paseo-review-orchestrate-coding-agents-desktop-mobile/)

### Inferences
- The host model is "one user, many personal machines": every client keeps its own list of hosts; there is no central registry of hosts in the core app (Hub has an organization-level "Daemons" list, but that is for triggers, not for the interactive UI).
- For sand, SSH is not usable from a browser or phone client (it needs a local OpenSSH binary), so a web UI for remote sandboxes would have to use direct WebSocket (through a reverse proxy) or the relay.
- Projects and workspaces live on a host (a project is a directory on a daemon machine). I found no statement that one sidebar project spans several hosts.

### Gaps
- How the sidebar orders or groups projects from several hosts (one merged list with a host label, or a host switcher) is not described in the docs; the screenshot suggests a merged list with a machine label per workspace, but I could not confirm it hands-on.
- No doc statement on a maximum number of hosts or on behaviour when a host is offline.

## 4. Definition of "project" and "workspace"; more than one repository; agent grouping

### Takeaway
A project is one directory (git repo, "GitHub project", or any folder) on one daemon machine; a workspace is the task container under it with one working directory and many sessions (agents), terminals, browsers and diffs. There is no first-class project with several repositories: a community PR for it was never taken, and the related issue was closed as "not planned".

### Cited Findings
- "Project: The top level of the sidebar. A project can be a git repository, a GitHub project, or any directory on a machine running the Paseo daemon." Workspace: "the place where a task happens", has a working directory, holds several sessions; Paseo is "organized around workspaces, not chats". Session: an agent run inside a workspace, shown as a tab. Worktree: one way to give a workspace its own directory and branch. — [Workspaces](https://paseo.sh/docs/workspaces)
- Several workspaces can share one worktree; Paseo removes a worktree it created when the last workspace on it is archived; archive has a six-second undo that does not restore uncommitted files. — [Workspaces](https://paseo.sh/docs/workspaces), [changelog 0.16.0](https://paseo.sh/changelog)
- Agents in one workspace share its working directory; "New agent" in a workspace adds a second agent (for example a reviewer). A bare `paseo run` from a human shell makes a new workspace; the same command run by an agent makes a subagent in the caller's workspace. — [Run parallel tasks](https://paseo.sh/docs/parallel-development), [Workspaces](https://paseo.sh/docs/workspaces)
- Git and GitHub are not required; worktrees are optional. — [paseo.sh FAQ](https://paseo.sh)
- Multi-repo: PR #1461 "feat: multi-repo projects — add a parent folder containing multiple git repos as one project" (2026-06-10, +1,050 lines) was closed the same day by its author ("Opened in wrong repo — intended for personal fork"); another user asked for it upstream. — [PR #1461](https://github.com/getpaseo/paseo/pull/1461)
- Issue #1194 (multi sub-repository projects cannot show and manage git changes) was closed "not planned" on 2026-07-31 as a duplicate of #308, which is also closed "because issues here are for bugs. Workflow ideas belong in Discussions". A user question in that thread ("How do you pass context/info from frontend workspace agent to backend workspace agent?") got no product answer. — [Issue #1194](https://github.com/getpaseo/paseo/issues/1194)
- A recent bug title mentions "large multi-repo parents", which shows users do add a parent folder of repos as a plain-directory project. — [Issue #10592](https://github.com/getpaseo/paseo/issues/10592)

### Inferences
- Today's workaround for many repos is a parent folder as a non-git project (then no worktree isolation and a weak Changes panel) or one project per repo with cross-workspace orchestration. sand's "project = many repos + many sandboxes to one goal" does not map to a Paseo concept; "one repo per workspace" does map well.
- The fork by `thiagormendonca` (multi_git project kind) is prior art for how to add this.

### Gaps
- I did not read GitHub Discussions for a maintainer statement on multi-repo projects (search rate limit); the maintainer's position is known only from the closed issue and PR.

## 5. Agent harnesses and how the UI differs per harness

### Takeaway
Ten harnesses have native integrations (Claude Code, Codex, GitHub Copilot, OpenCode, Pi, Oh My Pi, Antigravity, Muse Code, fx, Hoplite) and about 38 more, including Cursor and Gemini CLI, run through ACP from an in-app catalog. The UI is one shared timeline; differences per provider show up as feature gaps (modes, permission cards, subagent track, usage, import), not as separate screens.

### Cited Findings
- Native list and ACP catalog (Amp, Auggie, Cline, Cursor, Devin CLI, Factory Droid, Gemini CLI, goose, Junie, Kilo Code, Kiro CLI, Qwen Code and others); Oh My Pi is off by default; fx and Hoplite are added from Settings. — [Supported providers](https://paseo.sh/docs/supported-providers)
- Paseo runs the user's installed CLIs with the user's own credentials and does not change their behaviour; it does not ship an agent. — [paseo.sh FAQ](https://paseo.sh), [Getting started](https://paseo.sh/docs)
- Copilot is native (usage tracking added 0.16.0). Cursor is ACP only. — [Supported providers](https://paseo.sh/docs/supported-providers), [changelog](https://paseo.sh/changelog)
- Parity is uneven: per a reviewer, Antigravity lacked prompts, Paseo MCP tools and steering, and lost transcripts after a daemon restart; 0.17.1 (2026-11-21) then added Antigravity permission modes, tool approvals and session import. Background task controls exist only for Claude Code, Codex, OpenCode v2. Stats per turn are for "several providers". — [andrew.ooo](https://andrew.ooo/posts/paseo-review-orchestrate-coding-agents-desktop-mobile/), [changelog](https://paseo.sh/changelog)
- Contribution rule: "Do not reshape a shared abstraction around one provider while leaving the others unsupported or inconsistent." — [CONTRIBUTING.md](https://raw.githubusercontent.com/getpaseo/paseo/main/CONTRIBUTING.md)
- Providers can be added by plugins (provider plugins) and "custom providers". Agent profiles save provider, model, thinking level, mode and feature settings. — [docs nav](https://paseo.sh/docs), [Orchestration](https://paseo.sh/docs/orchestration)

### Inferences
- Harness-agnostic UI is a real, enforced design goal of the project, and all four sand harnesses are covered (Claude Code, OMP/pi and Copilot natively; Cursor CLI by ACP with fewer features).

### Gaps
- The docs have no capability matrix per provider; exact gaps for Cursor over ACP and for Copilot are not documented on the pages I read.

## 6. Team features: sharing, many users, auth, roles, admin, audit

### Takeaway
The core app is single-user: one daemon, one optional shared password, no user accounts, roles, session sharing or audit. Team functions exist only in Paseo Hub (organizations, seats, team invitations on Pro, shared run history, "Open in Paseo" links for signed-in members), and Hub is about triggers and run history, not about live shared sessions.

### Cited Findings
- Daemon auth is an optional password (`paseo daemon set-password`); the API and WebSocket require it; several clients can use the same daemon. — [Web UI docs](https://paseo.sh/docs/web-ui), [docs/product.md](https://raw.githubusercontent.com/getpaseo/paseo/main/docs/product.md)
- Hub "adds event triggers, schedules, inbound webhooks, shared run history, and team access on top of your daemons." — [Hub FAQ](https://paseo.sh/docs/hub/faq)
- Hub has organizations; integrations (GitHub, Linear, Slack, Discord) belong to the organization; daemons enroll in the organization and must grant `hub.execute` locally; Activity lists recent trigger runs; run details are visible only to signed-in members of the organization. — [Hub concepts](https://paseo.sh/docs/hub/concepts)
- Free plan = one seat; Pro = more seats and team invitations. — [Hub hosted](https://paseo.sh/docs/hub/hosted)
- "Hub does not sandbox the coding agent process on your machine." Triggers have sender allowlists (`from_users`). — [Hub concepts](https://paseo.sh/docs/hub/concepts), [Hub FAQ](https://paseo.sh/docs/hub/faq)
- An open community PR proposes "managed Goals and Agent Teams" (#8460, 2026-11-01, not merged); title search for multiplayer / multi-user / collaboration found no feature issue or merged work. — [GitHub search results](https://github.com/getpaseo/paseo/pulls?q=is%3Apr+team+OR+multiplayer+in%3Atitle)

### Inferences
- Multiplayer sessions, roles, an admin plane and audit are not in Paseo and not on any stated plan; in a fork they are all new work, and upstream would likely see them as outside the "lean core" (and near the paid Hub area).
- Because several clients can attach to one daemon at once, a basic "two people watch the same session" works at the protocol level if both hold the daemon password, but without identity or permissions.

### Gaps
- Hub roles (owner/member), sign-in method and audit depth are not described on the pages I read (Hub Security, Activity, Configuration pages not read).
- No maintainer statement found for or against multiplayer in the core app.

## 7. Orchestration: agents that start agents, schedules, loops, MCP tools, skills

### Takeaway
Orchestration is a main selling point: with the built-in Paseo MCP tools (off by default) or the CLI, an agent can create workspaces and worktrees, start agents on any configured provider (also on other hosts), message, steer, stop them and collect results; schedules, heartbeats, skills, agent profiles, plugins, an SDK and Hub triggers complete it.

### Cited Findings
- Agents can launch agents with any provider/model on the host, send prompts by ID, check progress, stop, collect results, create workspaces and worktrees, and manage agents on another reachable host. Tools are enabled in Settings → your host → Agents; off by default. — [Orchestration](https://paseo.sh/docs/orchestration)
- "Agents can now steer another agent's running turn" (0.17.2). — [changelog](https://paseo.sh/changelog)
- Schedules run prompts in new agents at set times (UI "Schedules" in the sidebar, chat and CLI: `paseo schedule create --cron`); heartbeats prompt an existing agent periodically. — [Orchestration](https://paseo.sh/docs/orchestration), [docs nav](https://paseo.sh/docs), [andrew.ooo](https://andrew.ooo/posts/paseo-review-orchestrate-coding-agents-desktop-mobile/)
- Skills: `/paseo-handoff`, `/paseo-advisor`, `/paseo-committee`; install with `npx skills add getpaseo/paseo`. — [GitHub README](https://github.com/getpaseo/paseo)
- Plugins: can add screens, sidebar views, slash commands, composer controls, MCP servers per session, tools for specific agents, providers, worktree-creation hooks; installed from a registry, npm or Git; "Agents can modify the Paseo UI without a restart, including on mobile". Plugins run with the daemon user's permissions and are not sandboxed. — [paseo.sh](https://paseo.sh), [changelog](https://paseo.sh/changelog), [andrew.ooo](https://andrew.ooo/posts/paseo-review-orchestrate-coding-agents-desktop-mobile/)
- Hub triggers: GitHub, Linear, Slack, Discord events, schedules, inbound webhooks; one YAML file per trigger in `.paseo/triggers/`; follow-up events on the same thread continue the same agent session; offline daemon → run stays queued until `max_runtime`. — [Hub overview](https://paseo.sh/docs/hub), [Hub FAQ](https://paseo.sh/docs/hub/faq)
- Agent recovery after daemon restart is optional and off by default (0.15.0). — [changelog](https://paseo.sh/changelog)

### Inferences
- The Subagents track covers both harness-native subagents (Claude, Codex, Pi) and Paseo-started workers; this is close to the "subagent views" sand wants.

### Gaps
- "Loops" as a named feature: not found in the docs pages read (heartbeats and schedules are the nearest).

## 8. Project health (November 2026)

### Takeaway
Very popular and very active (about 25.1k stars, 6,788 commits, about 16 stable releases in the last 31 days), but with a bus factor of one: `boudra` has 5,390 commits and the next human has 35. Outside pull requests are "closed by default"; some small fixes get merged within days, but a large or opinionated upstream contribution has a low chance, and pre-1.0 releases bring frequent small breaking changes.

### Cited Findings
- 2026-11-24/25: 25,112 stars, 3,115 forks, 55 watchers; 6,788 commits on main; last push 2026-11-25 UTC; Discussions enabled. — [GitHub repo](https://github.com/getpaseo/paseo), [GitHub API](https://api.github.com/repos/getpaseo/paseo)
- Open issues 1,014; closed issues 3,107; open PRs 1,199; merged PRs 2,620; closed-unmerged PRs 1,829 (search API, 2026-11-24). — [issues](https://github.com/getpaseo/paseo/issues), [pulls](https://github.com/getpaseo/paseo/pulls)
- Contributors by commits: boudra 5,390; paseo-bot[bot] 774; github-actions[bot] 104; cleiter 35; mcowger 30; colonelpanic8 14; ragokan 11; nikuscs 11; others below 10. — [contributors](https://github.com/getpaseo/paseo/graphs/contributors)
- Commits per week for the last 12 weeks: 67, 71, 46, 133, 171, 113, 170, 146, 157, 141, 159, 166. — [GitHub stats API](https://api.github.com/repos/getpaseo/paseo/stats/participation)
- Release cadence: stable releases 0.13.0 (2026-10-24) to 0.17.4 (2026-11-23) = 16 stable releases plus 7 betas in one month; a minor version about each week; betas come 1 to 5 days before each minor. Versions went 0.1.110 → 0.2.0 on 2026-07-24. — [releases](https://github.com/getpaseo/paseo/releases)
- PR policy (verbatim): "Pull requests are closed by default. I may reopen the ones I want to take forward."; "PRs adding more than roughly 3,000 lines of production code are unlikely to be accepted."; "Satisfying all of the above does not mean your pull request will be merged."; "I may narrow it, reshape it, or use it as a reference for my own implementation. You will be credited"; "Feature requests opened as issues will be closed."; "There is no formal process for becoming a maintainer." — [CONTRIBUTING.md](https://raw.githubusercontent.com/getpaseo/paseo/main/CONTRIBUTING.md)
- Merged outside PRs (examples): #10698 mdbraber, MCP tokens out of argv, created 2026-11-24, merged 2026-11-25; #10252 pedrovieira, word/line selection in diff views, 1 day; #10232 luoph, Antigravity usage, 1 day; #9719 i386, bundle goose plugin, 6 days; #2299 cleiter, 3 days; #5574 discwl, plugin navigation focuses host in sidebar, created 2026-09-28, merged 2026-11-20 (53 days). — [closed PRs](https://github.com/getpaseo/paseo/pulls?q=is%3Apr+is%3Aclosed)
- Closed-unmerged outside PRs (examples, closed 2026-11-22 to 11-25): #10357 browser profile per tab; #10531 draggable sidebar divider; #10534 find workspace by agent ID; #10591 pin Explorer plugin panels; #10511 "RFC: plugin customization of built-in controls and usage UI"; #8255 open terminal tabs from deep links; #4852 (first version of the argv credential fix, open 2 months, closed when #10698 was merged). Many are closed on the day they are opened. — [closed PRs](https://github.com/getpaseo/paseo/pulls?q=is%3Apr+is%3Aclosed+is%3Aunmerged)
- Counts: all-time merged PRs not authored by boudra = 1,089 (this includes bot-authored PRs); closed-unmerged not by boudra = 1,729. Since 2026-10-24: 76 merged PRs not by boudra or paseo-bot. — [GitHub search](https://github.com/getpaseo/paseo/pulls?q=is%3Apr+is%3Amerged+-author%3Aboudra)
- Release notes credit many outside contributors (0.16.0 lists more than 55 handles; 0.17.1 lists 23), including for work the maintainer implemented again. — [changelog](https://paseo.sh/changelog)
- A bot (`paseo-bot`) triages: closes duplicates and feature-request issues and points users to Discussions. — [Issue #1194](https://github.com/getpaseo/paseo/issues/1194)
- Breaking or "before upgrading" notes in the last three months: 0.8.0 (macOS 13+, plugin migration guide), 0.9.0 (removed daemon config flags), 0.10.0 (relay now checks passwords), 0.11.0 (`paseo plugin add owner/repo` meaning changed), 0.12.0 (`run --background` deprecated; `permit` exit codes), 0.13.0 (plugin hook `timeline` now empty), 0.14.0 and 0.15.0 (downgrade needs a config backup; voice default off), 0.16.0 (SDK field removed). — [changelog](https://paseo.sh/changelog)
- Docs quality: a large docs site (about 60 pages: workspaces, providers, schedules, orchestration, browser, plugins, SDK, Hub, troubleshooting), changelog in English and Chinese, READMEs in four languages, in-repo `docs/product.md`, `docs/design.md`, `docs/qa.md`, `docs/architecture.md`, SECURITY.md. — [docs](https://paseo.sh/docs), [repo tree](https://github.com/getpaseo/paseo)

### Inferences
- Bus factor is 1 for product direction and review. The maintainer uses agents and a triage bot to keep a very high pace (about 150 commits per week), so the code base changes fast; a long-lived fork will have a high merge cost unless changes are kept in plugins, the SDK or a separate client.
- Upstream contributions that fit: small, tested bug fixes and new generic extension points. Contributions that do not fit: multi-repo projects, team/multiplayer, admin plane, enterprise auth (large, opinionated, close to Hub).
- Breaking changes are small but occur in almost each minor release (weekly), mostly in the CLI, plugin API and SDK; the project is pre-1.0 with no stated stability promise.

### Gaps
- The count of closed-unmerged outside PRs since 2026-10-24 came back as 71, which looks too low next to about 40 such closures seen in 2026-11-22..25 alone; treat as not reliable (search rate limits hit). Median time-to-merge was not computed.
- Top open issues by reactions and the all-time count of boudra-authored merged PRs could not be fetched (rate limit).
- No statement found on a 1.0 date or on API stability.

## 9. Known complaints and limits from users

### Takeaway
Praise is about polish, mobile parity and mixing harnesses; complaints are about the single maintainer and closed PR policy, regressions from the fast pace, pre-1.0 churn, uneven provider parity, the security model (plugins not sandboxed, one shared password), and the missing multi-repo support.

### Cited Findings
- HN: Show HN posts in March 2026 got 5 to 14 points; "Show HN: Paseo – Beautiful open-source coding agent interface" on 2026-06-02 got 92 points and 54 comments. — [HN thread](https://news.ycombinator.com/item?id=48377250)
- HN reactions as reported: users who moved from other tools (one moved fully from Conductor; one said it "unglued me from my computer"); critics said shipping code from a phone is "not a flex" and blurs work and private life; others asked how a free local tool can sustain itself; OpenChamber was named as the nearest open-source alternative (better for OpenCode-only users). — [andrew.ooo](https://andrew.ooo/posts/paseo-review-orchestrate-coding-agents-desktop-mobile/), [Gigazine](https://gigazine.net/gsc_news/en/20260705-paseo/)
- Reviewer's list of limits (2026-11-11): bus factor of one; regressions from the release pace (0.15.0 fixed duplicated subagent rows and stale sidebar titles); 946 open issues and 1,020 open PRs then; CLI flags renamed; uneven provider parity; no published performance figures; plugins run with the daemon user's permissions; Antigravity ran with `--dangerously-skip-permissions`. The reviewer did not install Paseo. — [andrew.ooo](https://andrew.ooo/posts/paseo-review-orchestrate-coding-agents-desktop-mobile/)
- Recent bug classes in release notes: daemon crash on session close, wrong Git repo selection, conversation loss from path case-sensitivity, lost worktree commits on archive, startup crash with 8+ background workspaces, permission card bypass (0.16.1). — [changelog](https://paseo.sh/changelog)
- Multi-repo display/management request closed as not planned. — [Issue #1194](https://github.com/getpaseo/paseo/issues/1194)
- The Docker image has no agent CLIs; users must add them. — [Getting started](https://paseo.sh/docs)

### Inferences
- The permission-related bugs (0.16.1) and the unsandboxed plugin model matter for a company deployment; sand would need its own controls and not trust the daemon as a security boundary.

### Gaps
- I did not read r/PaseoAI, Discord or X threads directly; Reddit and Discord sentiment is not covered. HN comments are second-hand from two articles.

## 10. Known forks and companies that build on Paseo

### Takeaway
There are about 3,100 GitHub forks, mostly personal; I found no company that publicly ships a product built on a Paseo fork. The nearest commercial ties are Hoplite (sponsor and bundled provider) and provider vendors that have native integrations.

### Cited Findings
- 3,115 forks on 2026-11-24; search shows many personal forks and mirrors (zheng1, omercnet, agrinman, devrsi0n, gitee mirrors). — [GitHub](https://github.com/getpaseo/paseo), [example fork](https://github.com/omercnet/paseo)
- A personal fork with multi-repo projects exists (author of PR #1461 says it was meant for a personal fork). — [PR #1461](https://github.com/getpaseo/paseo/pull/1461)
- Hoplite ("Cloud coding agents") is a sponsor and an opt-in provider in the catalog since 0.11.3/0.11.4 (2026-10-15). — [changelog](https://paseo.sh/changelog)
- The docs have a "Related projects" page and the site has comparison pages for Conductor, Superset, OpenChamber, Happy Coder, Codex App, Claude Desktop, OpenCode Desktop, Orca. — [docs nav](https://paseo.sh/docs), [paseo.sh](https://paseo.sh)
- The maintainer explicitly welcomes alternative clients on the same daemon and SDK-based dashboards. — [docs/product.md](https://raw.githubusercontent.com/getpaseo/paseo/main/docs/product.md)

### Inferences
- No evidence of a maintained, diverged company fork means no proof yet that a long-lived fork can keep pace with upstream.

### Gaps
- The "Related projects" page (paseo.sh/docs/community) was not read; it may list third-party clients and plugins.
- No systematic check of the fork network for active diverged forks.
