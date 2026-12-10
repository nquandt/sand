# Project / workspace object models in agentic development products, and the user-UI vs admin-plane split

Research date: 2026-11-24. All "Cited Findings" come from pages read or search summaries returned in this session; where I only saw a search summary (not the full page) I say "(search summary)". "Inferences" hold my reasoning and all recommendations. Product facts in this area change monthly; dates are given where the source gave one.

Scope note on budget: about 30 tool calls were used. Products with no verified finding are listed in Gaps, not silently filled from memory.

---

## A1. How products define and name the grouping object, and what it owns

### Takeaway
By late 2026 the market has converged on a three-layer shape: (1) an org/workspace container for members, billing and policy; (2) a "project" that owns repos + instructions + memory + environment config + the list of sessions/threads; (3) per-task sessions/threads, each on its own branch/PR in its own sandbox. "Space" (GitHub) is a context bundle, not an execution container. The strongest "project as goal with many repos" examples are Claude Code Projects, Amp Projects, Cursor multi-repo environments, and Vibe Kanban.

### Cited Findings

**Comparison table (facts from the sources cited below the table)**

| Product | Grouping object | Owns | Repos per group | Unit of work |
|---|---|---|---|---|
| GitHub Copilot Spaces | Space | files, folders, whole repos, free-text notes, custom instructions; shareable | many (as context sources) | chat / agent grounded in the space |
| GitHub Agent HQ | Mission control (view, not a container) + enterprise "AI Controls" | sessions list across agents; admin policies separately | n/a | agent session |
| Claude Code on the web | Environment (config) + session | environment: network access, variables, setup script | several repos can be added to one session | cloud session |
| Claude Code Projects (beta) | Project | repos, uploaded files/Drive folders, instructions, memory, environment, scheduled tasks, threads, coordinator conversation | many | thread (= session; own branch + PR) |
| OpenAI Codex | Cloud environment; "project" in desktop app | environment: repositories, dependencies, tools, access settings | many per environment | cloud task |
| Cursor | Cloud environment (multi-repo); local multi-root workspace | repos cloned on the agent machine, reusable setup | many (cloud) | cloud agent run |
| Devin | Enterprise > Organization; repos installed per org; Knowledge; Playbooks; blueprints | knowledge (enterprise/org scope, pinned to none/one/all repos), blueprints at enterprise/org/repo tier | many per org; session sees knowledge for its repo | session |
| Amp | Workspace (members, billing, policy) > Project > Thread | project: one primary repo + up to ~20 additional repos, threads, base branch, commit author, setup scripts, secrets/env vars, default orb size | 1 primary + additional | thread, runs in an "orb" |
| Ona (Gitpod) | Organization > Project > Environment | project = blueprint linking one repo to runners with predefined config; shared with users/groups | 1 (multi-repo is a workaround) | environment (+ agent) |
| Coder | Organization > Template > Workspace; Tasks / Agents "chat" | template defines workspace; chat state stored in Coder DB independent of workspace | template-defined | task / chat |
| Daytona | Organization | sandboxes, API keys, resource quotas | n/a (sandbox API) | sandbox |
| Conductor | Project (= 1 repo) > Workspace (= 1 branch + worktree) | repository settings, scripts, instructions, workspace list | 1 (others via /add-dir) | workspace + chat |
| Vibe Kanban | Project > Workspace > Session | workspace: 1..n repos each with own branch/target branch/PR; several sessions | many | session |
| Zed | Project (thread grouping) > Thread | threads grouped by project in a sidebar; per-thread agent choice and optional worktree | a thread can read/write across repos | thread |
| Antigravity | Agent Manager > Workspace; "Projects" group conversations across workspaces (2.0) | not documented in detail | several workspaces | conversation / agent |
| Jules | (none) repo + branch selected per task | — | 1 per task (implied) | task in fresh VM |
| Gas Town | Town > Rig (= one repo) | rig: its own Polecats, Refinery, Witness, Crew; town: Mayor, Deacon; convoy = batch of work across rigs | 1 per rig; many rigs per town | convoy / bead (issue) |

