# Sandbox primitive: requirements

Status: draft 1, 2026-11-20. No design is fixed by this document.

## 1. Purpose

An organization needs one base service that gives engineers and other services an isolated
computer on demand. The computer runs a coding agent, or it is a plain development
environment. The service is a building block. Products such as a planner or a CI bot are clients of it.

### 1.1 In scope

- Create, stop, resume, move and delete a sandbox, in local Docker and in Azure.
- Keep the state of a sandbox and make it portable.
- Run a coding-agent harness in a sandbox and control it (prompt, interrupt, drain).
- Give a sandbox identity, Git access, inference access and network rules.
- Let a sandbox start child sandboxes with narrower rights.
- Define and build images per project.
- Records: events, audit, usage.

### 1.2 Out of scope (belongs to a client)

- Projects, work items, orchestration and review workflows are outside Sand itself. A service builds them on the primitives of Sand.
- Schedules, crons, event wakeups.
- Selection of a harness or a model for a task. Pacing of subscriptions.
- User interfaces other than the CLI.
- Hosting of long-lived applications (Paddock scope). A later backend can add it.

### 1.3 Callers

| Caller | How it calls | Example |
|---|---|---|
| Engineer | CLI with an Entra user login | `sand new`, `sand attach`, `sand move` |
| Service | API with an app identity on behalf of a person, or a delegated person's token | A planner checks repository access or handles work that a person explicitly started |
| Sandbox | API or MCP with its own sandbox token | A root agent starts a child |

## 2. Deployment constraints (stated by the owner, 2026-11-20)

| ID | Constraint |
|---|---|
| CON-1 | Source code and transcripts can be in Azure Blob and on sandbox disks in the tenant of the organization. |
| CON-2 | No personal logins. Only licenses of the organization (GitHub Copilot, Claude, Cursor) and endpoints of the organization (Azure Foundry, LiteLLM). |
| CON-3 | Foundry usage must be measured per person. |
| CON-4 | GitHub and Azure DevOps both hold repositories. GitHub first is acceptable. |
| CON-5 | A sandbox uses the Git permissions of the engineer. Engineers do not create PATs by hand. |
| CON-6 | Workstations have Docker Desktop, plain Docker Engine, Docker in WSL, or other tools. |
| CON-7 | First users: a few engineers. Possible later: 200+, with a team as the owner. |
| CON-8 | First compute: Azure Container Apps Sandboxes. Azure Container Apps for other workloads. |
| CON-9 | More than one harness and more than one workload type from the start of the design. |

## 3. Requirements

Milestones: **M1** = first engineers. **M2** = team use. **M3** = 200+ engineers.

Sources: **C** = constraint stated by the owner. **S** = `sand` (`omp-azure-sandboxes`). **O** = an earlier agent-fleet prototype. **D** = Drover. **K** = Corral. **P** = Paddock.

### 3.1 API and control plane

| ID | Requirement | M | Source |
|---|---|---|---|
| API-1 | The API is the product. The CLI and all services use the same API. No operation exists only in the CLI, except control of local Docker. | 1 | C |
| API-2 | The contract contains no client concepts (backlog, orchestrator, pull request, cron). | 1 | C |
| API-3 | Each call that changes state is idempotent with an ID or key from the client. | 1 | D, P, K |
| API-4 | The service pushes lifecycle events on a stream with a cursor. A blocking wait call exists. Callers do not need to poll. | 1 | O, D |
| API-5 | Status shows these as separate states: queued, image pull, start, ready, turn active, idle, drain, suspended, stopped, failed, deleted. | 1 | D, O |
| API-6 | Create is atomic. A failed create removes all its resources. Lifetime and idle limits apply before any user code runs. | 1 | O |
| API-7 | A restart or an update of the control plane adopts live sandboxes. It does not stop them. | 1 | D |
| API-8 | A reconcile job finds orphan resources from labels, repairs the catalog, and removes leaks. | 1 | O, S |
| API-9 | Errors use one standard format. Create supports a dry run. | 2 | P |
| API-10 | The control plane keeps its state in a managed database, not in SQLite on a file share. | 1 | O |

### 3.2 Identity and access

