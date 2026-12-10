# Alternatives to Paseo: UIs that manage and orchestrate coding agents (state: 24 November 2026)

Scope note: Paseo is the baseline only. Research budget allowed about 30 searches and page reads. Facts below carry a source. Items marked UNVERIFIED come from secondary sources or could not be checked against the primary repository in this run. Star counts are as shown on the fetched page on 24 Nov 2026 and were not cross-checked.

Source keys used below:
- [DEV9] = https://dev.to/agentiknet/9-coding-agent-orchestrators-honestly-compared-dated-sourced-and-one-of-them-is-mine-3kpk (July 2026; author maintains a competing tool, agentproto)
- [PARADEV] = https://paradev.com/compare/superset-vs-t3-code (vendor page of Superset/Paradev, updated 5 Nov 2026; competitor bias)
- [AWESOME] = https://github.com/andyrewlee/awesome-agent-orchestrators
- [ACP-AGENTS] = https://agentclientprotocol.com/get-started/agents.md
- [ACP-CLIENTS] = https://agentclientprotocol.com/get-started/clients.md

## 1. Which project is "Herder"?

### Takeaway
"Herder" is almost certainly **herdr** (github.com/herdrdev/herdr): a Rust terminal multiplexer with agent status awareness, Apache-2.0. It is a terminal UI, not a web UI, so it is a source of ideas (status detection, socket API, SSH machine list), not a fork candidate for a web chat UI. Two other projects have similar names.