- Copilot Spaces: you can add files, folders, entire repositories, free-text notes; GitHub-based sources update automatically; custom instructions sit beside the attachments; announced 2025-05-29; a doc version still marks it public preview (search summary). — [GitHub Docs: create Copilot Spaces](https://docs.github.com/en/copilot/how-tos/provide-context/use-copilot-spaces/create-copilot-spaces); [GitHub changelog 2025-05-29](https://github.blog/changelog/2025-05-29-introducing-copilot-spaces-a-new-way-to-work-with-code-and-context/); [GitHub blog](https://github.blog/ai-and-ml/github-copilot/github-copilot-spaces-bring-the-right-context-to-every-suggestion/)
- Agent HQ "mission control" is a dashboard to orchestrate active agents, view completed sessions and start new ones, on GitHub.com, VS Code, mobile and Copilot CLI; third-party agents (OpenAI, Anthropic, Google, xAI) run under it (search summary). — [GitHub blog: Introducing Agent HQ](https://github.blog/news-insights/company-news/welcome-home-agents/)
- Claude Code on the web: each session runs in a cloud environment that controls network access, variables and setup scripts; several repositories can be added to one session; a session can reach any repository the connected GitHub account can see (search summary). — [Claude Code on the web docs](https://code.claude.com/docs/en/claude-code-on-the-web); [web quickstart](https://code.claude.com/docs/en/web-quickstart)
- Claude Code Projects (public beta; Pro/Max/Ultra; "Projects aren't offered on Team or Enterprise plans yet"): "A project is one coordinating conversation with Claude plus the threads it starts to do the work." Each thread is a separate session with its own context window; a cloud thread "works on its own branch and opens a pull request". Every cloud thread starts with the project's repositories and files, its instructions and memory, each repo's CLAUDE.md (but not the repos' `.mcp.json` servers or `.claude/settings.json` hooks/permissions/env), account connectors, and a cloud environment (network access, env vars, network secrets, installed tools). — [Claude Code docs: Projects](https://code.claude.com/docs/en/claude-projects.md)
- Claude Code Projects: listed use case "One goal across many repositories ... Claude can run a thread per repository, each with its own pull request"; an Overview pane groups threads as Ready for review / Waiting on you / Working / Landing / Idle / Resolved; tabs for Context (files) and Scheduled tasks; New-project dialog takes a name, optional goal, and optional context (repos, files, Drive folders); guidance is to "add the repositories most tasks need rather than every one the work might touch". — [Claude Code docs: Projects](https://code.claude.com/docs/en/claude-projects.md)
- Codex: a cloud environment is the reusable setup for tasks — repositories, dependencies, tools, access settings; from a project in the desktop app the default environment can automatically use the repositories associated with that project (GitHub.com only); "Codex Cloud (Legacy)" is planned for deprecation (search summary). — [Codex cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environments)
- Cursor: multi-repo cloud environments announced in the 2026-05-13 changelog; you select several repos when creating the environment, Cursor clones each onto the agent machine, and later runs with the same repo group reuse the environment (search summary). — [Cursor changelog 2026-05-13](https://cursor.com/changelog/05-13-26); [Cursor cloud environment setup](https://cursor.com/docs/cloud-agent/setup); [Cursor blog](https://cursor.com/blog/cloud-agent-development-environments)
- Devin: knowledge lives at organization or enterprise scope; each item is pinned to no repo, one repo, or all repos; repositories must be installed separately for each organization; blueprints have enterprise / org / repo tiers, with repo-specific setup in the repo blueprint (search summary). — [Devin docs: Knowledge](https://docs.devin.ai/product-guides/knowledge); [Devin enterprise environment best practices](https://docs.devin.ai/enterprise/environment-management/best-practices)
- Amp: a workspace holds members, their threads, their projects and one bill; admins manage members, billing, settings, policies and can see members' private threads (search summary). — [Amp docs: workspaces](https://ampcode.com/docs/collaborate/workspaces)
- Amp: a project has exactly one primary Git repository cloned into every orb, plus additional repositories cloned next to it under `../repos/` (CLI accepts up to 20 per update); a thread belongs to at most one project; project settings include base branch, commit author, Ship behaviour, default orb size, setup scripts, secrets and environment variables. — [Amp docs: projects](https://ampcode.com/docs/projects)
- Ona: "Projects are blueprints for development environments. They connect a repository to runners with predefined configurations"; the creator is project admin and shares with users and groups; "Multi-repo configurations aren't built-in" (search summary). — [Ona docs: projects overview](https://ona.com/docs/ona/projects/overview)
- Coder: Tasks is "an interface for running & managing coding agents ... powered by Coder workspaces"; each task runs in its own workspace; a template is task-capable when it defines `coder_ai_task`; one doc version says Tasks is removed from new releases starting v2.37 (2026-09-01) in favour of Coder Agents (search summary). — [Coder docs: Tasks](https://coder.com/docs/ai-coder/tasks)
- Coder Agents (docs for v2.39): the persistent unit is the chat, stored in the Coder database, so history survives a workspace being stopped, deleted or rebuilt; the agent provisions a workspace from a template only when needed; sub-agents cannot create workspaces or spawn further sub-agents; "Projects" is labelled Early Access. — [Coder docs: understanding Coder Tasks / Agents](https://coder.com/docs/ai-coder/tasks-core-principles)
- Conductor: "1 project contains 1 repository"; a project holds repository settings, scripts, instructions and its workspaces; a workspace maps to one branch and one git worktree; a branch can be checked out in only one workspace. — [Conductor docs: workspaces and branches](https://conductor.build/docs/concepts/workspaces-and-branches)
- Vibe Kanban: a workspace holds one or more repos and one or more sessions; each repo has its own working branch, target branch, commit history and PR. — [Vibe Kanban docs: multi-repo sessions](https://www.vibekanban.com/docs/workspaces/multi-repo-sessions.md); [Vibe Kanban docs: workspaces](https://www.vibekanban.com/docs/workspaces)
- Zed (2026-04-22): Threads Sidebar groups threads by project; a single thread can work across projects, "reading and writing across repos"; worktree isolation is optional per thread. — [Zed blog: Parallel Agents](https://zed.dev/blog/parallel-agents)
- Antigravity: the Manager surface starts and observes several agents running asynchronously across different workspaces; the 2.0 product page mentions grouping conversations into Projects across workspaces (search summary; marketing copy). — [Google Developers Blog](https://developers.googleblog.com/en/build-with-google-antigravity-our-new-agentic-development-platform/); [antigravity.google](https://antigravity.google/product)
- Jules: you select a repo and branch per task; each task runs in a fresh VM that clones the repo (search summary). — [Jules docs: running tasks](https://jules.google/docs/running-tasks/)
- Gas Town: a rig is "a project-specific Git repository under Gas Town management"; each rig has its own Polecats, Refinery, Witness and Crew; the Town coordinates workers across rigs and houses the Mayor and Deacon; convoys batch work across rigs (search summary). — [Gas Town glossary](https://raw.githubusercontent.com/gastownhall/gastown/main/docs/glossary.md); [Gas Town README](https://raw.githubusercontent.com/gastownhall/gastown/main/README.md)
- Factory: Missions splits large projects into subtasks run by parallel Droids and lists multi-repo migrations as a use (search summary; marketing page). — [Factory: Missions](https://factory.ai/product/missions)

### Inferences
- Two different things are both called "project": (a) a **config blueprint for one repo** (Ona, Conductor, Amp's primary-repo project) and (b) a **goal container that coordinates many sessions across repos** (Claude Code Projects, Gas Town convoy/town, Factory Missions). The owner's vision is (b); most shipped enterprise products are still (a) with multi-repo bolted on.
- The durable object is moving away from the compute. Coder Agents (chat outlives workspace) and Claude Projects (coordinator conversation + threads) both keep state outside the sandbox. This matches sand's existing "session apart from sandbox" direction.
- GitHub "Space" = context only. Since sand is GitHub-first, a sand project could reference a Copilot Space as a context source rather than compete with it.

### Gaps
- Paseo: no source found in this session; not verified.
- Linear / Jira "issue or project as the agent's project" patterns: not researched in this session (budget). Not verified.
- Warp: only saw that a "multi-repository factory" guide exists at [docs.warp.dev](https://docs.warp.dev/factories/guides/multi-repository-factory/); did not read it.
- Claude chat Projects and Cowork object model: only confirmed indirectly (the Claude Code Projects rollout excludes accounts with "existing projects in claude.ai chat or Cowork", which implies these are separate project types). Details not verified.
- Devin Playbooks ownership, Cursor team settings, Factory workspace model, Antigravity project model: not verified beyond the summaries above.
- Coder Tasks deprecation date (v2.37, 2026-09-01) seen in one doc version only; current release notes not checked.
- A fork README claims Vibe Kanban is sunsetting; not verified against the official repo.

---

## A2. Which products support more than one repository, how, and what breaks

### Takeaway
Four mechanisms exist: sibling checkouts under one directory in one sandbox (Amp, Cursor cloud, Ona workaround, Vibe Kanban), "added directories" on a single-repo workspace (Conductor), a repo list on a project with one thread per repo (Claude Projects), and one-repo-per-container with a coordinator above (Gas Town rigs). Git state always stays per repo: one branch and one PR per repo; nobody offers atomic cross-repo commits. UI for per-repo diffs and local worktree parallelism are the common breakages.

### Cited Findings
- Amp: additional repositories are cloned next to the primary under `../repos/` in every orb of the project. — [Amp docs: projects](https://ampcode.com/docs/projects)
- Cursor: a forum bug report dated 2026-09-02 says the Agents Window treats a multi-repo cloud environment as one repo at `/workspace`, giving empty Files/Changes and no per-repo diffs; docs say long-running agents are not yet available for multi-repo environments; a staff reply says local Agents Window with parallel agents and worktrees is limited to a single Git repo (search summary). — [Cursor forum bug report](https://forum.cursor.com/t/agents-window-treats-a-multi-repo-cloud-environment-as-one-repo-at-workspace-glass-created-agents-get-empty-files-changes-no-per-repo-diffs/170336); [Cursor forum: multi-root support in Agents Window](https://forum.cursor.com/t/multi-root-support-in-agents-window/158957/); [Cursor cloud environment setup](https://cursor.com/docs/cloud-agent/setup)
- Ona: no dedicated feature; you add `git clone` commands in devcontainer `onCreateCommand` or an Ona task; each repo lands in `/workspaces/<repo-name>`; private repos need SSH keys or personal access tokens; commits and pushes are per repository. — [Ona docs: multi-repository](https://ona.com/docs/ona/configuration/multi-repository)
- Vibe Kanban: per-repo target branch chosen at workspace creation; unified diff view across repos; one PR per repo created by picking the repo; recommends cross-referencing PRs and merging in dependency order; warns that several sessions writing the same files means last write wins. — [Vibe Kanban docs: multi-repo sessions](https://www.vibekanban.com/docs/workspaces/multi-repo-sessions.md)
- Conductor: model is one repo per project; multi-repo tip is to use `/add-dir` to link directories (search summary). — [Conductor docs: using multiple repos](https://docs.conductor.build/tips/using-multiple-repos); [Conductor concepts](https://conductor.build/docs/concepts/workspaces-and-branches)
- Claude Code Projects: repos are attached to the project; a common pattern is one thread per repository, each with its own PR; the Claude GitHub App must be installed per repository (or per GitHub org), and orgs enforcing SAML SSO need re-authorization before their private repos appear. — [Claude Code docs: Projects](https://code.claude.com/docs/en/claude-projects.md)
- Claude Code on the web: several repositories can be added to one session (search summary). — [web quickstart](https://code.claude.com/docs/en/web-quickstart)
- Codex: an environment lists several repositories (search summary); a March 2026 community thread found no API/IaC way to define environments across repos (user report). — [Codex cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environments); [OpenAI community thread](https://community.openai.com/t/terraform-codex-cloud-environments/1375419)
- Zed: one thread can read and write across repos; worktree isolation is per thread and optional. — [Zed blog: Parallel Agents](https://zed.dev/blog/parallel-agents)
- Devin: in a five-repo example, a session in one repo sees that repo's pinned knowledge plus org and enterprise knowledge, not another repo's entries (search summary). — [Devin docs: Knowledge](https://docs.devin.ai/product-guides/knowledge)
- Gas Town: one rig per repo; cross-repo coordination via convoys at town level (search summary). — [Gas Town glossary](https://raw.githubusercontent.com/gastownhall/gastown/main/docs/glossary.md)

### Inferences
- What breaks, consolidated: (1) diff/changes UI built for one repo root (Cursor bug); (2) git worktrees are per repo, so "one worktree per workspace" does not extend to N repos — you need N worktrees or N clones per sandbox; (3) PRs are per repo, so a "change set" object linking sibling PRs is needed (Vibe Kanban only recommends manual cross-references); (4) credentials: a multi-repo sandbox needs a token scoped to exactly the repo list — Ona's fallback to PATs/SSH keys is precisely what sand's "no manual PATs / no tokens in sandbox" constraints forbid; (5) per-repo instructions and hooks: Claude loads each repo's CLAUDE.md but deliberately not repo-level MCP/hook/permission settings.
- Recommendation: for sand, make the repo list a property of the sandbox request, resolved from the project (`project.repos` minus/plus overrides), checked out as siblings under one root (e.g. `/workspace/<repo>`), with the Git policy object evaluated per repo. This is the Amp/Cursor/Vibe Kanban layout and the one agents handle best. Mint Git credentials (GitHub App installation token restricted to `repositories: [...]`) for exactly that list through the control plane's existing brokered path.
- Recommendation: support both "one sandbox, N repos" (cross-cutting change) and "N sandboxes, one repo each, one project" (fan-out migration); Claude Projects shows the second is the common case for goals across many repos.
- Recommendation: add a lightweight "change set" record on the session (list of repo/branch/PR URLs) from day one; every product ends up needing it.

### Gaps
- VS Code multi-root workspaces (`.code-workspace`): not fetched in this session; not verified here. From general knowledge only — treat as unverified.
- Whether any product creates worktrees across several repos automatically for local parallel agents: no source found; Cursor staff reply says not locally.
- No credible 2026 third-party analysis post on "multi-repo agents" was read; findings come from vendor docs and forums.

---

## A3. A hierarchy that covers both cases, and where personal single-repo sessions sit

### Takeaway
The pattern that works is: org (tenant) > project (optional for the user, never optional in the data model) > session, with sandbox as an attachable runtime and repos as a list on the project/session. Personal quick work is handled with either a "No project"/personal scope (Amp, Daytona) or direct repo-to-session start (Claude Code on the web, Jules); admins can later force project-only (Ona).

### Cited Findings
- Amp: a thread with "No Project" gets a clean orb and no repository; private projects are visible only to the owner; a private project can be moved to a workspace with Change Owner but not back; when a workspace exists, new projects default to it. — [Amp docs: projects](https://ampcode.com/docs/projects)
- Amp: threads in workspace-owned projects are shared with the workspace by default; threads in personal projects or without a project stay private; visibility levels Private / Workspace / Unlisted (+ Group on Enterprise) (search summary). — [Amp docs: thread sharing](https://ampcode.com/docs/collaborate/thread-sharing)
- Ona: an org policy can restrict project creation to admins and require members to create environments from existing projects only (no raw repo URLs) (search summary). — [Ona docs: project creation policy](https://ona.com/docs/ona/organizations/policies/project-creation.md)
- Claude Code: plain cloud sessions (repo + environment) exist beside Projects; the docs say a single task or a lone scheduled job fits better outside a project; an existing session can be brought in by adding its repo to the project and naming the branch. — [Claude Code docs: Projects](https://code.claude.com/docs/en/claude-projects.md)
- Daytona: users switch between a personal organization and collaborative organizations in the dashboard sidebar; each org has its own sandboxes, API keys and quotas (search summary). — [Daytona docs: organizations](https://www.daytona.io/docs/en/organizations)
- Modal: workspace roles plus per-environment roles (contributor / viewer / no-access), with restricted environments where members must be assigned explicitly (search summary). — [Modal docs: RBAC](https://modal.com/docs/guide/rbac)
- Coder Agents: chat is the durable unit; workspace is created on demand; sub-agents are children of a root chat. — [Coder docs](https://coder.com/docs/ai-coder/tasks-core-principles)
- Gas Town: town-level agents (Mayor, Deacon) versus per-rig agents (Polecats, Witness, Refinery, Crew) (search summary). — [Gas Town glossary](https://raw.githubusercontent.com/gastownhall/gastown/main/docs/glossary.md)

### Inferences (recommendations)
- Recommended object model for sand:
  - **Tenant/Organization** (the Entra tenant; single in practice): members, global policy, quotas, audit.
  - **Project**: name, goal, owner(s) and members (Entra users/groups), `repos[]`, instructions, memory/knowledge, environment profile (image, egress policy, variables, secret references), Git policy binding, default agent identity/persona, schedules. Visibility: private or shared.
  - **Session**: the durable unit of work (prompt, transcript, state, change set of branches/PRs). Belongs to exactly one project. Has `repos[]` (subset or override of project repos). Parent/child links for subagent sessions.
  - **Sandbox**: runtime attached to a session (ACA Sandbox or local Docker); replaceable; has the agent identity fixed for its life (consistent with sand's existing decision).
  - **Agent**: the harness + identity (Entra Agent ID) running in a sandbox; subagents are child sessions or in-sandbox children — record both, bill to the root session.
  - **Member**: Entra user with a role on the project (owner / contributor / viewer).
- Personal quick sessions: give every user an implicit **personal project** ("Personal" / "Scratch") created on first sign-in. `sand new --repo x` with no `--project` lands there. Data model stays uniform (session always has a project_id), UI shows them under "My sessions". Offer "Move to project" (Amp's one-way Change Owner is the precedent; one-way avoids un-sharing audit problems). Later, an org policy can require a real project (Ona precedent).
- Do not make "workspace" a stored object unless a concrete need appears. In the surveyed products "workspace" is either the tenant (Amp, Modal) or the checkout (Conductor, Vibe Kanban, Coder); sand already has sandbox for the second.
- The daily single-repo pattern is then just a project with one repo; Conductor/Amp show that "project = repo + settings" is a comfortable default, and auto-creating a project per repo on first use (named after the repo) is a reasonable alternative to one personal bucket. Choose one; the personal-project default is simpler for a first release, per-repo auto-projects scale better for shared instructions.
- Products that do the dual case well, by the evidence above: Amp (No-Project thread / private project / workspace project, with move), Claude Code (sessions beside projects), Vibe Kanban (workspace with 1..n repos, same UI).

### Gaps
- No source quantifies how often users stay in the default/personal scope versus named projects.
- How Claude chat Projects/Cowork handle the personal default: not verified.

---

## A4. "Project" vs "workspace" vs "environment" vs "space" in 2026 usage

### Takeaway
"Environment" is the most consistent term (runtime config: image, network, variables, setup script). "Project" is the dominant name for the grouping/goal object. "Workspace" is the most overloaded (tenant, checkout, compute instance, editor window). "Space" is used by GitHub for context bundles only.

### Cited Findings
- Environment = runtime configuration: Claude Code cloud environment controls network access, variables, setup scripts — [Claude Code on the web](https://code.claude.com/docs/en/claude-code-on-the-web); Codex environment = repositories, dependencies, tools, access settings — [Codex](https://learn.chatgpt.com/docs/environments/cloud-environments); Cursor environment = repos + setup, reusable — [Cursor](https://cursor.com/docs/cloud-agent/setup). Exception: Ona "environment" is the running dev environment instance — [Ona](https://ona.com/docs/ona/projects/overview); Modal "environment" is a deployment namespace with roles — [Modal](https://modal.com/docs/guide/rbac).
- Project = grouping: Claude Code (coordinator + threads) — [docs](https://code.claude.com/docs/en/claude-projects.md); Amp (repo + threads + settings) — [docs](https://ampcode.com/docs/projects); Conductor (one repo + workspaces) — [docs](https://conductor.build/docs/concepts/workspaces-and-branches); Ona (blueprint) — [docs](https://ona.com/docs/ona/projects/overview); Zed (thread grouping) — [blog](https://zed.dev/blog/parallel-agents).
- Workspace meanings: tenant with members and billing (Amp — [docs](https://ampcode.com/docs/collaborate/workspaces); Modal — [docs](https://modal.com/docs/guide/workspaces)); isolated checkout on one branch (Conductor — [docs](https://conductor.build/docs/concepts/workspaces-and-branches)); container of repos and sessions (Vibe Kanban — [docs](https://www.vibekanban.com/docs/workspaces)); provisioned compute from a template (Coder — [docs](https://coder.com/docs/ai-coder/tasks)); folder opened by an agent (Antigravity — [Google blog](https://developers.googleblog.com/en/build-with-google-antigravity-our-new-agentic-development-platform/)).
- Space = curated context with instructions (GitHub) — [GitHub Docs](https://docs.github.com/en/copilot/how-tos/provide-context/use-copilot-spaces/create-copilot-spaces).
- Unit-of-work names: session (Claude Code, Devin, GitHub mission control), thread (Amp, Zed, Claude Projects), task (Codex, Jules, Coder Tasks), chat (Coder Agents) — sources as above.

### Inferences (recommendations)
- Least-confusing vocabulary for sand: **project** (grouping/goal), **session** (unit of work; already a sand term), **sandbox** (runtime; already a sand term), **environment profile** or just "environment" (image + egress + variables template, if/when needed), **repo**. Avoid "workspace" and "space" as object names; avoid "task" unless a board is added (then task = a planned item that spawns a session).
- "Project" also matches the user's own fleet vocabulary and GitHub Projects/Linear, which helps and slightly collides — in the UI always qualify as "sand project" in docs.

### Gaps
- This is a synthesis of vendor terminology; I found no neutral survey measuring which naming users find least confusing.

---

## A5. What products put at project level (context, instructions, memory, goals, boards)

### Takeaway
Common project-level content: repo list, standing instructions, memory/knowledge, environment/setup script, secrets and variables, default model/effort and concurrency behaviour, schedules, and a status board of sessions by state. A dedicated kanban is rare; a "needs you" overview is common.

### Cited Findings
- Claude Code Projects: project instructions ("the brief every thread starts from, such as which branch to target, how a thread checks its work, and what needs your go-ahead"); project memory; optional goal at creation; Context tab holding uploaded files and files produced by threads; scheduled tasks; per-project model/effort for new threads (default Opus, medium effort); environment chosen for threads; setup recommendations drawn from recent sessions; threads auto-resolve after a week of inactivity. — [Claude Code docs: Projects](https://code.claude.com/docs/en/claude-projects.md)
- Amp project settings: base branch, commit author, Ship behaviour, default orb size, setup scripts, secrets and environment variables, webhooks. — [Amp docs: projects](https://ampcode.com/docs/projects)
- Conductor project: repository settings, scripts, instructions. — [Conductor docs](https://conductor.build/docs/concepts/workspaces-and-branches)
- Devin: knowledge with enterprise/org scope and repo pinning; blueprints (setup) at enterprise/org/repo tiers (search summary). — [Devin docs: Knowledge](https://docs.devin.ai/product-guides/knowledge); [Devin best practices](https://docs.devin.ai/enterprise/environment-management/best-practices)
- Copilot Spaces: instructions + curated sources, auto-refreshed (search summary); repo-level `.github/copilot-instructions.md` is separate. — [GitHub Docs](https://docs.github.com/en/copilot/how-tos/provide-context/use-copilot-spaces/create-copilot-spaces); [Customize Copilot overview](https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/customize-copilot-overview)
- Gas Town: work items ("beads"/issues) and convoys are first-class and stored in git-managed directories (search summary). — [Gas Town README](https://raw.githubusercontent.com/gastownhall/gastown/main/README.md)
- Vibe Kanban: project-level repo list from which workspaces select; kanban of issues is the product's premise (search summary). — [Vibe Kanban docs: projects and repositories](https://vibekanban.com/docs/settings/projects-repositories)

### Inferences (recommendations)
- Layering that recurs: org-level (policy, global knowledge) > project-level (instructions, memory, setup) > repo-level (AGENTS.md/CLAUDE.md in the repo) > session prompt. Sand should compose in that order and show the effective result in the UI.
- First release project fields: name, goal (free text), repos, instructions (markdown), environment profile, Git policy, members. Second: memory/knowledge, schedules, default persona/model. Do not build a task board first; build the "sessions by state" overview (Working / Waiting on you / Ready for review / Idle / Resolved) — it gives most of the value and maps directly to session + PR state. Link to GitHub Issues/Projects for planning instead of duplicating it.
- Security note from Claude's design: project-attached repos contribute instructions but not executable config (hooks, MCP servers, permissions). Sand should adopt the same rule: project and platform decide permissions and egress; repos cannot widen them.

### Gaps
- Where secrets live per project in Claude Projects beyond "network secrets" on the environment: not examined.
- Spec/goal formats (spec files, PRDs) at project level in Factory, Antigravity, Devin: not verified.

---

## B1. How sandbox/CDE platforms split the user dashboard from admin

### Takeaway
Every platform found uses one web app with role-gated admin areas (org/enterprise settings), not a separate admin app. Separation is logical (roles, scopes, a distinct "settings/admin" section, sometimes a separate enterprise level) rather than physical. A truly separate operator plane appears only at the infrastructure layer (self-hosted deployment config, runners, cloud consoles).

### Cited Findings
- Coder: deployment-wide roles and organization-scoped roles (Organization Admin, User Admin, Template Admin, Auditor, Workspace Access); custom organization roles since v2.16 on Premium; audit logs are Premium; quotas are applied through groups; admins can hide the Tasks tab deployment-wide with `CODER_HIDE_AI_TASKS` (search summaries). — [Coder docs: groups and roles](https://coder.com/docs/admin/users/groups-roles); [Coder docs: Tasks](https://coder.com/docs/ai-coder/tasks)
- Coder Agents: admins configure providers/models, per-org default models, template descriptions for routing, block agents on templates, approve MCP server configs; users start chats and pick from enabled models — same dashboard. — [Coder docs](https://coder.com/docs/ai-coder/tasks-core-principles)
- Ona: org policies (e.g., project-creation restriction), a Projects Admin role, and "Guardrails" covering identity, policy, enforcement and audit for environments and agents; network controls, OIDC identity, audit logs (search summaries). — [Ona docs: project creation policy](https://ona.com/docs/ona/organizations/policies/project-creation.md); [Ona docs: guardrails](https://ona.com/docs/ona/guardrails/overview); [Ona changelog](https://ona.com/changelog)
- Daytona: one dashboard; org switcher; audit logs visible to admins and to members granted the audit permission, with auto-refresh and an API; per-org quotas; Enterprise RBAC with Owner / User Admin / Member announced Sept 2024 (search summaries). — [Daytona docs: organizations](https://www.daytona.io/docs/en/organizations); [Daytona docs: audit logs](https://daytona.io/docs/en/audit-logs); [Daytona RBAC post](https://daytona.io/dotfiles/updates/daytona-enterprise-role-based-access-control-and-more)
- Modal: single dashboard with workspace selector; three workspace roles; Members cannot access billing or workspace settings; per-environment roles (search summary). — [Modal docs: workspaces](https://modal.com/docs/guide/workspaces); [Modal docs: RBAC](https://modal.com/docs/guide/rbac)
- E2B: usage and cost in a console usage tab; account-wide spend caps on a budget page; API rate limits per project (search summary). — [E2B docs: billing](https://e2b.dev/docs/billing)
- GitHub Codespaces: org settings control who owns and pays, which determines whose audit log gets events and whose policies apply; policies restrict machine types and maximum org-billed codespaces per user; enterprise owners can enforce policies across orgs (search summaries). — [Codespaces org management](https://docs.github.com/en/codespaces/managing-codespaces-for-your-organization); [ownership and billing](https://docs.github.com/en/codespaces/managing-codespaces-for-your-organization/choosing-who-owns-and-pays-for-codespaces-in-your-organization); [audit logs](https://docs.github.com/en/enterprise-cloud@latest/codespaces/managing-codespaces-for-your-organization/reviewing-your-organizations-audit-logs-for-github-codespaces); [enterprise policies](https://docs.github.com/en/enterprise-cloud@latest/admin/enforcing-policies/enforcing-policies-for-your-enterprise/enforcing-policies-for-github-codespaces-in-your-enterprise)
- GitHub Agent HQ: user surface (mission control) is distinct from the admin surface: enterprise "AI Controls" tab in enterprise settings is the home for AI policies — allowed agents/models, audit logging, custom agent governance; public preview 2025-10-28, GA 2026-02-27; MCP enterprise allow lists still preview (search summary). — [GitHub changelog 2026-02-27](https://github.blog/changelog/2026-02-27-enterprise-ai-controls-agent-control-plane-now-generally-available/); [GitHub changelog 2025-10-28](https://github.blog/changelog/2025-10-28-enterprise-ai-controls-the-agent-control-plane-are-in-public-preview/)
- Amp: admins manage members, billing, settings, policies in the same workspace UI and can see members' private threads; Enterprise entitlements are per-user quotas assignable by individual, workspace group, directory (IdP-synced) group, or default, in that precedence (search summary). — [Amp docs: workspaces](https://ampcode.com/docs/collaborate/workspaces); [Amp docs: workspace entitlements](https://ampcode.com/docs/enterprise/workspace-entitlements)
- Devin: enterprise admins manage enterprise knowledge; separate enterprise and organization API endpoints for knowledge and playbooks (search summary). — [Devin docs: Knowledge](https://docs.devin.ai/product-guides/knowledge)

### Inferences
- Reasons vendors keep one app: one auth/session, one design system, deep links from admin views (audit row, cost row) into the same session detail page users see, and admins are also users. Cost: admin features increase the attack surface of the user app and tempt authorization-by-hiding-UI.
- Reasons for a physically separate admin app: different audience and release cadence, break-glass access with stricter Conditional Access (compliant device, PIM-activated role), smaller blast radius if the user UI has an XSS, and ability to ship the user UI as a fork of an existing chat/session UI without carrying admin code. Cost: two front ends, duplicated list/detail views.
- GitHub is the closest precedent to the owner's "two UIs" belief: mission control (user) and AI Controls (enterprise admin) are different surfaces with different audiences, although on one site.
- Recommendation: **two surfaces, one control-plane API, enforcement only in the API.** Concretely: separate route trees (`/` user, `/admin` operator) that can be deployed as one SPA at first and split into two apps later; separate API route groups (`/api/v1/...` and `/api/admin/v1/...`) with distinct Entra app roles/scopes. This is especially sensible if the user UI is forked from an existing harness-agnostic chat UI (per sand's direction): keep the fork thin and put the admin plane in sand's own small app. Shared deep-linkable session/sandbox detail components avoid duplication.
- Project-level administration (members, repos, instructions) is not "admin plane"; it belongs in the user UI under project settings (Ona's project admin, Amp's creator-or-admin rule). The admin plane is platform-wide: all sandboxes, identities, policies, quotas, audit.

### Gaps
- DevPod, Okteto, Northflank: not researched in this session; not verified.
- Whether any vendor ships a physically separate admin application: none found, but I did not check Coder/Ona self-hosted operator tooling in depth.
- E2B team/role management UI: no source found.

---

## B2. Internal developer portals (Backstage, Port, Cortex) as the home for the UI

### Takeaway
Portals are catalogs and self-service front doors, not runtimes; they suit a "create sandbox / see my sandboxes" card or action that links out, not a live session-and-terminal UI. Sources read here are vendor comparisons, so evidence is thin.

### Cited Findings
- Backstage is a framework for building a portal that you host and maintain; Port is a managed product with low-code self-service actions; Backstage's Scaffolder is stronger for complex multi-step provisioning; portals read from existing infrastructure and do not run workloads themselves (search summary of vendor/third-party comparisons). — [Northflank: Backstage vs Port](https://northflank.com/blog/backstage-vs-port); [Harness: Backstage alternatives](https://www.harness.io/blog/backstage-alternatives-idp-options-for-engineering-leaders); [Port vs Backstage](https://www.port.io/lp/port-vs-backstage); [DX: Port vs Cortex vs Backstage](https://getdx.com/blog/port-vs-cortex-vs-backstage)

### Inferences (recommendations)
- Build sand's UI standalone. Reasons: streaming transcripts/terminals and approval cards do not fit portal plugin shells well; sand must also work where no portal exists; a Backstage frontend plugin ties you to its React/plugin system and release cadence.
- If the company has or adopts a portal, add a thin integration later: an entity card ("sand sessions for this repo/component", from the control-plane API) and a scaffolder/self-service action ("start sand session"), both deep-linking to the standalone UI. Projects map naturally to a portal "system"/"domain" entity; repos to "components".

### Gaps
- No primary Backstage/Port/Cortex documentation was read; no evidence found of a Coder, Ona or Daytona Backstage plugin in this session (not searched specifically). Treat this section as low confidence.

---

## B3. Entra-based internal tool: role and admin-plane patterns

### Takeaway
Microsoft's guidance is to define app roles on the application and assign Entra security groups to those roles; check the `roles` claim in the API. Avoid raw group claims as the authorization contract.

### Cited Findings
- App roles are an alternative to groups for authorization and avoid group overage; if the group limit is exceeded Entra omits group claims from the token; group IDs/names differ per tenant, roles do not need mapping (search summary). — [Microsoft Learn: configure group claims and app roles in tokens](https://learn.microsoft.com/en-us/security/zero-trust/develop/configure-tokens-group-claims-app-roles); [Microsoft Learn: add app roles](https://learn.microsoft.com/entra/identity-platform/howto-add-app-roles-in-apps)
- Assigning a group to an app role requires Entra ID P1 or P2 (search summary). — [Microsoft Learn: RBAC for application developers](https://learn.microsoft.com/en-us/entra/identity-platform/custom-rbac-for-developers)
- If a service principal is added to a group and the group is assigned an app role, Entra does not add the roles claim to tokens for that service principal; group-based role assignment is not evaluated for client-credential tokens (Microsoft doc note plus a Q&A thread; search summary). — [Microsoft Learn: configure group claims and app roles in tokens](https://learn.microsoft.com/en-us/security/zero-trust/develop/configure-tokens-group-claims-app-roles); [Microsoft Q&A](https://learn.microsoft.com/en-us/answers/questions/5924146/entra-id-web-api-authorization-model)
- A practitioner article (2026-08-10) recommends groups for administration and app roles as the application contract. — [OneUptime blog](https://oneuptime.com/blog/post/2026-08-10-entra-app-roles-vs-group-claims/view)

### Inferences (recommendations)
- Platform roles as Entra app roles on the control-plane API app registration, e.g. `Sand.User`, `Sand.Operator` (list/stop any sandbox, view usage), `Sand.Auditor` (read-only audit + sessions metadata), `Sand.PolicyAdmin` (Git/egress policy, identities), `Sand.Admin`. Assign Entra groups to roles. Mirrors Coder's Org Admin / User Admin / Template Admin / Auditor split.
- Agent identities and automation (service principals / Entra Agent IDs) must be assigned app roles **directly**, not via groups, because of the group-to-role gap for service principals cited above. This matters for sand's agent-identity work.
- Project-level roles (owner / contributor / viewer) are application data in the control plane, not Entra app roles — they are per-resource. Allow binding a project role to an Entra group object ID (resolved server-side via Graph, not via token group claims, to dodge overage).
- Admin plane hardening that Entra makes cheap: PIM-eligible assignment for `Sand.Admin`/`Sand.PolicyAdmin` groups, and a stricter Conditional Access policy on the admin app registration if the admin UI is a separate app registration — this is a concrete argument for a separate admin app/registration. (Standard Entra capabilities; not verified against a source in this session.)

### Gaps
- PIM for Groups and per-app Conditional Access specifics were not looked up in this session; licence level (P2 for PIM) should be confirmed.
- Interaction between GitHub EMU group/team sync and Entra groups for project membership: not researched.

---

## B4. Minimum admin plane for operators of an agent sandbox platform

### Takeaway
The first admin plane across the surveyed products reduces to: see everything running, stop it, know who/what did what, cap and attribute cost, and control what agents/identities/networks are allowed. Templates and fine-grained custom roles come later.

### Cited Findings
- GitHub agent control plane (GA 2026-02-27): set security policies, restrict allowed models and agents, enable audit logging, manage custom agents and who may create them (search summary). — [GitHub changelog](https://github.blog/changelog/2026-02-27-enterprise-ai-controls-agent-control-plane-now-generally-available/); [GitHub blog: Agent HQ](https://github.blog/news-insights/company-news/welcome-home-agents/)
- Codespaces first-order admin controls: who pays/owns, machine-type restriction, max codespaces per user, audit log of who did what when (search summary). — [Codespaces org management](https://docs.github.com/en/codespaces/managing-codespaces-for-your-organization); [max codespaces per user](https://docs.github.com/en/enterprise-cloud@latest/codespaces/managing-codespaces-for-your-organization/restricting-the-number-of-organization-billed-codespaces-a-user-can-create)
- Coder: audit logs as structured logs of user and admin operations; Auditor role; quotas via groups (search summary). — [Coder docs: groups and roles](https://coder.com/docs/admin/users/groups-roles)
- Daytona: per-org quotas; audit log page with auto-refresh plus API (search summary). — [Daytona docs: audit logs](https://daytona.io/docs/en/audit-logs)
- Ona Guardrails: identity, policy, enforcement and audit controls for environments and agents; network controls (search summary). — [Ona docs: guardrails](https://ona.com/docs/ona/guardrails/overview)
- Amp: per-user usage entitlements with IdP directory-group assignment; admins can view members' private threads (search summary). — [Amp docs: workspace entitlements](https://ampcode.com/docs/enterprise/workspace-entitlements); [Amp docs: workspaces](https://ampcode.com/docs/collaborate/workspaces)
- E2B: usage tab and account-wide budget cap (search summary). — [E2B docs: billing](https://e2b.dev/docs/billing)

### Inferences (recommendations) — minimum admin plane, in build order
1. **Fleet list**: all sandboxes and sessions across users/projects with owner, project, repos, agent identity, backend (ACA / local-registered), age, state, last activity. Filter by user/project.
2. **Kill / pause**: stop or delete any sandbox, revoke its credentials, bulk stop by user or project; reason is recorded.
3. **Audit log**: who (user or agent identity) did what, when, to which object — create/stop sandbox, token mint for which repos, policy change, admin view of a private session. Read-only `Auditor` role; export API.
4. **Usage and cost**: sandbox-hours and model spend per user and per project; simple caps (max concurrent sandboxes per user, idle timeout, max lifetime). Per-project roll-up is exactly why "every sandbox rolls up to a project" pays off.
5. **Identity and policy**: agent identities (Entra Agent ID) list and status; Git policy (allowed repos/orgs, branch/PR rules); egress policy; allowed images/harnesses/models.
6. Later: environment templates/images catalog, custom roles, approval workflows, portal integration.
- Decide early whether operators may read session transcripts. Amp lets admins see private threads; if sand allows it, log each access in the audit trail and show users that admins can see sessions.
- Items 1–3 can ship as CLI (`sand admin ls|kill|audit`) against the admin API before any admin UI exists; the UI then is a thin table over the same endpoints.

### Gaps
- No source gives an explicit "minimum admin plane" list for agent sandbox platforms; the ordering above is my synthesis from which controls appear in every product.
- Cost attribution methods for Azure Container Apps Sandboxes (per-sandbox metering) were not researched here.
- Northflank, Okteto, DevPod admin features: not verified.