| ID | Requirement | M | Source |
|---|---|---|---|
| ID-1 | Users sign in with Entra ID. Engineers need no Azure role on the compute resources. | 1 | C |
| ID-2 | A service calls with its app identity on behalf of a user. Records keep both identities. | 1 | C |
| ID-3 | Each sandbox gets its own token: short life, scoped, revocable, stored as a hash. | 1 | O, P, D |
| ID-4 | No token is shared between sandboxes or between root sessions. | 1 | S |
| ID-5 | A child token has a subset of the rights of its parent. A revoke of the parent revokes the children. | 2 | P |
| ID-6 | A sandbox has no Azure identity by default. | 1 | S, O |
| ID-7 | Terminal and port access is authenticated by default. No anonymous public port. | 1 | O |
| ID-8 | Roles come from Entra groups: user, team administrator, platform administrator. | 2 | C |
| ID-9 | Teams have separate quotas and, where necessary, separate sandbox groups. | 3 | C, O |

### 3.3 Compute and backends

| ID | Requirement | M | Source |
|---|---|---|---|
| CMP-1 | Backends: Azure Container Apps Sandboxes (M1), local Docker (M2), Azure Container Apps (M3). All are behind one backend interface. | 1–3 | C |
| CMP-2 | The local backend uses only the standard Docker Engine API. It works with Docker Desktop, Docker Engine, Docker in WSL and compatible runtimes. | 2 | C |
| CMP-3 | The same image, the same paths and the same runner are used in each backend. | 2 | S |
| CMP-4 | The caller sets CPU, memory, disk and the process user. The default user is not root. | 1 | D, K |
| CMP-5 | One conformance test suite runs against each backend, Azure included. | 1 | O |
| CMP-6 | The CLI works on Windows, macOS and Linux. | 1 | S |
| CMP-7 | Start time has a target and is measured. Warm start: 15 seconds or less. Cold start: measured and shown to the user. | 2 | D, K |
| CMP-8 | All calls to a preview interface (the REST API of Azure Container Apps Sandboxes) are in the backend only, in one file. The backend does not depend on text output where structured output exists. | 1 | O, S |
| CMP-9 | The suspend behavior of each backend (memory kept or disk only) is documented and measured. | 1 | O, S |

### 3.4 State, persistence and movement

| ID | Requirement | M | Source |
|---|---|---|---|
| ST-1 | The ID of a sandbox does not depend on its placement. | 1 | S |
| ST-2 | `stop` keeps state. `delete` removes state and asks first. | 1 | S |
| ST-3 | Files, transcripts and artifacts stay readable after a stop, a failure or a platform delete of the compute. | 1 | O, D |
| ST-4 | File put, file get and streamed exec are real API operations with no size limit from a command line. | 1 | O |
| ST-5 | A snapshot contains the workspace (commits, uncommitted changes, index), the harness state and a manifest. It contains no credentials. | 2 | S |
| ST-6 | Only one placement is writable at a time. The source is fenced before the destination starts. | 2 | S |
| ST-7 | A move between local and cloud is a transaction. A failed move leaves the source in control. The source stays as a rollback copy for a set time. | 2 | C, S |
| ST-8 | Work comes back to the workstation as a Git ref. The host worktree does not change. | 2 | S, D |
| ST-9 | A workspace can contain more than one repository. | 2 | S, O |
| ST-10 | Volumes, snapshots and images have retention rules, cleanup and a size report. | 2 | K, O |
| ST-11 | Snapshots stay in storage of the tenant (CON-1). Client-side encryption is an option, not a rule. | 2 | C |

### 3.5 Lifecycle control