### Cited Findings
- herdr: Apache-2.0, Rust ("one rust binary, no electron"), about 52.7k stars, 1,884 commits, 522 open issues; client/server design where terminals keep running in a background server when the client closes or SSH drops; saved SSH machines combine into one agent list; agents can control herdr through a CLI and a socket API; panes marked working / blocked / idle; no web UI mentioned — [herdrdev/herdr](https://github.com/herdrdev/herdr)
- A blog (30 Aug 2026) describes "Herder" with the same features: Rust, about 20 agent CLIs (Claude Code, Codex, OpenCode, Cursor agent, Copilot CLI, Grok, Qwen, Kilo, Droid, Amp, Devin, Kiro); status from lifecycle hooks where the agent has them, else pattern match on the bottom of the terminal buffer; `--remote` runs the server on an SSH host; CLI and local socket API let one agent start, prompt, wait for and read another; pre-1.0, protocol upgrades can kill panes; Windows cannot be a remote target — [MindStudio blog](https://www.mindstudio.ai/blog/herder-terminal-agent-multiplexer/)
- The awesome list gives herdr as "a terminal runtime" at github.com/herdrdev/herdr — [AWESOME]
- Search results also show the repository under ogulcancelik/herdr and many forks, and license differs between copies (AGPL in some, Apache-2.0 in others) — [search result: ogulcancelik/herdr](https://github.com/ogulcancelik/herdr), [Better Stack guide](https://betterstack.com/community/guides/ai/herdr-ai-agent/)
- Nearest other matches: (a) "Herder" in minhuw/skills, a task orchestrator engine for Claude Code and Codex with plan graphs, six-round implement/review loops, a Judge, and a loopback-only live dashboard — [minhuw/skills](https://github.com/minhuw/skills); (b) "Herd" (herd-os/herd), GitHub-native orchestration in Go whose workers run Claude Code, OpenCode, Codex, Cursor headless, latest v0.8.30 — [pkg.go.dev herd](https://pkg.go.dev/github.com/herd-os/herd@v0.8.30)

### Inferences
- herdrdev/herdr is probably the current home and ogulcancelik/herdr the original author's repository (moved to an organization). The older AGPL copies suggest a license change to Apache-2.0; confirm with the LICENSE file history before any reuse.
- herdr's approach (PTY + hooks + screen heuristics) gives the widest harness coverage with zero adapters but produces no structured transcript, so it cannot give formatted turns, tool calls, to-dos or a subagent view.

### Gaps
- Could not confirm with the user which of the three they meant. Could not verify herdr's latest release date (releases section did not render). The 52.7k star figure is as shown on the page; not cross-checked.

## 2. Candidate facts: license, stack, clients, activity

### Takeaway
The category split into three groups by November 2026: (a) local desktop "worktree managers" (Conductor, Emdash, Superset/Paradev, Nimbalyst, Sculptor, Orca), (b) "one server, many clients" control surfaces that can run on a remote machine (T3 Code, Jean, OpenCode, Paseo, Happy, OpenHands), and (c) terminal multiplexers (herdr, Claude Squad, cmux). Group (b) is the only group relevant to a fork. Permissive licenses dominate (MIT, Apache-2.0); Claude Squad and Paseo are AGPL-3.0. Two earlier leaders are no longer safe bets: Vibe Kanban (company closed April 2026) and Crystal (deprecated February 2026).

### Cited Findings
**T3 Code (pingdotgg/t3code)**
- MIT (name and logos are trademarks of T3 Tools, Inc., excluded from the grant); about 77.9k stars, 13,687 commits; TypeScript with some Rust inferred from file names; clients: web, desktop, iOS, Android showing the same threads from one server; "limited review capacity", features need an approved discussion first — [pingdotgg/t3code](https://github.com/pingdotgg/t3code)
- v0.1.0 on 15 Oct 2026, v0.1.7 on 4 Nov 2026; desktop for macOS/Windows/Linux, `t3` CLI, MCP server; README calls the project "very very early" — [PARADEV]

**Jean (coollabsio/jean)**
- Apache-2.0; Tauri v2, React 19, Rust, TypeScript, Tailwind v4, shadcn/ui, Zustand, TanStack Query, Pierre Diffs, xterm.js; 1.4k stars; desktop (macOS tested, Windows "not fully tested", Linux community tested), headless `jean-server` for Linux, full UI in a browser over HTTP/WebSocket; Docker images on ghcr.io — [coollabsio/jean](https://github.com/coollabsio/jean)

**OpenCode (sst/anomalyco opencode)**
- `opencode serve` runs a headless HTTP server with an OpenAPI 3.1 spec; the TUI is a client of it; HTTP Basic auth by `OPENCODE_SERVER_PASSWORD`; `--cors` for origins — [OpenCode server docs](https://opencode.ai/docs/server/)
- Newer docs: web UI is served from the same server as the TUI, available by default and password protected; remote access through `opencode pair --remote` (OpenTunnel, end-to-end encrypted); default listen is localhost — [OpenCode web docs](https://opencode.ai/docs/cli/web)
- assistant-ui publishes an OpenCode runtime package `@assistant-ui/react-opencode` — [assistant-ui repo](https://github.com/assistant-ui/assistant-ui)

**OpenHands**
- MIT for everything except the `enterprise/` directory; core `openhands` and `agent-server` Docker images are MIT; Enterprise is source-available and needs a license after one month; multi-user organizations, RBAC and SSO/SAML are Enterprise only — [OpenHands enterprise vs OSS](https://docs.openhands.dev/enterprise/enterprise-vs-oss)
- Listed as a self-hostable control center that "can drive ACP agents" — [AWESOME]; OpenHands is also listed as an ACP agent — [ACP-AGENTS]

**Superset, renamed Paradev in October 2026 (paradevai/paradev)**
- MIT per its own page (16.6k stars); macOS desktop, Linux AppImage experimental, no Windows; iOS and Android apps; local-first desktop, Remote Access to macOS/Linux hosts, "Bring Your Own Cloud" Linux server, managed cloud workspaces; CLI, MCP server, TypeScript SDK, Slack bot; paid tiers (Pro $20/seat, Team $60, Ultra $200); Enterprise SAML SSO, SCIM, audit logs — [PARADEV]
- License conflict: an earlier version of the same vendor's pages called Superset source-available under Elastic License 2.0 — [search summary of superset.sh compare pages](https://superset.sh/compare)

**Emdash (generalaction/emdash)**
- Apache-2.0 per README (one aggregator says MIT); desktop UI runs locally, and over SSH the repository, worktrees, Git, terminals and agents run on the remote host; recommends tmux on the remote, else an SSH drop can kill PTYs; SSH agent/key/password auth stored in OS keychain — [Emdash README](https://raw.githubusercontent.com/generalaction/emdash/main/README.md), [Emdash remote docs](https://emdash.sh/docs/remote-development)
- "30+ supported agent providers" — [Superset compare page](https://superset.sh/cs/compare/superset-vs-emdash) (competitor source)

**Conductor (conductor.build)**
- Closed source, free, macOS only, "Conductor Cloud" variant exists; Claude Code, Codex, Cursor; no programmatic surface; diff viewer and PR flow praised — [DEV9]
- Conflict: one comparison lists it as Apache-2.0 open source — [Morph comparison](https://www.morphllm.com/comparisons/superset-vs-conductor-vs-emdash); two other sources say proprietary — [DEV9], [PARADEV]. Treat as closed.

**Crystal → Nimbalyst**
- Crystal (Electron) was deprecated in February 2026; Nimbalyst is the successor: open source (license not named), macOS/Windows/Linux plus a native iOS app, session kanban, linked task board, worktree isolation, per-session diff sidebar; Claude Code and Codex — [DEV9]

**Vibe Kanban (BloopAI)**
- Bloop closed on 10 April 2026; project continues as community-maintained open source; remote services (kanban issues, comments, projects, organisations) removed after 30 days and the app moved to a fully local architecture — [vibekanban.com/blog/shutdown](https://vibekanban.com/blog/shutdown)
- Since v0.1.44 (24 April 2026) project pages show "Project functionality has been retired"; Apache-2.0 — [BloopAI/vibe-kanban releases](https://github.com/BloopAI/vibe-kanban/releases), [Nimbalyst commentary](https://nimbalyst.com/blog/vibe-kanban-after-bloop-whats-next/) (competitor)

**Claude Squad**
- AGPL-3.0; TUI over tmux and git worktrees; Claude Code, Codex, Gemini, Aider; no API — [DEV9]

**Happy (slopus/happy) and forks**
- Mobile and web client for Claude Code and Codex with end-to-end encryption; MIT (per a listing); self-hostable Happy Server — [slopus/happy](https://github.com/slopus/happy), [openalternative listing](https://openalternative.co/happy)
- "Desktop app and CLI with an end-to-end encrypted mobile app; supports any ACP agent from the CLI" — [AWESOME]; Happy is listed as an ACP web and mobile client — [ACP-CLIENTS]
- Happier (happier-dev/happier): fork/alternative that supports Claude Code, Codex, Gemini, OpenCode with a self-hosting focus — [happier README](https://cdn.jsdelivr.net/gh/happier-dev/happier@main/README.md)

**Omnara**
- Web and mobile apps Apache-2.0; started as a Claude Code CLI wrapper, rebuilt on the Claude Agent SDK because upstream changes made wrapping unmaintainable; pivoted in 2026 to a hosted voice-first managed-agents platform — [DEV9], [omnara-ai/omnara](https://github.com/omnara-ai/omnara)

**Sculptor (Imbue)**
- Open-sourced under MIT; desktop app running Claude Code, Pi and others in parallel, each in its own worktree with branch, terminal and diff; experimental research preview; Mac and Linux — [imbue-ai/sculptor](https://github.com/imbue-ai/sculptor), [imbue.com/product/sculptor](https://imbue.com/product/sculptor)

**CodexMonitor (Dimillian/CodexMonitor)**
- Orchestrates multiple Codex agents across local workspaces; the awesome list places it on its "resting" list (low activity) — [AWESOME]

**Claudia / opcode**
- Described as "no longer actively developed" — [DEV9]

**Cline Kanban**
- Board UI for coordinating agents; compatible with Claude Code, Codex and Cline — [cline.bot/cli](https://www.cline.bot/cli)

**oh-my-pi (can1357/oh-my-pi, "omp") and pi (badlogic/pi-mono)**
- omp is a fork of Mario Zechner's Pi; README has a section "ACP: editor-drivable agent" (runs inside Zed); a `/collab` feature shares a live session through a my.omp.sh browser link — [oh-my-pi README](https://raw.githubusercontent.com/can1357/oh-my-pi/main/README.md)
- pi-mono contains a `web-ui` package of web components for AI chat interfaces, published as `@mariozechner/pi-web-ui` — [pi-mono mirror](https://gitee.com/wtbian/pi-mono)
- Community pi web UIs: kkkiio/pi-web-ui (a Pi extension that starts an HTTP + WebSocket server inside the Pi process, 127.0.0.1:3001, no auth) — [README](https://cdn.jsdelivr.net/npm/@kkkiio/pi-web-ui@0.1.1/README.md); Vochsel/pi-web (Bun monorepo, talks to Pi over RPC mode) — [repo](https://github.com/Vochsel/pi-web); ashwin-pc/pi-web (Tailscale-friendly, token auth) — [repo](https://github.com/ashwin-pc/pi-web); pipane (derived from pi-mono web-ui v0.75.3) — [ecosyste.ms](https://awesome.ecosyste.ms/projects/github.com%2Fmike-heunher%2Fpipane)
- Pi reaches ACP through a separate "pi-acp adapter" — [ACP-AGENTS]

**Other 2026 projects worth knowing (from the awesome list, one line each; not checked individually)** — [AWESOME]
- Self-hosted web: Open Session (tellahq/opensession: server runs sessions in worktrees, web UI, PR review), Garcon (cfal/garcon: browser + mobile workspace, diff review, cross-agent transfer), Open Walnut, Sillage, tlbx (persistent PTY in browser), TaskHandoff (web control plane running Codex in Docker workspaces), Hub by Icons8.
- Team / multi-user: Trina AX (team web workspace, file access follows each person's folder permissions), Nuphos (desktop + web, team runs agents across people and machines, Claude Code and Codex through ACP adapters), qm (yc-software/qm: multiplayer harness with isolated workspaces per teammate), Hotline (team chat room with per-agent computers, runs Claude Code and Codex over ACP), Agora, Octop (Tencent), OtoDock, Multica (managed agents platform for assigning tasks).
- Kanban: kandev, kanzo, Agetor, Kander, KanVibe, Agent Kanban, dev-3.0.
- Desktop: Orca (stablyai/orca: desktop + mobile, remote WSL/SSH hosts), cmux (Ghostty-based macOS terminal), AionUi, Friday, Volt (all "any ACP agent").

**UI component libraries**
- assistant-ui: MIT (optional paid Assistant Cloud for thread persistence); about 13.4k stars; runtimes: Vercel AI SDK (`@assistant-ui/ai-sdk`), LangGraph/LangChain, AG-UI (`@assistant-ui/react-ag-ui`), A2A (`@assistant-ui/react-a2a`), Google ADK, OpenCode (`@assistant-ui/react-opencode`), custom data stream; tool calls rendered as React components via `makeAssistantToolUI`, inline human approvals — [assistant-ui repo](https://github.com/assistant-ui/assistant-ui)
- assistant-ui is a headless runtime layer (threads, branching, streaming, attachments, tool calls); sister project Tool UI gives copy-paste tool-call components (approvals, forms, tables) each with a Zod schema — [assistant-ui/tool-ui](https://github.com/assistant-ui/tool-ui), [designrevision comparison](https://designrevision.com/alternatives/assistant-ui) (SEO-style source)
- Vercel AI Elements: open-source React components on shadcn/ui for the AI SDK (Conversation, Message, PromptInput, code-block and more), targets React 19 and Tailwind 4; installed as source into your repo (`npx ai-elements add ...`); v1.9 added components and an agent skill — [vercel/ai-elements](https://github.com/vercel/ai-elements), [Vercel changelog 1.9](https://vercel.com/changelog/ai-elements-1-9); a separate "AI code elements" release exists — [Vercel changelog](https://vercel.com/changelog/ai-code-elements)
- CopilotKit is the company behind AG-UI; tool rendering through `useFrontendTool` — [designrevision comparison](https://designrevision.com/alternatives/assistant-ui)
- pi-web-ui (`@mariozechner/pi-web-ui`): web components (not React) for chat interfaces — [pi-mono mirror](https://gitee.com/wtbian/pi-mono)

### Inferences
- For "internal network use" none of the permissive licenses (MIT, Apache-2.0) restrict a company fork. AGPL-3.0 (Claude Squad, Paseo, possibly old herdr copies) obliges source release to network users; inside one company this is usually acceptable but needs a legal check. Elastic License 2.0 (older Superset claim) forbids offering it as a managed service to third parties but allows internal use. OpenHands `enterprise/` must be excluded from any fork.
- T3 Code has by far the most momentum of the fork candidates in group (b), but at v0.1.x with a closed contribution policy; a fork will diverge fast.

### Gaps
- Not verified in this run (no source fetched): Kanna, Zed agent panel details, Kilo Code "agent manager", OpenCode desktop app, current activity of Happy/Omnara/Sculptor/Emdash repositories (commit dates), Nimbalyst license, exact AI Elements component list for agents (tool, task, plan, queue; the llms.txt page returned 404). Background from before June 2026, not rechecked: Zed is GPL-3.0 with a native (not web) agent panel and is the reference ACP client; Kanna was a small web UI over the Claude Agent SDK; Kilo Code had an Agent Manager panel in its VS Code extension; AI Elements had Tool, Task, Reasoning, Sources, Artifact and Web Preview components.
- Maintainer names and commit dates as of November 2026 were not collected per project.

## 3. Architecture: local process or remote server, single-user or multi-user, auth

### Takeaway
No open candidate offers what sand needs out of the box: a central multi-user web control plane with enterprise sign-in in front of many remote sandboxes. Almost all are "one user, one server, shared secret" (token or password, with Tailscale advised). The ones with real organization auth keep it in a paid tier (OpenHands Enterprise, Paradev Enterprise). Entra ID would have to be added by sand in every case, most simply by keeping sand's control plane as the authenticating gateway.

### Cited Findings
- T3 Code: one server (`t3 up`) on any of your machines, reached through T3 Connect (relay, free up to 3 machines), LAN or Tailscale; no managed cloud; managed per-machine policies including Windows Group Policy; multi-user not addressed — [PARADEV], [pingdotgg/t3code](https://github.com/pingdotgg/t3code)
- Jean: headless `jean-server`; token auth on by default; the desktop app connects to many remote `jean-server` instances, grouped by server in one sidebar, and actions run on the server that owns the project; advises Tailscale and TLS in front; warns against binding 0.0.0.0 on untrusted networks — [coollabsio/jean](https://github.com/coollabsio/jean)
- OpenCode: server per machine with HTTP Basic auth; web UI served by the same server; remote by tunnel pairing — [OpenCode server docs](https://opencode.ai/docs/server/), [OpenCode web docs](https://opencode.ai/docs/cli/web)
- OpenHands: `agent-server` is the remote agent execution API (run agents locally, in Docker, on VMs); multi-user orgs, RBAC, SSO/SAML only in Enterprise (source-available, licensed; Helm chart with 30-day trial) — [OpenHands enterprise vs OSS](https://docs.openhands.dev/enterprise/enterprise-vs-oss), [OpenHands/OpenHands](https://github.com/OpenHands/openhands)
- Paradev (Superset): local-first desktop; remote hosts and own-cloud Linux server; SAML SSO, SCIM, audit logs in Enterprise — [PARADEV]
- Emdash: desktop UI must run locally; remote only by SSH from the workstation — [Emdash remote docs](https://emdash.sh/docs/remote-development)
- Happy / Happier / Reemoat / AgentDeck: relay model with end-to-end encryption between a CLI on the agent machine and mobile/web clients — [ACP-CLIENTS]
- herdr: server on an SSH host, terminal client local — [herdrdev/herdr](https://github.com/herdrdev/herdr)
- Vibe Kanban: remote/organization services removed; fully local now — [vibekanban.com/blog/shutdown](https://vibekanban.com/blog/shutdown)
- Community pi web UIs: server inside the agent process, localhost, no auth or a token — [kkkiio README](https://cdn.jsdelivr.net/npm/@kkkiio/pi-web-ui@0.1.1/README.md), [ashwin-pc/pi-web](https://github.com/ashwin-pc/pi-web)
- Team-oriented newcomers exist (Trina AX, Nuphos, qm, Hotline, Octop) — [AWESOME]

### Inferences
- The Jean pattern ("one UI, many servers, each server owns its projects") maps directly onto sand: one web UI, each sandbox runs a small agent server, and sand's control plane replaces the per-server token with Entra-backed short-lived tokens and proxies the WebSocket. This also matches the memory note "no tokens in the sandbox".
- A fork of a single-user server (T3 Code, Jean, OpenCode) placed inside each sandbox gives per-sandbox chat quickly, but the cross-sandbox views (projects, sandbox lifecycle, multiplayer) still have to be built in sand's own UI. A fork therefore saves the transcript renderer and harness adapters, not the control plane.

### Gaps
- Auth details of a remote T3 Code server (pairing, token format) were not on the fetched page. Whether any of the team projects (Nuphos, Trina AX, qm) support OIDC/Entra was not checked.

## 4. Harness support and interface (ACP, SDK, stream-json, PTY)

### Takeaway
Three integration styles exist: (1) PTY wrapping (herdr, Claude Squad, Paradev's terminal mode, Emdash): any CLI works, no structured transcript; (2) per-harness native drivers (SDK or app-server) for rich chat: T3 Code, Jean, Paradev's chat toggle, Omnara; (3) ACP as the generic adapter: T3 Code, Happy, OpenHands, Nuphos, Hotline, Zed. The mature products combine (2) for the top two or three harnesses and (3) for the rest.

### Cited Findings
- T3 Code: Claude Code, Codex, Cursor, Grok Build, OpenCode, Antigravity, Pi, Muse Code, fx, Kiro (beta), more via the ACP Registry; "each agent is a chat thread that drives the agent through its SDK, app server, or ACP" — [PARADEV], [pingdotgg/t3code](https://github.com/pingdotgg/t3code)
- Jean: Claude, Codex, Cursor, OpenCode, Pi, Command Code, Grok, Kimi Code, Antigravity (beta), Muse; Plan / Build / Yolo modes with plan approval — [coollabsio/jean](https://github.com/coollabsio/jean)
- Paradev: any CLI agent in a persistent terminal (Claude Code, Codex, OpenCode, Cursor Agent, Copilot, Gemini CLI, Mistral Vibe, Amp); chat interface only for Claude Code, Codex, OpenCode and Pi — [PARADEV]
- Omnara abandoned CLI wrapping for the Claude Agent SDK because upstream changes made wrapping unmaintainable — [DEV9]
- herdr: hooks where available, else screen pattern matching ("heuristic") — [MindStudio blog](https://www.mindstudio.ai/blog/herder-terminal-agent-multiplexer/)
- ACP agents of interest to sand: Claude Agent via Zed's SDK adapter; Codex CLI via an adapter; GitHub Copilot (public preview); Cursor; Pi via pi-acp adapter; OpenCode; OpenHands; Gemini CLI; 51 agents listed — [ACP-AGENTS]
- Copilot CLI ACP public preview announced 28 Jan 2026 — [GitHub changelog](https://github.blog/changelog/2026-01-28-acp-support-in-copilot-cli-is-now-in-public-preview/)
- Cursor CLI: `agent acp` over stdio — [Cursor docs](https://cursor.com/docs/cli/acp.md)
- omp: native ACP mode documented in README — [oh-my-pi README](https://raw.githubusercontent.com/can1357/oh-my-pi/main/README.md)
- Pi web UIs use Pi's RPC mode or an in-process extension — [Vochsel/pi-web](https://github.com/Vochsel/pi-web), [kkkiio README](https://cdn.jsdelivr.net/npm/@kkkiio/pi-web-ui@0.1.1/README.md)

### Inferences
- All four sand harnesses (Claude Code, OMP/pi, Copilot CLI, Cursor CLI) are reachable through ACP as of November 2026: two natively (Copilot CLI, Cursor CLI, plus omp), two through maintained adapters (Claude via Zed's adapter over the Agent SDK, pi via pi-acp). No other single interface covers all four.
- Session-file tailing was not found as a primary mechanism in any leading product in this run; it stays useful only for history import.

### Gaps
- Whether Copilot CLI ACP left public preview by November 2026 was not checked. Whether Claude Code has a first-party `--acp` flag is disputed in search results (a Neovim config shows `claude --acp`; the official ACP list shows only the Zed adapter) — [flaviocopes glossary](https://flaviocopes.com/ai-glossary/agent-client-protocol/), [ACP-AGENTS]. How well each ACP adapter exposes subagents, to-dos (plan) and artifacts was not tested.

## 5. Models for projects, workspaces, repos, worktrees and subagents

### Takeaway
The universal unit is "one repository → many git worktrees → one or more agent sessions per worktree". Nobody found in this run has sand's "project = many repos + many agents + one goal" as a first-class object, and none of the fetched pages documents a subagent view beside the root agent. Both are places where sand must design its own model.

### Cited Findings
- T3 Code: one worktree per agent thread, toggle between worktree and local checkout; diff review, commit, push, PR from the app — [PARADEV], [pingdotgg/t3code](https://github.com/pingdotgg/t3code)
- Jean: project → worktrees → multiple sessions per worktree; create/archive/restore/delete, labels and filters; check out a PR as a worktree; integrations with GitHub, Linear, Sentry, CodeRabbit — [coollabsio/jean](https://github.com/coollabsio/jean)
- Conductor: clones the repo and gives each agent its own worktree workspace — [DEV9]
- Nimbalyst: session kanban plus a linked task board, per-session diff sidebar — [DEV9]
- Sculptor: each agent in its own worktree with branch, terminal, diff — [imbue.com/product/sculptor](https://imbue.com/product/sculptor)
- Vibe Kanban's organisations/projects/issues layer was the removed remote part — [vibekanban.com/blog/shutdown](https://vibekanban.com/blog/shutdown)
- Multi-agent coordination outside the transcript: herdr's socket API lets one agent start, prompt, wait for and read another — [MindStudio blog](https://www.mindstudio.ai/blog/herder-terminal-agent-multiplexer/); minhuw "Herder" uses plan graphs with implement/review rounds and a Judge — [minhuw/skills](https://github.com/minhuw/skills)
- Team models: Trina AX ties file access to each person's folder permissions; qm gives isolated workspaces per teammate; Hotline and Agora use shared chat channels with agents — [AWESOME]

### Inferences
- Worktrees are a workstation optimization (many agents, one disk). With one remote sandbox per agent, sand does not need worktrees; the sandbox is the isolation unit. Forking a worktree-centric product means removing or replacing its central concept.
- The kanban/task-board layer (Nimbalyst, Cline Kanban, kandev) is the nearest existing idea to "projects with one goal"; the channel model (Hotline, Agora) is the nearest to multiplayer.

### Gaps
- Subagent rendering (nested transcript, side panel) could not be verified for any candidate from primary sources. Multi-repo workspaces were not documented on any fetched page.

## 6. Strong ideas to copy and clear weak points

### Takeaway
Copy: T3 Code's "one server, every client shows the same threads" and its driver stack (native driver first, ACP fallback); Jean's multi-server sidebar and Plan/Build/Yolo modes; OpenCode's typed OpenAPI server with generated clients; herdr's four-state status (working/blocked/idle/done) and agent-to-agent socket API; Conductor's diff and PR flow; Nimbalyst's push-on-input. Avoid: CLI/PTY scraping for chat, dependence on a vendor relay, and any product whose team features live in a paid tier.

### Cited Findings
- CLI wrapping proved unmaintainable for Omnara; they moved to the SDK — [DEV9]
- Sustainability: Bloop closed and removed Vibe Kanban's cloud features; the article uses it as the reason to treat open-source orchestrators as tools you own — [DEV9], [vibekanban.com/blog/shutdown](https://vibekanban.com/blog/shutdown)
- Claude Squad: limited to 2–5 agents, "dies at screen-lock", human review only — [DEV9]
- Conductor: macOS only, no programmatic surface; strong diff viewer and PR flow — [DEV9]
- T3 Code: self-described "very very early"; limited review capacity — [PARADEV], [pingdotgg/t3code](https://github.com/pingdotgg/t3code)
- Jean: uneven platform testing; Linux-only server needing glibc and OpenSSL 3; non-trivial issue backlog — [coollabsio/jean](https://github.com/coollabsio/jean)
- herdr: pre-1.0, protocol upgrades can kill active panes, heuristic detection — [MindStudio blog](https://www.mindstudio.ai/blog/herder-terminal-agent-multiplexer/)
- Emdash: remote PTYs die on SSH drop without tmux — [Emdash remote docs](https://emdash.sh/docs/remote-development)
- OpenHands: multi-user and SSO are behind the Enterprise license — [OpenHands enterprise vs OSS](https://docs.openhands.dev/enterprise/enterprise-vs-oss)
- AI Elements are installed as source files (shadcn style), so there is no upstream lock — [vercel/ai-elements](https://github.com/vercel/ai-elements)

### Inferences
- The four-state status model plus "needs input" notification is the minimum viable fleet view for non-engineers.
- A typed server API (OpenAPI/JSON-RPC) between UI and agent server is what lets one UI serve desktop, web and mobile; products without it (Conductor, Claude Squad) stay single-surface.

### Gaps
- No hands-on evaluation was done; strengths and weaknesses come from documentation and third-party reviews.

## 7. Protocols for "UI to agent": which is becoming standard

### Takeaway
**ACP (Agent Client Protocol, Zed/JetBrains; JSON-RPC, stdio first) is the de facto standard between a coding-agent harness and a UI as of November 2026**, and gives the most harness coverage for the least adapter work: all four sand harnesses are reachable. AG-UI is a standard between an agent backend and a web frontend (typed event stream over SSE) and is well supported by UI libraries, but coding harnesses do not speak it natively. A2A is agent-to-agent, not UI. The practical design: ACP inside the sandbox (harness ↔ sand adapter), sand's own normalized event stream (optionally AG-UI-shaped) from control plane to browser.

### Cited Findings
- The official ACP agent list has 51 entries, including Claude Agent (adapter), Codex CLI (adapter), GitHub Copilot, Cursor, Gemini CLI, OpenCode, OpenHands, Pi (adapter), Goose, Cline, Kiro CLI, Junie, Qwen Code, Mistral Vibe, Factory Droid — [ACP-AGENTS]
- The ACP client list has well over 100 entries: editors (Zed, JetBrains, Neovim, Emacs, VS Code extensions), desktop apps, web UIs (Happy, Open Walnut, Codeg, tlbx and others), mobile clients — [ACP-CLIENTS]
- Remote transports for ACP are community bridges, not core: acp_rpc_bridge (stdio to "ACP Streamable HTTP"), ACP Remote (WebSocket), AHP-ACP Gateway (persistent WebSocket host), Remote ACP Bridge (outbound-only relay), and an "ACP to AG-UI" SSE bridge for web frontends — [ACP-CLIENTS]
- ACP appears on the Thoughtworks Technology Radar — [Thoughtworks Radar](https://www.thoughtworks.com/radar/platforms/agent-client-protocol-acp); Zed publishes progress reports — [Zed ACP progress report](https://zed.dev/blog/acp-progress-report)
- T3 Code, Paseo, Happy, OpenHands, Nuphos, Hotline, AionUi, Friday and Volt all accept "any ACP agent" — [PARADEV], [DEV9], [AWESOME]
- AG-UI: event-based protocol where the backend emits typed events the frontend consumes; developed by CopilotKit — [dev.to protocol stack](https://dev.to/jubinsoni/the-agent-protocol-stack-mcp-vs-a2a-vs-ag-ui-when-to-use-what-6dn); assistant-ui ships AG-UI and A2A runtimes — [assistant-ui repo](https://github.com/assistant-ui/assistant-ui)
- A2A: agent-to-agent, contributed by Google to the Linux Foundation, adopted by Microsoft and AWS; IBM's "Agent Communication Protocol" (the other "ACP") merged into A2A — [The Register, 30 Jan 2026](https://www.theregister.com/2026/01/30/agnetic_ai_protocols_mcp_utcp_a2a_etc/)
- Name collision warning: "ACP" in protocol comparison articles often means IBM's Agent Communication Protocol, not Agent Client Protocol — [The Register](https://www.theregister.com/2026/01/30/agnetic_ai_protocols_mcp_utcp_a2a_etc/)
- Vendor-specific rich interfaces remain in use beside ACP: T3 Code drives agents "through its SDK, app server, or ACP" — [PARADEV]; OpenCode has its own OpenAPI server — [OpenCode server docs](https://opencode.ai/docs/server/)

### Inferences
- Least adapter work for sand: one ACP client in the sandbox-side agent server covers Claude (via adapter), omp (native), pi (adapter), Copilot CLI (native), Cursor CLI (native), plus Codex, Gemini, OpenCode for free. Native drivers (Claude Agent SDK stream, Codex app-server) are an optional later step for features ACP does not carry.
- ACP is stdio-first; a remote sandbox needs a bridge. sand's control plane already has this role, so a thin "ACP over WebSocket through the control plane" hop is a small, well-precedented piece (several community bridges do it).
- AG-UI is worth using only as the browser-facing wire format if sand picks assistant-ui or CopilotKit and wants their runtime for free; an existing "ACP to AG-UI" bridge shows the mapping is feasible.

### Gaps
- No adoption numbers were found that compare ACP and AG-UI for coding agents. ACP protocol version, and its coverage of subagents, to-do/plan updates, and file artifacts as of November 2026, were not read from the specification in this run. No source declares a single winner.

## 8. Fit for sand (remote sandboxes + Entra ID + harness-agnostic + projects) and ranked table

### Takeaway
No candidate is a good whole-product fork: every one is single-user and worktree-centric, and none has Entra, multi-repo projects, or a verified subagent view. The best path found is **build sand's own web UI on component libraries (assistant-ui or AI Elements) over an ACP-based adapter layer, and borrow architecture from T3 Code and Jean**. If a fork is required, T3 Code (MIT, web-first, one server many clients, ACP) is the first candidate and Jean (Apache-2.0, headless server, multi-server UI) the second; OpenCode's web UI is a fork/embed candidate only if OpenCode itself becomes a supported harness.

### Cited Findings
- All facts used for scoring are cited in sections 2 to 7.

### Inferences
Fit score is 1 (poor) to 5 (good) for sand's case. "Use" = fork / embed / inspiration / skip.

| Rank | Candidate | License | Stack / clients | UI ↔ agent connection | Remote server? Multi-user? | Fit | Use | One-line reason |
|---|---|---|---|---|---|---|---|---|
| 1 | assistant-ui (+ Tool UI) | MIT | React headless runtime + components | You supply runtime: AI SDK, AG-UI, A2A, OpenCode, custom | n/a (library) | 5 | Embed | Thread/runtime layer with tool-call UI; sand keeps control plane, Entra, projects |
| 2 | Vercel AI Elements | Open source (license file not read) | React 19, shadcn, Tailwind 4; copied into repo | AI SDK message shape | n/a (library) | 4 | Embed | Source-owned components, easy to restyle; fewer runtime features than assistant-ui |
| 3 | T3 Code | MIT (trademarked name) | TypeScript (+Rust); web, desktop, iOS, Android | Native SDK / app-server / ACP | Yes, one server per machine; single-user | 4 | Fork candidate / inspiration | Closest architecture; very early (v0.1.x), fast-moving, worktree model, no org auth |
| 4 | Jean | Apache-2.0 | Tauri, React 19, Rust; desktop + browser via jean-server | Per-harness drivers (10 agents) | Yes, headless server with token; UI joins many servers; single-user | 3.5 | Fork candidate / inspiration | Multi-server sidebar matches "many sandboxes"; Rust backend does not match sand's Bun stack |
| 5 | OpenCode web/server | Open source (license not read in this run) | TypeScript; TUI, web, desktop | Own OpenAPI server; OpenCode harness only | Yes, per machine, Basic auth; single-user | 3 | Inspiration / embed if OpenCode is a harness | Best typed client-server API; not harness-agnostic |
| 6 | OpenHands | MIT core; enterprise/ source-available | Python + React web | Own agent-server; can drive ACP agents | Yes; multi-user/SSO only in paid Enterprise | 3 | Inspiration | Proven remote-runtime web product; team features licensed; Python stack |
| 7 | Happy / Happier | MIT (Happy, per listing) | React Native/web + CLI + relay server | CLI wraps agents; any ACP agent | Relay with E2E encryption; single-user | 2.5 | Inspiration | Good mobile/relay and ACP ideas; relay design unnecessary behind a control plane |
| 8 | Team newcomers (Nuphos, Trina AX, qm, Hotline, Open Session) | Not checked | Web/desktop | ACP adapters (Nuphos, Hotline) | Self-hosted, team-oriented | ? (unverified) | Investigate | Only projects aiming at multi-user; maturity and auth unknown |
| 9 | Paradev (ex-Superset) | MIT per vendor (earlier ELv2 claim) | Desktop (macOS first), mobile | PTY for all; chat for 4 harnesses | Remote hosts; SSO only Enterprise; no web app | 2 | Inspiration | Product ideas (BYO cloud, SDK, Slack bot); desktop-first |
| 10 | Emdash | Apache-2.0 | Desktop (Electron) | PTY/CLI, 30+ providers; SSH remote | UI must be local; single-user | 2 | Inspiration | Widest provider list; no web UI |
| 11 | pi-web-ui and community pi web UIs / omp | Not read (pi-mono), various | Web components; Bun | Pi RPC mode / in-process; omp ACP | Localhost, no or token auth | 2 | Inspiration / adapter reference | Useful to learn pi RPC and omp ACP; pi-only |
| 12 | Nimbalyst (ex-Crystal) | Open source (license not named) | Desktop + iOS | Claude Code, Codex | Local | 2 | Inspiration | Session kanban + task board idea for "projects" |
| 13 | Sculptor | MIT | Desktop (Mac, Linux) | Claude Code, Pi, others | Local; research preview | 2 | Inspiration | Parallel-agent UX; experimental |
| 14 | herdr ("Herder") | Apache-2.0 (older copies AGPL) | Rust TUI | PTY + hooks + screen heuristics | SSH server mode; single-user | 1.5 | Inspiration | Status model and agent socket API; no web UI, no structured transcript |
| 15 | Conductor | Closed | macOS desktop | Claude Code, Codex, Cursor | Local (+ Conductor Cloud) | 1.5 | Inspiration | Benchmark for diff/PR UX only |
| 16 | Vibe Kanban | Apache-2.0 | Rust + React, local | Several CLIs | Remote/org features removed April 2026 | 1 | Skip (read code for kanban ideas) | Company closed; project features retired |
| 17 | Omnara | Apache-2.0 (apps) | Web, mobile, CLI | Claude Agent SDK | Pivoted to hosted | 1 | Skip | Lesson only: do not wrap CLIs |
| 18 | Claude Squad | AGPL-3.0 | Go TUI + tmux | PTY | Local | 1 | Skip | TUI only, no API |
| 19 | CodexMonitor, opcode/Claudia, Kanna | — | Desktop / small web | Single harness | Local | 1 | Skip | Resting or no longer developed (Kanna unverified) |

Protocol ranking for sand: 1. ACP (harness side, covers all four harnesses); 2. native SDK/app-server streams as optional upgrades; 3. AG-UI only as browser wire format if a library wants it; 4. A2A not relevant to UI.

### Gaps
- Scores are desk-research judgments; no candidate was run. Rows 2, 5, 8, 11 and 12 include license fields not read from the primary LICENSE file. Zed's agent panel, Kilo Code agent manager and Cline Kanban are not ranked because their architecture was not verified in this run (Zed and VS Code extensions are native editor UIs, so they are inspiration at most).
- Entra ID support was not found documented for any open candidate; "none have it" is absence of evidence from the pages read, not a confirmed negative for every project.

## 9. Thesis test (added on coordinator request): does any UI list agent sessions across many backends, with a "move" between local and cloud?

User thesis: every UI manages agents on the user's machine or a machine in the user's network (local, Tailscale, SSH); none shows sessions spread over many backends (local Docker, Azure Container Apps Sandboxes, AKS, AWS Nitro Sandboxes, others) in one list with a "move" button. First product goal: a simple chat UI with a session list across backends.

### Takeaway
The thesis holds in its strong form and fails in its weak form. Weak form (false): several products do show local and cloud sessions together and can move a session, but always between "my machine" and **the vendor's own single cloud** (Claude Code, Cursor, Codex, Warp Oz, Conductor Cloud, Paradev). Strong form (holds on the evidence found): no product found lists sessions across **several independent sandbox backends chosen by the customer** (local Docker + cloud provider A + provider B) with a provider-neutral move, and no open-source UI does so with more than one harness. The nearest are Warp Oz (multi-harness, self-hostable cloud, local-to-cloud handoff), Coder (any-infrastructure workspaces by template, but no local side), Open-Inspect (pluggable sandbox provider, cloud only), and Jean/T3 Code/herdr (one list over many machines the user owns, no cloud provisioning, no move).

### Cited Findings
**Products that come near (closed unless noted)**
- Claude Code (CLI, desktop, web): cloud sessions run on Anthropic infrastructure; `claude --cloud "..."` starts one; `claude --teleport [id]` or `/teleport` pulls a cloud session into the local terminal (prompts to stash uncommitted changes). Official docs: handoff is one-way for the terminal ("you can't push an existing terminal session to the cloud"); the Desktop app is the exception, its "Open in" menu can send a local session to the cloud. Remote Control is a different thing: the session stays on your machine and is only viewed from the web — [Claude Code on the web docs](https://code.claude.com/docs/en/claude-code-on-the-web.md), [Remote Control docs](https://code.claude.com/docs/en/remote-control.md). What happens to the cloud session after teleport is described differently by third-party guides (unverified).
- Cursor (Agents Window, 3.x): "Move to Cloud" and "Move to Local" on an agent; 3.7 changelog says handoff between local and cloud became more reliable and a cloud agent can be pulled down to local — [Cursor changelog 3.7](https://cursor.com/changelog/cloud-in-agents-window). User-reported limits: "Move to Local" appears only when a local agent/worktree for the same repo already exists on that machine; cloud-origin agents (for example from Linear) had no move option; early "Move to Cloud" did nothing — [Cursor forum 1](https://forum.cursor.com/t/cloud-origin-agents-have-no-move-to-machine-option-in-agents-window-glass-cant-hand-off-to-local/162470), [Cursor forum 2](https://forum.cursor.com/t/move-to-cloud-button-and-cloud-command-do-nothing-in-cursor-3-feature-does-not-work/156771). Cloud is Cursor's own; harness is Cursor only.
- OpenAI Codex app: three modes for a thread: Local, Worktree, Cloud (remote task in a configured environment). "Handoff" moves a thread between Local and Worktree using Git (ignored files move only via `.worktreeinclude`); it does not cover Cloud — [Codex app features](https://developers.openai.com/codex/app/features.md), [Codex worktrees](https://developers.openai.com/codex/app/worktrees). From the IDE, starting a cloud task from a local conversation carries the conversation context — [Codex IDE cloud tasks](https://developers.openai.com/codex/ide/cloud-tasks). Community posts say cloud and local tasks stay separate — [OpenAI community](https://community.openai.com/t/codex-desktop-should-clearly-distinguish-local-only-tasks-from-cross-device-sync/1393084).
- Warp Oz (launched 10 Feb 2026): interactive agents locally in Warp, autonomous agents in the cloud, started from CLI, web app, schedules or integrations; multi-harness (Claude Code, Codex, Warp's agent); Warp's cloud or self-hosted on your infrastructure — [Warp newsroom](https://www.warp.dev/newsroom/2026/2/10/warp-launches-oz-the-orchestration-platform-for-cloud-coding-agents), [multi-harness blog](https://warp.dev/blog/multi-harness-cloud-agent-orchestration), [Oz self-hosting](https://www.warp.dev/oz/self-hosting). Local-to-cloud handoff: Warp **forks** the local conversation (source untouched), captures uncommitted changes (tracked and untracked files) and applies them in a cloud run whose environment repos must be on a compatible branch/commit; BYOK keys are not copied; the page documents local-to-cloud and cloud-to-cloud, not cloud-to-local — [Warp handoff docs](https://docs.warp.dev/platform/handoff/local-to-cloud.md).
- Conductor: local workspaces on the Mac, cloud workspaces in an isolated Linux sandbox (built on Vercel Sandbox) shared with the organization (multiplayer); "sync to local directory" is one-way cloud to Mac; "Transfer to local" moves a cloud workspace and its chats to the Mac — [Conductor cloud docs](https://www.conductor.build/docs/cloud/working-with-cloud-workspaces), [Vercel customer story](https://vercel.com/customers/how-conductor-moved-parallel-coding-agents-from-the-laptop-to-the-cloud-with-vercel-sandbox). Secondary sources say Conductor was acquired by Meta and Conductor Cloud went read-only 13 Nov 2026 and shut down 20 Nov 2026 — [flaviocopes](https://flaviocopes.com/conductor-alternatives.md), [rohitai](https://rohitai.com/blog/conductor-cloud-shutdown-migration) (UNVERIFIED against Conductor's own announcement).
- Paradev (ex-Superset): one desktop app with local worktree workspaces, remote hosts, "Bring Your Own Cloud" Linux server, and managed cloud workspaces — [PARADEV]. A move between them is not described on the page read.
- Coder Tasks / Coder Agents: UI for running agents (Claude Code, Aider, any terminal agent with MCP) inside Coder workspaces; control plane and workspaces run in any cloud, on-premises or air-gapped (templates decide the infrastructure); Coder now recommends "Coder Agents" as the long-term replacement for Tasks — [Coder Tasks docs](https://coder.com/docs/@main/ai-coder/tasks). No local-laptop sessions and no move.
- Ona (ex-Gitpod): agents in remote environments; Coder's pages claim Ona is now part of OpenAI and Ona Cloud shut down in October 2026 — [Coder migrate-from-Ona](https://coder.com/docs/@main/install/plan/migrate-from-ona/) (competitor source, UNVERIFIED).
- Open-Inspect (ColeMurray/background-agents, open source, after Ramp's Inspect): Cloudflare Workers + Durable Objects control plane, Next.js web client, in-sandbox runtime, and sandbox provider packages for Modal and Daytona selected by configuration; designed for internal use where all employees are trusted — [background-agents getting started](https://raw.githubusercontent.com/ColeMurray/background-agents/main/docs/GETTING_STARTED.md), [ecosyste.ms entry](https://awesome.ecosyste.ms/projects/github.com%2FColeMurray%2Fbackground-agents). Cloud only; one provider per deployment as far as the sources show.
- OpenHands: agents run "locally, in Docker, on VMs, or anywhere you can run an agent server backend" — [OpenHands/OpenHands](https://github.com/OpenHands/openhands). Pluggable runtime, but no evidence of a mixed list or a move.

**The section 2 candidates against the test (where agents run / mixed list?)**
- T3 Code: on the user's machine or a remote machine running `t3 up`; clients show the same threads; no managed cloud — [PARADEV]. Mixed local+cloud list: no (machines only).
- Jean: local desktop plus many remote `jean-server` instances in one sidebar grouped by server — [coollabsio/jean](https://github.com/coollabsio/jean). One list across machines: yes; cloud sandboxes or move: no.
- herdr: local plus saved SSH machines combined into one agent list — [herdrdev/herdr](https://github.com/herdrdev/herdr). Move: no.
- OpenCode: one server per machine, tunnel pairing — [OpenCode web docs](https://opencode.ai/docs/cli/web). No.
- Emdash: local or SSH host from the desktop — [Emdash remote docs](https://emdash.sh/docs/remote-development). No.
- Happy/Happier, Paseo: relay or daemon on machines the user owns — [ACP-CLIENTS], [DEV9]. No.
- Vibe Kanban: fully local since April 2026 — [vibekanban.com/blog/shutdown](https://vibekanban.com/blog/shutdown). No.
- Sculptor, Nimbalyst, Claude Squad, CodexMonitor, opcode, pi web UIs: local only per the sources in section 2. No.

**AWS "Nitro Sandboxes" verification**
- Real, but the date is 9 November 2026, not about 23 November: AWS introduced Nitro Sandboxes for Amazon EKS, ECS and EC2 as an EC2 building block that gives each pod, task or container workload a hardware-isolated VM boundary using the Nitro isolation technology of Nitro Enclaves, on most Nitro instance types at no additional charge; it was featured in the AWS Weekly Roundup of 16 Nov 2026. AWS names AI agents running generated code as a use case. It is an isolation primitive under EKS/ECS/EC2, not a managed "agent sandbox" service with its own session API — [AWS Compute Blog](https://aws.amazon.com/blogs/compute/nitro-sandboxes-hardware-isolation-for-every-eks-pod-ecs-task-and-ec2-workload/), [AWS Weekly Roundup 16 Nov 2026](https://aws.amazon.com/blogs/aws/aws-weekly-roundup-aws-nitro-sandboxes-aws-emulator-and-more-november-16-2026/), [Cloud Native Now](https://cloudnativenow.com/features/aws-rolls-out-nitro-sandboxes-to-give-containers-their-own-vm-security-boundary/)

### Inferences
- How the "move" is done in practice, three patterns: (1) **Git + transcript replay** (Claude teleport: fetch the branch, load the session history locally); (2) **fork conversation + ship a patch of uncommitted changes** onto a matching commit in the target environment (Warp; Codex Handoff does the same between local and worktree with Git); (3) **transfer workspace files and chats** (Conductor "Transfer to local"). None migrates a running process; all are "pause, copy state, resume", which matches sand's agreed direction (move = pause and resume, session apart from sandbox).
- Every vendor move has asymmetries and preconditions (same repo already checked out, compatible commit, one direction only, secrets not copied). A provider-neutral move needs three things sand already plans: session state stored outside the sandbox, workspace state as Git branch + patch (or snapshot), and a harness that can resume from a transcript.
- The gap the user describes is real for the first product goal: "simple chat UI + one session list across backends (Docker, ACA Sandboxes, later AKS/AWS)" has no open-source equivalent found. Closest design references: Jean's "grouped by server" sidebar (replace server with backend), Warp's fork-and-patch handoff, Open-Inspect's control plane + provider package layout, Coder's templates for infrastructure neutrality.
- Vendor clouds are unstable ground: Conductor Cloud, Ona Cloud and Vibe Kanban's cloud all closed in 2026 (two of the three via secondary sources), which supports owning the control plane.

### Gaps
- Terragon: no source found in this run (status unknown). Sculptor container/remote modes: not found. Coder Agents (successor of Tasks), Ona current state, and the Meta/Conductor and OpenAI/Ona acquisitions were not confirmed from primary announcements. Whether Warp Oz shows local and cloud conversations in one list, supports cloud-to-local, and which backends self-hosted Oz accepts was not on the pages read. Whether Open-Inspect can run two sandbox providers at once or local Docker was not confirmed. "No product does X" is a negative from about 40 searches and page reads, not an exhaustive market survey; GitHub Copilot's agent sessions view (VS Code "remote agent sessions" docs appeared in results) and Google Antigravity/Jules were not examined.
