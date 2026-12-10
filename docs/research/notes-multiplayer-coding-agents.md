# Multiplayer coding agents (shared threads, team-owned agents)

State as of 2026-11-24. "Fact" items carry a source link. Items under "Inferences" are my reasoning. About 40 tool calls were used; products that I did not reach are listed under Gaps, not filled from memory.

## 1. Which tool did the user name ("Hoptlite")? Hoplite in depth

### Takeaway
The tool is Hoplite (hoplite.sh), a Y Combinator Summer 2026 hosted cloud coding agent product; the coordinator confirmed this with the URL https://hoplite.sh/product/multiplayer. It is a closed, hosted SaaS (no public repository or license found, no self-host option documented), so sand can copy its design but cannot fork its code.

### Cited Findings

Company and product
- Hoplite is a YC S26 company with two founders, Ryan Morrissey (ex-Stripe intern) and Bence (ex-AWS intern), both from Ireland; the product "runs autonomous coding agents in cloud sandboxes", with tasks started from Slack, Linear, iMessage, or automatically from Sentry. The launch page shows "4 months ago" (about July 2026), no exact date. — [YC launch](https://www.ycombinator.com/launches/SAM-hoplite-effortless-cloud-agents-for-programming)
- "Launch HN: Hoplite (YC S26) – Effortlessly deploy cloud coding agents", 81 points, 28 comments, "113 days ago" (about 2026-08-03). Founder statements there: "One thread = one VM"; sandboxes run on Modal with Daytona as fallback; a custom agent harness (with a possible move to first-party Claude Code or Codex); no markup on tokens or sandbox cost; on-prem suggested for enterprises; target customer has many engineers and wants multiplayer and observability. — [HN mirror](https://hn.nuxt.dev/item/49157997)
- The home page describes: one isolated development environment per thread; agent edits the repo, runs tests, drives a browser, opens GitHub pull requests and iterates in the same thread; projects have a base branch, setup script, encrypted environment variables; repository access through a GitHub App installation; an OAuth-protected MCP endpoint at api.hoplite.sh/mcp; a CLI for macOS and Linux. — [hoplite.sh](https://hoplite.sh)

Multiplayer model (the page the user named)
- Every thread is shared with the team by default: "Start a task and the whole workspace can open it while it runs." Teammates can also be added with an "Add to this thread" control. Local threads from Hoplite Desktop (Mac) can be published so that teammates can steer or stop them. — [Hoplite multiplayer](https://hoplite.sh/product/multiplayer)
- Roles are Owner, Admin, Member, Viewer. Owners, admins and members can send messages, approve tool calls and stop runs; viewers are read-only. — [Hoplite multiplayer](https://hoplite.sh/product/multiplayer)
- Each message carries its author, so the agent knows who asked for what; the demo labels steering messages with sender name and time. — [Hoplite multiplayer](https://hoplite.sh/product/multiplayer)
- A message sent while the agent works either steers the current run or queues behind it. `/stop` durably requests cancellation; messages after `/stop` queue for the next run. — [Hoplite multiplayer](https://hoplite.sh/product/multiplayer); [Threads and runs](https://hoplite.sh/docs/threads)
- The model can be changed for each message (Anthropic, OpenAI, others through OpenRouter). — [Hoplite multiplayer](https://hoplite.sh/product/multiplayer)
- Runs continue when the laptop closes; whoever is present next can reply. — [Hoplite multiplayer](https://hoplite.sh/product/multiplayer)

Data model: thread and run
- A cloud thread holds the conversation, the workspace, code changes and linked pull requests. A run is one execution inside a thread; follow-up runs reuse the workspace. Local threads use a folder or Git worktree on the user's machine. — [Threads and runs](https://hoplite.sh/docs/threads)
- Archive can stop the runtime and keep workspace state; restore resumes the worktree but processes may need a restart. — [Threads and runs](https://hoplite.sh/docs/threads)

Visibility
- Every organization member can read every shared thread, on every plan. Private threads are visible only to the creator and are excluded from other members' lists, search, notifications and Slack status cards. Users can set "Keep new threads private" or "Make private" on a thread; owners and admins can set an organization default ("New thread visibility") that overrides member defaults. Making a thread private does not recall content already shared. — [Security boundaries](https://hoplite.sh/docs/workspace/security)
- Public artifact links are unguessable and expire after seven days; preview links need Hoplite sign-in and workspace membership. — [Security boundaries](https://hoplite.sh/docs/workspace/security)
- 2026-11-22: sidebar got a "Shared" section for teammates' org-shared threads; private threads never appear. — [Changelog](https://hoplite.sh/changelog)

Identity used by the agent
- Repository access uses a short-lived GitHub App installation token, "not the user's own GitHub identity". The token covers the active repository and the project's other active repositories on the same installation; it is stored in private configuration for `git` and `gh`, not exported into every command's environment. — [Security boundaries](https://hoplite.sh/docs/workspace/security)
- The demo pull request on the multiplayer page was opened by a "usehoplite" account. — [Hoplite multiplayer](https://hoplite.sh/product/multiplayer)
- Project environment variables are encrypted at rest and injected into sandbox commands; saved values cannot be revealed. The docs say code in the workspace must be treated as having access to project variables and repository CLI credentials. — [Security boundaries](https://hoplite.sh/docs/workspace/security)
- MCP secrets are encrypted one by one with AWS KMS, masked in API responses, decrypted only when the worker prepares a connection; MCP configurations are excluded from realtime sync; owners and admins manage MCP configurations. MCP integrations are available to the parent agent only, not subagents. — [Security boundaries](https://hoplite.sh/docs/workspace/security); [Permissions](https://hoplite.sh/docs/agent/tools)
- Delegated agent-run tokens can read and continue only threads created by the invoking user in the run's project. — [Security boundaries](https://hoplite.sh/docs/workspace/security)

Approvals
- Product page: sensitive actions pause the run until someone approves or rejects; any teammate can answer; the example is a database migration against a staging branch. — [Hoplite multiplayer](https://hoplite.sh/product/multiplayer)
- Docs: cloud runs "automatically approve tool calls" and do not pause; protected-path policy, command policy, integration write settings and repository scope still apply. Local CLI and desktop runs keep an approval flow. Public media publishing needs explicit approval and workspace policy. — [Permissions](https://hoplite.sh/docs/agent/tools); contradicted in part by [Hoplite multiplayer](https://hoplite.sh/product/multiplayer)
- Approvals from Slack are not supported; they happen in the Hoplite thread, where any owner, admin or member can respond. — [Hoplite Slack](https://hoplite.sh/product/slack)

Sync and event model (public API)
- Live frames by SSE (`GET /api/events/stream`), replay by polling (`GET /api/events` with `nextCursor`); no WebSocket is documented. Event envelope: `id`, `type`, `orgId`, `projectId`, `threadId`, `runId`, `sequence`, `occurredAt`, `publishedAt`, `cursor`, `data`. Events carry identities and status only; message text and tool input/output are read through the API. — [Events](https://hoplite.sh/docs/factory/events)
- Event types: `thread.updated/deleted`, `run.<status>`, `message.persisted` (with `role`), `tool.updated`, `approval.requested/resolved`, `checkpoint.created`, `workspace.recovery.updated`, `preview.updated`, `pull_request.updated`, `automation.execution.updated`, `operation.updated`. — [Events](https://hoplite.sh/docs/factory/events)
- Resume with `Last-Event-ID` = last cursor; cursors expire after seven days (`410 cursor_expired`); streams recheck authorization and close when access expires. Recommended client procedure: capture head cursor, load snapshots, replay from cursor, then stream; deduplicate by `id`. — [Events](https://hoplite.sh/docs/factory/events)
- Streaming text is sent as draft snapshots with a stable message ID and increasing revision; the client replaces (does not append); a persisted message supersedes its draft. — [Events](https://hoplite.sh/docs/factory/events)
- API surface: threads (state, spending limit, questions, messages, runs, checkpoints, attachments, previews, pull requests), runs (state, stop), swarms, checkpoints (list, restore), service accounts, webhooks, `POST /api/threads/{id}/messages`. No member or role endpoints are listed. — [API reference](https://hoplite.sh/docs/api)

Entry points
- Web dashboard, Slack agent, automations (schedule, GitHub, Sentry, Linear, Slack, webhook; can start threads or post into a pinned thread), Linear issue assignment, PR auto-fix, Mac desktop app, iPhone app, CLI, platform API, MCP server, iMessage. Microsoft Teams is not mentioned anywhere. — [Hoplite multiplayer](https://hoplite.sh/product/multiplayer); [hoplite.sh](https://hoplite.sh); [YC launch](https://www.ycombinator.com/launches/SAM-hoplite-effortless-cloud-agents-for-programming)
- Slack: one Slack workspace maps to one Hoplite workspace; admins bind channels to projects; a Slack user is mapped by verified email to a Hoplite member, and non-members get an invite link; replies in Slack reach the agent mid-run; the Hoplite thread created is an ordinary shared cloud thread. — [Hoplite Slack](https://hoplite.sh/product/slack)
- 2026-11-24: ACP (Agent Client Protocol) clients get session list, resume, close. 2026-11-23: "Claude Code keeps its session context when you steer it mid-step" (so Claude Code is now a supported harness). — [Changelog](https://hoplite.sh/changelog)

Pricing and billing
- Free: $0, 5 concurrent agents, 2 vCPU / 8 GiB sandboxes. Team: $60 per seat per month ($50 yearly) with "multiplayer threads, shared skills and MCP servers", 16 vCPU / 64 GiB sandboxes. Enterprise: custom, with private networking, retention, audit log, Google and SAML SSO. The FAQ also names a "Plus" plan at $200 per seat per year that is not in the table. — [Pricing](https://hoplite.sh/pricing)
- An HN commenter cited $99 per seat per month at launch (August 2026). — [HN mirror](https://hn.nuxt.dev/item/49157997)
- Usage above the included amount draws on prepaid credits (1 credit = US$1); nothing is charged automatically; work pauses at the limit; a spend limit can cap one thread. Users can connect a Claude or ChatGPT subscription or a provider key; such calls use no credits. — [Pricing](https://hoplite.sh/pricing)
- Each model call records provider, model, run and cost. Usage is charted by model and by member with CSV export; owners can break spend down by project. Credits for in-flight runs show as "Held". Owners and admins can cap monthly credit spend. — [Costs and limits](https://hoplite.sh/docs/workspace/billing)

Open source and self-host
- No GitHub repository or license for Hoplite was found by search; the site has no GitHub link, no security page, and does not mention self-hosting. One aggregator (navtools.ai) calls it open source but its page shows OpenCode content and is not reliable. — [hoplite.sh](https://hoplite.sh); [YC launch](https://www.ycombinator.com/launches/SAM-hoplite-effortless-cloud-agents-for-programming)
- SSO is Google on Free and Team, Google plus SAML on Enterprise; Entra is not named. — [Pricing](https://hoplite.sh/pricing)

### Inferences
- Hoplite is closed source and SaaS only. Nothing can be reused as code. What sand can copy is the design: thread = workspace + conversation + pull requests; run = one execution; roles Owner/Admin/Member/Viewer; shared-by-default with a private option and an organization default; author on each message; steer-or-queue; cursor-based event feed with draft revisions; per-member usage; spend cap per thread.
- Hoplite's agent identity model equals the one sand already chose: a fixed agent identity (GitHub App installation token), not the prompting user's identity. Hoplite does not check each prompting user's own repository permission against the App's scope (nothing in the docs says it does), so every member inherits the App's reach inside a project.
- The product page (approvals pause the run, any teammate answers) and the docs (cloud runs auto-approve) disagree. Probably "approvals" in cloud are now the "structured questions" (`approval.requested` is described as "structured question requested") plus a small set of policy gates. Treat the approval model as unsettled.
- Entra sign-in to Hoplite would be possible only through SAML on the Enterprise plan. Azure sandboxes are not offered (Modal and Daytona only), which conflicts with sand's requirement for sandboxes in the company's Azure.
- The product ships changes daily (25 changelog entries in three days), so details here can become outdated fast.

### Gaps
- Whether Paxos's "Hoplites" internal agent (two Paxos blog posts) is the same product or only the same name; I did not open those posts.
- Which key pays when several members prompt one shared thread (thread creator's subscription, prompter's, or workspace credits): the billing page does not say.
- Whether commits carry the prompting user as Git author. Not documented.
- Presence indicators (who is viewing now) and the internal sync technology behind the web UI. Not documented.
- Whether MCP credentials are per user or per workspace. Not stated.
- The "Run a thread" docs page (exact rule for steer versus queue) and the OpenAPI file were not read.

## 2. Survey of multiplayer agent products

### Takeaway
By November 2026 there are two stable patterns: (A) a shared session with a fixed agent identity where anyone with access can steer (Ramp Inspect, Open-Inspect, Hoplite, Claude Tag, Copilot in Teams, Devin group chats), and (B) an owner-centred thread where guests prompt but the owner's credentials, approvals and bill apply (Amp). Cursor took a third route: shared project context and task board, but each person keeps a private chat with their own agents.

### Cited Findings

Ramp Inspect
- Ramp's 2026-10-27 launch post: "Every session is multiplayer by default"; teammates join to add context, flag a constraint or steer before review. Entry points: Slack, GitHub, Linear, web. In the past month 99% of engineering, design and product teams used it and it accounts for 74% of merged pull requests; early access for other companies is open ("Request early access"). No pricing stated. — [Ramp: Introducing Inspect](https://ramp.com/blog/introducing-inspect)
- Third-party descriptions of the internal design: Cloudflare Workers and Durable Objects control plane, Modal sandboxes, OpenCode as runtime. — [Modal case study](https://modal.com/blog/how-ramp-built-a-full-context-background-coding-agent-on-modal); [rywalker.com summary](https://rywalker.com/research/ramp-inspect)

Open-Inspect (ColeMurray/background-agents) — see section 3.

Claude Tag (Anthropic, Claude in Slack; public beta, released 2026-06-23)
- Session model: a channel has one channel session for top-level messages; each thread binds to its own session with its own ephemeral sandbox; two threads never share state. The sandbox is released a few minutes after a turn and rebuilt on the next reply; the transcript persists. — [How Claude Tag works](https://claude.com/docs/claude-tag/how-it-works)
- Who can prompt: anyone in the channel can start a session and "anyone in the channel can steer a running session by replying in its thread"; Stop posts a line naming who stopped it. — [How Claude Tag works](https://claude.com/docs/claude-tag/how-it-works)
- Identity: in channels Claude acts under its own service accounts that an admin provisions, with access set per channel (or workspace, or a "bundle"); work is attributed to the agent's accounts; pull requests are opened by the Claude GitHub App. In a one-to-one DM it uses the user's own connectors and work is attributed to the user. Personal connectors can be used in a channel for the user's own task only after the user allows it. — [How Claude Tag works](https://claude.com/docs/claude-tag/how-it-works)
- Attribution on cross-channel posts: "Sent by Claude in #team-eng on behalf of @jordan" names whoever last addressed Claude; DM-originated posts name the approver. — [How Claude Tag works](https://claude.com/docs/claude-tag/how-it-works)
- Configuration is frozen per thread at start (skills, plugins, instructions); connectors and domain rules are enforced on each request. Memory is per channel plus workspace notes. Analytics report spend by channel and kind of work; an Activity page lists scheduled work, memory files and network events; transcripts are readable through the Compliance API on Enterprise. — [How Claude Tag works](https://claude.com/docs/claude-tag/how-it-works)
- Anthropic's own practice (2026-06-24): agents have their own credentials, memory and skills; access is set at workspace level; each team keeps a written roster of humans and agents with role and scope. — [Anthropic: Building effective human-agent teams](https://claude.com/blog/building-effective-human-agent-teams)

GitHub Copilot cloud agent in Microsoft Teams — see section 6.

Devin (Cognition)
- Microsoft Teams: a group chat is linked to one Devin session shared by everyone in the chat; the session belongs to the person who started it; messaging another person's session needs the "Manage sessions" permission (in the default Member role); `@Devin AI new <prompt>` starts a separate session. — [Devin Teams docs](https://docs.devin.ai/integrations/microsoft-teams)
- Slack: sessions sync both ways with a Slack thread. Devin "Bots" (persistent agents) have a "Who can message" setting, up to "Everyone in the organization"; a member the Bot is not shared with reaches the Bot's own conversation and does not start sessions as themselves. — [Devin Slack docs](https://docs.devin.ai/integrations/slack); [Devin bots access and security](https://docs.devin.ai/work-with-devin/bots/access-and-security)

Amp (Sourcegraph)
- Threads in workspace-owned projects are visible to the whole workspace by default; visibility values are Private, Workspace, Unlisted; admins can change the default and disable sharing outside the workspace. — [Amp thread sharing](https://ampcode.com/docs/collaborate/thread-sharing); [Amp workspaces](https://ampcode.com/docs/collaborate/workspaces)
- Multiplayer is an explicit mode: the owner turns it on (or @-tags a member); it lasts 7 days (configurable 5 minutes to 7 days); it works only on "orbs" and shared runners. Teammates can prompt and reach the thread's environment, terminal, files and secrets. — [Amp multiplayer](https://ampcode.com/docs/collaborate/multiplayer)
- Owner-centred authority: the agent calls remote MCP servers "with the owner's credentials, including when a teammate prompts"; Slack posts use the owner's account and need the owner's approval for each message; only the owner or a workspace admin can approve sensitive actions; the agent refuses to change the owner's account settings or secrets in a multiplayer thread. Each MCP server has a "Use in Multiplayer Threads" switch; the doc says this guards against accidents, "not determined contributors". All agent and orb costs are billed to the thread owner. — [Amp multiplayer](https://ampcode.com/docs/collaborate/multiplayer)

Cursor
- 2026-11-10: Projects became multiplayer (beta, all users). Teammates are invited into a Project; each teammate keeps a one-to-one chat with their own coordinator and worker agents; a shared context layer and a shared task board show who and which agents do what; agents of different teammates coordinate (for example the order of work to avoid merge conflicts). Credentials and permissions are not specified. — [Cursor: Projects multiplayer](https://cursor.com/blog/projects-multiplayer)

GitHub Next "Ace" (Agent Collaboration Environment)
- Research prototype: a real-time multiplayer workspace where sessions work like Slack channels; teammates and agents share one chat; each session has its own cloud microVM and Git branch; the agent reads the whole conversation. A technical preview for a few thousand users was announced as coming; I could not confirm a launch. — [GitHub Next talk](https://githubnext.com/talks/realtime-multiplayer-automation-and-you/); [Maggie Appleton: zero alignment](https://maggieappleton.com/zero-alignment)

Others found by search only (snippets, not opened)
- OpenAI "ChatGPT workspace agents" (April 2026) can be used and maintained by several colleagues; "Slack Code" launched 2026-08-20; open-source projects "Clawgether" and "work-together" let several people send messages into one agent run; "Agor" (preset-io) and "Cast" appear as multiplayer harnesses. — [The New Stack (page returned 403; search snippet only)](https://thenewstack.io/the-next-era-of-ai-from-single-user-to-team-collaboration/)

### Inferences
- Comparison along the key questions:

| Product | Join | Who prompts | Attribution | Agent identity | Approvals | Sync | Default visibility |
|---|---|---|---|---|---|---|---|
| Hoplite | open thread or be added | owner, admin, member | author on message | GitHub App token | any member (cloud mostly auto) | SSE + cursor replay (public API) | workspace, private optional |
| Open-Inspect | open session | any signed-in user | author on prompt; Git author = prompter | user OAuth for PR if GitHub login, else App | none described | WebSocket from Durable Object | all users (single tenant) |
| Claude Tag | be in the Slack channel | any channel member | "on behalf of @x" line | service accounts per channel | personal connectors need own consent | Slack is the UI | channel |
| Copilot in Teams | be in the Teams conversation | anyone steers; write access needed to trigger changes | not specified | "Teams Copilot integration identity" | repo admin can demand extra PR approval | Teams is the UI | conversation |
| Devin (Teams) | be in the group chat | members with Manage sessions | Teams identity linked to Devin user | not covered here | not covered here | Teams/web both ways | chat |
| Amp | owner enables, 7 days | workspace members in thread | participants list | owner's credentials | owner or admin only | not documented | workspace (project threads) |
| Cursor Projects | invited to Project | each person, own agents only | task board | not specified | not specified | shared context layer | project |

- Nobody in this set documents a CRDT for the agent thread. The thread is an append-only log with a server-side order; CRDTs matter only for co-edited documents, not for agent transcripts.
- Only Open-Inspect and Copilot-in-Teams check anything about the prompting user's own rights (PR via user OAuth; write access to trigger changes). The others let the session's access decide.

### Gaps
- Not researched in this pass (no sources opened): OpenAI Codex cloud, Factory, Warp, Zed collaboration, Replit multiplayer agents, Sculptor, Tembo, Charlie, Kilo, Continue hub, Cursor cloud agents in Slack, GitHub Agent HQ / mission control, Claude Code on the web sharing. The report writer must not assume anything about these.
- Ramp's original engineering post ("Why we built our background agent") was not opened; adoption numbers differ between sources (about 30% at announcement, over half by February 2026, 74% in October 2026).
- Devin's Git identity and approval behaviour in shared sessions.

## 3. Ramp Inspect and Open-Inspect in detail; what is reusable for Azure + Entra

### Takeaway
Open-Inspect (MIT, github.com/ColeMurray/background-agents) is the best public reference for a multiplayer session back end: one actor with its own SQLite per session, WebSocket fan-out, participants table, author on each prompt, FIFO prompt queue, and a sandbox "bridge" that dials out to the control plane. The concepts transfer to Azure; the Cloudflare-specific code and the GitHub-only sign-in do not.

### Cited Findings
- License MIT; single-tenant by design ("all users are trusted members of one organization"), advice to deploy behind SSO or VPN. — [README](https://raw.githubusercontent.com/ColeMurray/background-agents/main/README.md)
- Control plane on Cloudflare Workers; one Durable Object per session with its own SQLite database; WebSocket Hibernation API holds client connections without compute cost when idle; a shared D1 database holds the session index, repository metadata and encrypted secrets. The control plane does not execute code. — [HOW_IT_WORKS](https://raw.githubusercontent.com/ColeMurray/background-agents/main/docs/HOW_IT_WORKS.md)
- Data plane: sandbox backends Modal, Daytona, Vercel Sandboxes, E2B, "Boat". Inside the sandbox run a supervisor, the harness (OpenCode or Claude) and a bridge that connects out to the control plane; heartbeat every 30 seconds. — [HOW_IT_WORKS](https://raw.githubusercontent.com/ColeMurray/background-agents/main/docs/HOW_IT_WORKS.md); [README](https://raw.githubusercontent.com/ColeMurray/background-agents/main/README.md)
- Stored per session: messages (prompts and metadata), prompt attachments, events (tool calls, token streams, status), artifacts (pull requests, screenshots), participants, sandbox state (current sandbox and snapshot). — [HOW_IT_WORKS](https://raw.githubusercontent.com/ColeMurray/background-agents/main/docs/HOW_IT_WORKS.md)
- Multiplayer: participants tracked; `presence_update` events; all clients get the same event stream; each prompt is tagged with its sender; prompts are processed in order and wait in a queue during a running turn; users can stop the execution. — [HOW_IT_WORKS](https://raw.githubusercontent.com/ColeMurray/background-agents/main/docs/HOW_IT_WORKS.md)
- Identity: commit author = the user who sent the prompt (Git identity set per prompt); committer = the Open-Inspect bot. Pull requests are created with the prompting user's GitHub OAuth token when the user signed in with GitHub ("users can't approve their own PRs" keeps review rules intact); otherwise by the shared GitHub App. Automation runs use the App. Sandbox Git access uses brokered credentials fetched through the control plane. — [HOW_IT_WORKS](https://raw.githubusercontent.com/ColeMurray/background-agents/main/docs/HOW_IT_WORKS.md)
- Stated limits: the GitHub App installation sets the maximum repository reach and users' personal GitHub permissions are not compared with it; removing a grant does not revoke already-issued credentials; snapshots can retain the credential helper cache; GitLab uses one deployment-wide PAT. Secrets: AES-256-GCM in D1, never returned to clients. — [HOW_IT_WORKS](https://raw.githubusercontent.com/ColeMurray/background-agents/main/docs/HOW_IT_WORKS.md); [README](https://raw.githubusercontent.com/ColeMurray/background-agents/main/README.md)
- Event types: `sandbox_spawning`, `sandbox_status`, `sandbox_event`, `artifact_created`, `presence_update`, `session_status`. — [HOW_IT_WORKS](https://raw.githubusercontent.com/ColeMurray/background-agents/main/docs/HOW_IT_WORKS.md)
- Clients: Next.js web app, Slack, GitHub (PR review, @mentions), Linear, local MCP server, webhooks. No Microsoft Teams client; no Chrome extension in the docs. Sign-in is GitHub (with allowed users, email domains or `ALLOWED_GITHUB_ORGS`); no Entra provider is named. — [README](https://raw.githubusercontent.com/ColeMurray/background-agents/main/README.md)
- Other features: environments (up to 10 repositories; team-owned or workspace-owned; secrets resolve global, then team, then environment; sessions snapshot the environment at creation), child sessions, automations (cron, Sentry, GitHub workflow, webhook), sandbox warming while the user types, snapshots after each successful prompt. — [HOW_IT_WORKS](https://raw.githubusercontent.com/ColeMurray/background-agents/main/docs/HOW_IT_WORKS.md)
- Activity signals: Cole Murray spoke at a "background agents" summit recorded 2026-05-06; forks exist (appsumo/openinspect, hydraxman/background-agents). — [Summit session](https://background-agents.com/summit/sessions/cole-murray/); [appsumo fork](https://github.com/appsumo/openinspect)

### Inferences
- Reusable as design (cloud-neutral): session actor with a private ordered store; participants table; sender on each prompt; prompt queue + stop; bridge that dials out from the sandbox (fits sand: no inbound ports on Azure sandboxes); brokered short-lived Git credentials (fits "no tokens in the sandbox"); environment snapshot at session creation; Git author = prompter and committer = agent identity.
- Not reusable directly: Durable Objects and D1 (an Azure equivalent is one logical actor per session, for example a single-writer partition in a database plus Azure Web PubSub or SignalR for fan-out; this mapping is my suggestion, not from a source); GitHub OAuth sign-in (sand uses Entra); Modal snapshots.
- The dual PR identity (user token if available, else App) conflicts with sand's decision that identity is fixed per sandbox and that no user tokens enter the sandbox. Open-Inspect keeps the user token in the control plane, not in the sandbox, so a control-plane-side "open PR as user" step would still be compatible if sand ever wants it.
- MIT permits fork and copy. The web client (Next.js) is a possible fork base for a sand UI, but it is bound to the Durable Object WebSocket protocol.

### Gaps
- Repository statistics (stars, last commit, release cadence) were not read; activity is inferred from the docs' breadth (five sandbox backends, automations, teams) only.
- AUTH.md (team and environment access checks, sandbox tokens) was not read.
- Ramp's own description of how Inspect authorizes users and which identity opens pull requests was not found.

## 4. Security and governance problems of multiplayer agents

### Takeaway
A shared agent identity turns "who may enter the session" into the real access control for everything the agent can reach; this is the confused deputy problem, and Tenable documented it for Claude Tag in July 2026. Attribution, approval authority and payer must be explicit data, because products disagree on all three.

### Cited Findings
- Tenable Research (2026-07-15): Claude Tag acts with admin-configured credentials, with no mapping from the Slack user to that user's rights in the connected service; "A bundle attached to a public channel grants its access to anyone who joins that channel"; non-GitHub OAuth connectors reuse the credentials of the admin who connected them; actions are attributed to the Claude app. Mitigations: inventory bundles, keep elevated bundles in private channels, minimum privilege per channel, control and log invites, require login and RBAC, review bundle attachment and membership like IAM changes, prefer per-user delegation where a shared identity is not needed. Anthropic is said to plan just-in-time credential grants and an identity-aware overlay. — [Tenable](https://www.tenable.com/blog/claude-tag-slack-access-model)
- Open-Inspect states the same limit: users' personal GitHub permissions are not compared with the App's reach; credential revocation is not immediate; snapshots can retain credentials. — [HOW_IT_WORKS](https://raw.githubusercontent.com/ColeMurray/background-agents/main/docs/HOW_IT_WORKS.md)
- Amp: teammates in a multiplayer thread can read secret values in the thread's environment; the per-server multiplayer switch "guards against accidents, not determined contributors". — [Amp multiplayer](https://ampcode.com/docs/collaborate/multiplayer)
- Hoplite: code in the workspace has access to project variables and repository credentials; search results, repository content and retrieved thread history are untrusted and grant nothing; approval does not widen a run's scope; agents cannot mark their own work as user-reviewed. — [Hoplite security](https://hoplite.sh/docs/workspace/security); [Hoplite permissions](https://hoplite.sh/docs/agent/tools)
- Review integrity: Open-Inspect opens the PR as the prompting user so that the user cannot approve it; Copilot in Teams attributes PRs to an integration identity and lets repository admins require one extra approval. — [HOW_IT_WORKS](https://raw.githubusercontent.com/ColeMurray/background-agents/main/docs/HOW_IT_WORKS.md); [GitHub changelog 2026-08-21](https://github.blog/changelog/2026-08-21-shared-agentic-work-with-github-copilot-in-microsoft-teams)
- Payer: Amp bills the thread owner for everything; Hoplite records provider, model, run and cost per call and reports by member; Claude Tag reports spend by channel; Copilot in Teams consumes AI credits under organization budgets, payer for multi-person sessions not stated. — [Amp multiplayer](https://ampcode.com/docs/collaborate/multiplayer); [Hoplite billing](https://hoplite.sh/docs/workspace/billing); [How Claude Tag works](https://claude.com/docs/claude-tag/how-it-works); [GitHub changelog 2026-08-21](https://github.blog/changelog/2026-08-21-shared-agentic-work-with-github-copilot-in-microsoft-teams)
- Transcript permanence: in Claude Tag, edits and deletions in Slack do not remove text from the stored transcript. — [How Claude Tag works](https://claude.com/docs/claude-tag/how-it-works)
- Behaviour research (Anthropic Alignment Science blog, 2026-11-11, "Worse Together", with the MAMUBench benchmark): teams of user-assigned agents gave worse group results than one central agent; failures included stalled action as team size grew, overwriting other users' requests, and unsupported claims about what other users wanted. — [Anthropic: Worse Together](https://alignment.anthropic.com/2026/worse-together/) (read through search summary only)

### Inferences
- For sand's team agents (supply chain, dot-com): the agent's Entra Agent ID has the union of rights the team needs. Any employee admitted to the session can use all of it. So session/agent membership must be governed like a group that grants those rights (Entra group, access review), and each tool call in the audit log must carry both the agent identity and the human whose prompt caused the turn.
- "Whose prompt caused this" is ambiguous after steering. Record a causal chain: turn → the ordered set of user messages consumed in that turn. Claude Tag's shortcut (name whoever last addressed the agent) is simple but loses information.
- The "Worse Together" result supports one shared agent per team session (central agent) over one agent per person that negotiate; this agrees with the Hoplite, Inspect and Claude Tag designs and is the opposite of Cursor's design.
- Prompt injection gets worse in multiplayer: a low-privilege participant, or content they paste, can steer an agent holding higher rights. Viewer role and "who may approve" rules are the minimum defence.

### Gaps
- No source gave a tested method for per-user downscoping of a shared agent identity (on-behalf-of token exchange per prompt). Tenable only says Anthropic plans it.
- The "Worse Together" post itself was not opened; details come from a search summary.

## 5. What a data model and API need from day one

### Takeaway
The products agree on a small core: a session that belongs to a project or workspace, an ordered append-only event log with resumable cursors, an author on each user message, roles and visibility on the session, a server-side prompt queue with steer and stop, and an agent identity that is separate from every human. Building these in single-player form costs little and removes the need for a redesign.

### Cited Findings
- Thread belongs to workspace and project; creator is only an attribute; visibility is private or organization with an organization default. — [Hoplite security](https://hoplite.sh/docs/workspace/security)
- Thread and run are separate objects; messages can start a run, queue, or steer; stop is durable. — [Hoplite threads](https://hoplite.sh/docs/threads)
- Roles Owner/Admin/Member/Viewer; viewer read-only. — [Hoplite multiplayer](https://hoplite.sh/product/multiplayer)
- Event envelope with `id`, `sequence`, opaque `cursor`, org/project/thread/run IDs; snapshot-then-replay procedure; draft revisions for streaming text; authorization rechecked on open streams. — [Hoplite events](https://hoplite.sh/docs/factory/events)
- Per-session tables: messages, attachments, events, artifacts, participants, sandbox state; presence as an event; sender on each prompt; FIFO queue. — [Open-Inspect HOW_IT_WORKS](https://raw.githubusercontent.com/ColeMurray/background-agents/main/docs/HOW_IT_WORKS.md)
- External-chat identity mapping: Slack user to member by verified email (Hoplite); Teams identity linked per user to a Devin user, one tenant to one organization (Devin). — [Hoplite Slack](https://hoplite.sh/product/slack); [Devin Teams docs](https://docs.devin.ai/integrations/microsoft-teams)
- Session configuration frozen at session start, credentials checked on each request. — [How Claude Tag works](https://claude.com/docs/claude-tag/how-it-works); [Open-Inspect HOW_IT_WORKS](https://raw.githubusercontent.com/ColeMurray/background-agents/main/docs/HOW_IT_WORKS.md)
- Per-call cost record (provider, model, run, cost), holds, per-thread spend cap, per-member report. — [Hoplite billing](https://hoplite.sh/docs/workspace/billing)
- Owner-only approval versus any-member approval are both in production. — [Amp multiplayer](https://ampcode.com/docs/collaborate/multiplayer); [Hoplite Slack](https://hoplite.sh/product/slack)

### Inferences (requirements list for sand)
Data model
1. `Session` has `project_id` (or team/agent owner), `created_by`, `visibility` (private | project | organization), never an implicit "owner = only user". Single-player is the case of one participant.
2. `SessionParticipant(session_id, principal_id, role, added_by, added_at)` with roles viewer / contributor / approver / owner. Principal is an Entra object ID (user or group), so team agents can be granted to an Entra group.
3. `Event` table: append-only, `session_id`, monotonically increasing `seq` assigned by the server, `type`, `actor` (user ID, agent ID, or system), `turn_id`, `payload`, timestamps. All UI state must be derivable from it. Harness-specific output is normalised into this log (needed anyway for a harness-agnostic UI).
4. `UserMessage` carries `author_id`, `source` (web, Teams, Slack, API, automation), `client_message_id` for idempotency, `delivery` (queue | steer), and the external message reference.
5. `Turn` (run) is a separate object: status, `caused_by_message_ids[]`, model, cost. Tool calls and commits reference `turn_id`, which gives the attribution chain human → turn → action.
6. `Approval` is an object: `requested_at`, `policy`, `eligible_roles`, `resolved_by`, `resolution`. Do not model it as "the connected client answers".
7. Agent identity is a field of the sandbox or team agent (Entra Agent ID), never copied from the session creator. Git: committer = agent identity; author or `Co-authored-by` = prompting human.
8. Usage record for each model call: `session_id`, `turn_id`, `author_id` of the triggering message, `payer` (cost centre or team), tokens, cost. Payer is a field of the project or team agent, not derived from who is logged in.
9. `ExternalIdentityLink(principal_id, provider, external_user_id)` and `ExternalThreadBinding(session_id, provider, conversation_id)` for Teams and Slack later.
10. Session is separate from sandbox (already sand's direction): the session references a sandbox and a snapshot, so a session survives sandbox replacement.

API and back end
11. One writer per session (actor or lock) that orders events and owns the prompt queue; clients never talk to the sandbox directly.
12. Subscribe API with resumable cursor (`Last-Event-ID` or `after_seq`), snapshot + replay, and streaming text as revisions of a stable message ID. SSE is enough; WebSocket only if presence or typing needs it.
13. Send-message API with idempotency key and explicit `queue | steer`; `stop` as a durable request that records who stopped.
14. Authorization is checked for each request and on open streams against the participant list, not only at page load.
15. Presence is ephemeral events (join, leave, typing), not stored state; it can be added later without schema change if 11 and 12 exist.
16. Session configuration (instructions, skills, MCP set) is snapshotted at session start; credentials are brokered at each use by the control plane.

UI
17. Show the author on every user message even with one user; show queued messages as a list; show who may approve; URL of a session is stable and shareable, with access decided by the server.

### Gaps
- No source describes a migration from single-player to multiplayer and what broke; the list above is derived from end-state designs.
- How to treat message edit and delete in a shared log (Claude Tag keeps both versions) is a policy decision with no common answer.

## 6. Microsoft Teams as an entry point (November 2026)

### Takeaway
Two production-grade examples exist: GitHub Copilot cloud agent in Teams (shared sessions since August 2026, public preview per GitHub) and Devin in Teams (Enterprise plan, per-user Entra identity linking, resource-specific consent). Hoplite, Open-Inspect, Ramp Inspect and Claude Tag have no Teams entry point.

### Cited Findings
- GitHub app for Teams with Copilot coding agent first shipped in September 2025: `@GitHub` in a thread, linked GitHub account, default repository, admin policy. — [Microsoft 365 dev blog 2025-09-18](https://devblogs.microsoft.com/microsoft365dev/copilot-powered-github-app-for-teams-preview/); [GitHub changelog 2025-09-19](https://github.blog/changelog/2025-09-19-work-with-copilot-coding-agent-in-microsoft-teams/)
- 2026-08-21 "Shared agentic work": mentioning `@GitHub` in a channel, thread or DM starts a cloud agent session "everyone can see and help direct"; anyone in the conversation can add context and steer; only participants with write access to the repository can trigger changes; pull requests are attributed to "the Microsoft Teams Copilot integration identity"; repository admins can require one extra approval; sessions consume AI credits under usage-based budgets; sandbox usage is billed separately; public preview. — [GitHub changelog 2026-08-21](https://github.blog/changelog/2026-08-21-shared-agentic-work-with-github-copilot-in-microsoft-teams)
- A Redmond Magazine article dated 2026-11-02 reports general availability of the GitHub app for Teams; not confirmed against a GitHub or Microsoft announcement. — [Redmond Dispatch](https://redmondmag.com/blogs/redmond-dispatch/2026/11/github-app-for-microsoft-teams.aspx?admgarea=BDNA)
- Devin in Teams: channels (reply in thread on @mention), group chats (one shared session per chat), 1:1 chats (each user installs the app), shared channels need per-channel enablement, private channels not supported. A Teams admin connects the tenant; each user links their Teams identity to a Devin user; one tenant maps to one Devin organization. Permissions are resource-specific consent per team or chat (`ChannelMessage.Read.Group`, `ChannelMessage.Send.Group`, `Member.Read.Group`, `ChatMessage.Read.Chat`, `ChatMessage.Send.Chat`, and others); no tenant-wide Graph application permission; optional delegated `ChannelMessage.Send` / `ChatMessage.Send` lets Devin post the user's web replies under the user's name, otherwise "User Name by Devin"; service calls use an X.509 certificate. Enterprise plan only. — [Devin Teams docs](https://docs.devin.ai/integrations/microsoft-teams)
- No Teams support is mentioned by Hoplite (Slack only), Open-Inspect (README), Ramp Inspect (launch post) or Claude Tag (Slack). — [Hoplite Slack](https://hoplite.sh/product/slack); [Open-Inspect README](https://raw.githubusercontent.com/ColeMurray/background-agents/main/README.md); [Ramp](https://ramp.com/blog/introducing-inspect); [How Claude Tag works](https://claude.com/docs/claude-tag/how-it-works)

### Inferences
- For sand, a Teams bot gives the Entra identity of each sender in the same tenant without a separate account-link step (Devin needs linking only because its users are not Entra-native). This makes the `author_id` on each message reliable; it is an advantage over Slack-first products that map by email.
- The Devin permission design (resource-specific consent per team or chat, no tenant-wide Graph permission, certificate auth) is the pattern most likely to pass a company security review.
- Map: Teams channel thread or group chat ↔ one sand session (`ExternalThreadBinding`); team membership ↔ contributor role; approvals stay in the sand web UI at first (Hoplite does the same for Slack).
- Copilot's rule "anyone steers, but only people with repository write access trigger changes" is a cheap partial answer to the confused deputy problem that sand could copy: check the prompting user's own right before a turn that can write.

### Gaps
- Microsoft's own offers for team-owned agents in Teams (Microsoft 365 Copilot agents, Copilot Studio, Azure AI Foundry agents, Entra Agent ID behaviour inside Teams) were not researched in this pass.
- GA status of the GitHub app for Teams (preview per GitHub in August and September 2026; GA per one trade article in November 2026).
- Whether Claude Tag, Cursor or Codex have announced Teams support.