| ID | Requirement | M | Source |
|---|---|---|---|
| LC-1 | Five levels of control exist: steer, interrupt, drain, stop, kill. | 1–2 | C |
| LC-2 | Drain finishes the current turn, accepts no new turn, makes a checkpoint, then stops. | 2 | D, K, O |
| LC-3 | A checkpoint saves the worktree to a Git ref and flushes the transcript. | 2 | O, K, S |
| LC-4 | Budget limit, idle timeout, move, image update and maintenance use drain, not kill. | 2 | C |
| LC-5 | The service sends a notice event before a drain that it starts. | 2 | D |
| LC-6 | Idle suspend and maximum lifetime are enforced by the platform. Policy sets the values. | 1 | O |
| LC-7 | An interrupted turn is recorded as interrupted. Resume has two paths: exact (native harness resume) and rebuild from a summary. | 2 | K, O |
| LC-8 | A provider usage limit is detected per harness. The sandbox pauses and can continue after the reset time. | 2 | D, K, O |
| LC-9 | The caller sets the retry policy per run. A failed agent turn is not run again by default. Entry points are idempotent. | 1 | D, K |
| LC-10 | Processes do not move between backends. After a move or a restart, the runner starts the harness again from its saved state. | 2 | S |
| LC-11 | Pause has two levels. Level A: the backend suspends the full machine (memory and files) where it can; this needs nothing from the harness. Level B: the harness state is saved in a portable form; this is used for a move, a crash and a backend with no machine suspend. | 1 (A), 2 (B) | X, S, O |
| LC-12 | A planned pause occurs at a turn boundary, so no model request or tool call is active. | 2 | X |
| LC-13 | A message to a suspended sandbox is held, the sandbox resumes, then the message is delivered. The sender does not manage the resume. | 2 | X, O |
| LC-14 | After an unplanned stop, a tool call with no recorded result is reported to the model as "possibly run". Only tools declared safe run again. | 2 | X |
| LC-15 | A harness or tool must reconnect after a resume. Open network connections do not survive a suspend. | 1 | X |

### 3.6 Harness

| ID | Requirement | M | Source |
|---|---|---|---|
| HN-1 | A harness is an adapter behind one interface. The adapter declares its capabilities (steer, native resume, permission events, usage source). | 1 | O, K |
| HN-2 | Adapters: OMP, Claude Code, Copilot CLI, Cursor CLI. A sandbox with no harness is a dev environment. M1 can have OMP as the only harness (owner, 2026-11-20). The adapter interface exists in M1, so a second adapter needs no change to the API. | 1–2 | C |
| HN-9 | If M1 uses the OMP broker for credentials, each user has an isolated credential store. A root sandbox of one user cannot get a token of a different user. | 1 | C, S |
| HN-3 | The runner emits typed events: turn start, turn end, tool call, permission or question request, usage, error. A terminal view is the fallback. | 1 | O, K |
| HN-4 | A client answers a permission or question request through the API. | 2 | O |
| HN-5 | Policy sets an autonomy level. Each adapter maps the level to its own settings. | 1 | O |
| HN-6 | An engineer can attach a terminal and VS Code. The harness continues when the client disconnects. | 1 | S |
| HN-7 | Harness versions are pinned. Settings of an outer and an inner harness are checked for agreement. | 2 | K |
| HN-8 | A harness knows nothing about credential storage. A provider knows nothing about harness start. | 1 | O |

### 3.7 Inference and credentials

| ID | Requirement | M | Source |
|---|---|---|---|
| INF-1 | Supported paths: Copilot, Claude and Cursor licenses of the organization; Azure Foundry; LiteLLM. | 1–2 | C |
| INF-2 | An engineer signs in one time per provider through the CLI. No manual token step. | 1 | C |
| INF-3 | A license credential of a user goes only to sandboxes that this user owns or started. | 1 | C, O |
| INF-4 | Metered inference uses one key per sandbox with user, team, budget and expiry. Usage is reported per person. | 1 | C, S |
| INF-5 | The gateway enforces the budget. A harness flag is not a control. | 1 | S |
| INF-6 | Credentials are never in arguments, images, snapshots or logs. | 1 | D, K, O |
| INF-7 | Where the platform can inject a credential outside the sandbox, use that. The sandbox then holds a placeholder only. | 1 (spike) | O, K |
| INF-8 | No credential is injected or changed by the platform without an explicit request. | 1 | O |
| INF-9 | Usage records exist for all providers and survive the death of the sandbox. | 2 | O |
| INF-10 | The limit state of a license (rate limit, reset time) is available to clients. | 2 | O |
| INF-11 | A child sandbox gets a metered key by default. It gets a license credential only if policy permits. | 2 | S |

### 3.8 Git

| ID | Requirement | M | Source |
|---|---|---|---|
| GIT-1 | GitHub in M1. Azure DevOps in M2. | 1–2 | C |
| GIT-2 | Git access uses the permissions of the engineer, with tokens that the platform gets and renews. | 1 | C |
| GIT-3 | The sandbox gets no Git token. Git in the sandbox sends its requests to the Git proxy of the control plane with the sandbox token (see `docs/git.md`). The proxy limits each sandbox to the project repositories and allowed hosts. | 1 | K, O |
| GIT-4 | Commits and pull requests show the engineer as the author. | 1 | C |
| GIT-5 | Policy option: the Git proxy gives a sandbox read access only. | 2 | O |
| GIT-6 | Unattended jobs have a defined identity (see decision DEC-3). | 2 | C |

### 3.9 Delegation (child sandboxes)

| ID | Requirement | M | Source |
|---|---|---|---|
| DEL-1 | A root sandbox can create a child with narrower rights. The control plane enforces depth and budget. | 2 | C, S |
| DEL-2 | A child starts from an immutable snapshot of its parent. | 2 | S |
| DEL-3 | A child returns a structured result and a Git bundle. | 2 | S, D |
| DEL-4 | The reply goes to the parent at the end of the turn. The parent selects a report mode. Wait, status, cancel and steer exist. | 2 | K |
| DEL-5 | The same operations are available in the sandbox as an MCP server and as a CLI. | 2 | O, S |

### 3.10 MCP

| ID | Requirement | M | Source |
|---|---|---|---|
| MCP-1 | A project declares its MCP servers one time. The runner writes the configuration for each harness. | 2 | C |
| MCP-2 | The configuration is owned by root and strict. MCP server processes do not get harness secrets. | 2 | K |
| MCP-3 | Remote MCP servers that need user credentials go through a gateway. The secret stays out of the sandbox. | 3 | C |
| MCP-4 | At a move, the CLI names each MCP server that does not exist at the destination. | 2 | C |

### 3.11 Images

| ID | Requirement | M | Source |
|---|---|---|---|
| IMG-1 | A project defines its sandbox in a committed file (see decision DEC-4). | 2 | C |
| IMG-2 | The platform base image is small. Project tools are a layer or a profile on top. | 2 | O |
| IMG-3 | Images are built by a build service, not in a sandbox. | 2 | D |
| IMG-4 | Sandboxes use images by digest from an allowed registry. | 1 | K, P |
| IMG-5 | The step from container image to Azure sandbox disk is automatic and reliable. Old disks are cleaned. | 1 | O, S |
| IMG-6 | Images for local use support x86-64 and ARM64. | 2 | S |
| IMG-7 | The image has a non-root user. The platform CA is trusted by each user and each process. | 1 | O, D |
| IMG-8 | Image size has a budget. Images are cached where sandboxes start. | 2 | K, D |

### 3.12 Network and security

| ID | Requirement | M | Source |
|---|---|---|---|
| SEC-1 | Egress is denied by default. The allow-list comes from policy and from the selected providers. | 1 | O |
| SEC-2 | The effective egress rules and a log of decisions are visible, platform rules included. | 1 | O |
| SEC-3 | Local Docker gives the same egress control, or the CLI labels it as a weaker mode. | 2 | O, S |
| SEC-4 | Cloud sandboxes have isolation at hypervisor level. | 1 | O |
| SEC-5 | An append-only audit records lifecycle, credential grants, egress changes and budget actions, with the actor and the rule. | 1 | O |
| SEC-6 | A stop-all control exists: no new starts, drain, revoke tokens. | 2 | O |
| SEC-7 | Output masking is an extra protection only. It is not counted as a control. | 1 | K |

### 3.13 Operations and cost

| ID | Requirement | M | Source |
|---|---|---|---|
| OPS-1 | One command deploys the service from infrastructure as code. | 1 | C |
| OPS-2 | Tests and CI exist from the first milestone. | 1 | S |
| OPS-3 | Usage separates active time from suspended time, per user and per team. | 2 | O |
| OPS-4 | Quotas per user and per team are enforced: active sandboxes, hours, spend. | 2 | O |
| OPS-5 | Logs, metrics and health checks use standard Azure services. | 2 | C |
| OPS-6 | A team that did not write the service can operate it from the documents. | 3 | C |

## 4. Open decisions

| ID | Decision | Options | Note |
|---|---|---|---|
| DEC-1 | Language of the service and the runner | TypeScript on Bun; Rust | `sand` and the fleet prototype are TypeScript. Drover, Corral and Paddock are Rust. |
| DEC-2 | Metered inference gateway | LiteLLM; Azure API Management | LiteLLM is in use now with one service token per project. |
| DEC-3 | Identity of unattended jobs | The user who started the job; an app installation identity | Affects GIT-6 and audit. |
| DEC-4 | Project sandbox definition | `devcontainer.json`; `mise.toml`; both | Corral and the fleet prototype use `mise` now. Neither uses dev containers. Since 0.9.2 the base image has `mise`, and the agent installs the tools from `mise.toml` or the version files of the project. |
| DEC-5 | Suspend mode in Azure | Memory; disk | `sand` uses disk mode. The fleet prototype uses memory mode. |
| DEC-6 | Must a local sandbox work with no connection to the control plane? | Yes; no | Sets where the catalog is. |
| DEC-7 | Default Git write path | Token in the sandbox; push through the control plane | Decided: through the control plane. No Git token is in a sandbox (see `docs/git.md`). |
| DEC-9 | Credential plane in M1 | The control plane service with the OMP library (see `docs/control-plane.md`); a platform vault | The first design used the OMP broker. The owner rejected it: the OMP broker has no users, and one broker for each engineer is not acceptable. The `sand` CLI has no broker code now. |
| DEC-8 | Reuse of code from older projects | Per component | Decide after the design, not before. |

### 4.1 Decisions made by the owner (2026-11-20)

| ID | Decision |
|---|---|
| DEC-1 | TypeScript on Bun. |
| DEC-6 | Yes. Local sandboxes come first and work with no control plane. The CLI holds the catalog on the workstation in the first milestones. |
| DEC-10 | A new repository. Code from older projects comes in per component. |
| DEC-11 | Build order: the CLI first. Docker backend, then Azure backend, then `move` between them. The control plane service comes after that. |
| DEC-12 | A session on the host (for example Claude Code on the workstation) is not a sandbox and does not move. The tool steers engineers to do agent work in a sandbox. |
| DEC-13 | A local sandbox is a plain Docker container. Docker Sandboxes are not used. A stronger local isolation is a later option. |
| DEC-14 | The CLI can copy a local workspace into a sandbox (as in `sand`). |

Effect on the requirements:

- API-1 stays as a rule for code structure. The local CLI uses `src/engine`; the control-plane service is implemented separately under `src/control` and is not a future wrapper around the local engine.
- Before the control plane existed, direct Azure use relied on the engineer's Azure login. With a control plane configured, it makes cloud sandboxes under its own identity; direct Azure mode still uses the engineer's login.
- CMP-1 changes order: local Docker in M1, Azure sandboxes in M1, Azure Container Apps in M3.
- SEC-3 applies from M1: the CLI must label the egress mode of a local sandbox.

### 4.2 State of the move requirements

The `sand move` command exists (see "Move a sandbox" in the README).

| ID | State |
|---|---|
| ST-7 | Done. The move is a transaction, a failed move leaves the source in control, and the source stays as the rollback copy for 7 days. |
| LC-10 | Done for the interactive harness. `sand move` stops the sessions, and `sand agent` starts the harness again with its last session. There is no runner that starts the harness automatically. |
| LC-11 | Level B is done to the level of the files: all of `/state` moves, and it holds the session files of OMP and Claude Code. |
| MCP-4 | Done for servers that use an address of the local computer. `sand` does not find a server program that is not in the image of the destination. |
| HN-6 | Built in 0.7.0 and tested with a Docker sandbox: `sand attach` and `sand code` (VS Code Remote-SSH through `sand-link`). A VS Code window and an Azure sandbox are [not verified]. |

## 5. Spikes before the design (phase 0)

1. **Credential injection by the Azure sandbox egress proxy.** The fleet prototype found that the platform has `github-copilot` and `anthropic-claude` credential types and that it rewrites headers outside the sandbox. If this can be controlled, it satisfies INF-7 for license tokens.
2. **Organization licenses in a headless sandbox.** For Copilot, Claude and Cursor: the login flow, the token life, the refresh path, and the organization policy.
3. **GitHub App user tokens.** Device flow, refresh, limit to repositories, author identity. Then the Entra token path for Azure DevOps.
4. **Per-sandbox keys and budgets** in LiteLLM with Foundry as a backend. Compare with API Management.
5. **Azure sandbox behavior.** Suspend and resume in both modes, resume time, quotas, file API, event API, disk creation from an image, stable SDK status.
6. **Harness control.** For each harness: headless start, native resume, interrupt, steer, permission events, usage data.
7. **`devcontainer.json` to sandbox disk.** Build time, image size, and cache behavior.
8. **OMP with organization licenses.** Does the Copilot policy of the organization accept the OMP client identity? The `sand` notes show that a Copilot Business policy can refuse it with HTTP 403. Do the same check for Claude and Cursor through OMP. Also test one broker per user.
9. **Machine suspend in Azure sandboxes with a live harness.** Suspend in memory mode during an idle harness and during an active model request. Measure resume time and record what fails. Compare with the Agent Substrate behavior.
10. **Harness-level durability from outside.** Test `durable-harness` (Vercel, open storage backends) and `@earendil-works/pi-durable` for headless jobs: crash, planned close, and reopen on a different machine.
11. **Local runtime.** The Docker Engine API subset that all workstation setups support. The tool named "Kiri" (name not verified).

## 6. Evidence from older projects

The surveys read mostly documents. Claims about code behavior are leads until verified.

| Project | What it proved | What it did not solve |
|---|---|---|
| `sand` | SSH and VS Code to a cloud sandbox with no public port. Broker and gateway trust model. Workspace transfer. Design for sessions that move. | One harness. One user. No metering. No Docker backend. No tests. Shared dispatcher token. |
| Fleet prototype | A driver interface with Azure, Docker and fake backends. A harness and provider registry. Deny-by-default egress. Autonomy levels. Usage from transcripts. Audit. Fresh seeded restart. | Exec is the only channel for files. No events from the driver. Usage is lost when a sandbox dies. Suspended time counts as hours. Leaked sandboxes. |
| Drover | A job specification and state machine. Scoped tokens with audit. Drain, adopt and requeue. Results as Git bundles. | No cost accounting. No parent and child relation. Outputs are lost at exit. Image builds fail in a container. |
| Corral | Event normalization for two harnesses. Warm reuse. Recovery after a harness failure. Usage limit pause. Parent and child sessions. | The model can read the license token. No egress allow-list. Large images. Many milestones not tested on the fleet. |
| Paddock | Child tokens as subsets with cascade revoke. API conventions (idempotency, dry run, contract test). MCP tools in read, write and destructive levels. | It hosts applications, not agents. Agent deploys stay blocked until egress control exists. |

### 6.0 External systems (source X)

| System | How it does pause and resume | Limit |
|---|---|---|
| Agent Substrate (Google, Apache-2.0, any Kubernetes) | It snapshots memory and local files of the sandbox with gVisor checkpoint or a microVM. A router holds a request for a suspended actor, a warm worker restores the snapshot, then the request continues. It needs no SDK in the agent. Credentials are injected at an egress gateway, so the actor holds no keys. | Open connections are lost. It needs Kubernetes 1.37 or later on GKE. It gives no portable state for a different platform. |
| Pi Durable (`@earendil-works/pi-durable`) | A library that commits each model turn and tool call to storage before it shows them. `resume()` continues after a crash. | Experimental. One writer per storage. Not the `pi` or OMP terminal agent. No documented export or planned pause across machines. |
| `durable-harness` (Vercel) | Adapters record an intent and an outcome for each step of a turn in a log, from outside the harness. It names Pi, OpenCode, Codex and Claude Code. | New (October 2026). Not tested by us. |

### 6.1 Findings that changed the requirements most

1. All four agent projects stopped at the same two gaps: the agent can read its credential, and egress is not limited enough. See INF-7, SEC-1, SEC-2.
2. Three projects use polling and exec as their only channel. See API-4, ST-3, ST-4.
3. Each project found that the harness refuses some modes as root. See CMP-4, IMG-7.
4. Each project lost time to cold image pulls. See CMP-7, IMG-8.
5. Each project made its own scoped token model. See ID-3, ID-5.
