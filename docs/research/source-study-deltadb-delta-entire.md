# DeltaDB, Delta (delta.dev), Entire — source study for sand

Research date: 2026-11-24. Method: web search plus fetch of primary pages (zed.dev blog, delta.dev, docs.entire.com, GitHub). Page content was read through a summarising fetch tool, so quotes are short and should be re-checked before external use.

Legend: **[F]** = fact stated by the cited source. **[I]** = my inference. **[?]** = not found or sources conflict.

## 0. Name check

| Name given | Real? | Correct identity |
|---|---|---|
| "DeltaDB" | Yes | DeltaDB, version control layer by Zed Industries. Page: https://delta.dev/deltadb (https://zed.dev/deltadb now redirects 308 to https://delta.dev/) |
| "delta.dev" | Yes | Product name is **Delta**; delta.dev is its domain. "From the creators of Zed", footer "Zed Industries (c) 2026" (https://delta.dev/). The owner's description is close, with one correction: Delta is a multiplayer agent *environment/app* (own agent plus external harnesses), not only a harness. |
| "Entire.io" | Yes | Company **Entire**, CEO Thomas Dohmke. entire.io now redirects 301 to **entire.com**; docs at docs.entire.com (redirects observed on https://entire.io/blog/hello-entire-world and https://docs.entire.io/cli/overview). GitHub org is still `entireio`. |

---

## 1. DeltaDB (Zed Industries)

### 1.1 Identity, status, licence

- [F] First announced 2025-08-20 with the Sequoia Series B ($32M): operation-based version control, CRDTs, "character-level permalinks that survive any code transformation"; plan stated as "build it, open-source it, and offer an optional paid service". https://zed.dev/blog/sequoia-backs-zed
- [F] 2026-06-11, Nathan Sobo, "Software Is Made Between Commits": DeltaDB introduced, waitlist, beta "in a few weeks". https://zed.dev/blog/introducing-deltadb
- [F] 2026-08-12: Delta (first DeltaDB client) private beta. https://zed.dev/blog/introducing-delta
- [F] 2026-09-16: Delta public beta. https://zed.dev/blog/delta-public-beta
- [F] DeltaDB is not in the Zed editor yet; "Delta is where it begins". https://zed.dev/blog/introducing-delta
- [?] Licence: no DeltaDB or Delta app licence or public repository found on any primary page (deltadb page, CLI page, both launch posts). Only the 2025 intent to open-source exists. HN summaries list "not open source, unlike Zed" as a criticism (https://daily.dev/posts/software-is-made-between-commits-zed-s-blog-85az94983.md; HN item https://hn.svelte.dev/item/49187256). Treat as **closed source today**.
- [?] Self-hosting of the sync server: not mentioned anywhere. Business plan has "server-enforced data and privacy controls" only (https://delta.dev/pricing).
- [?] No public API or SDK for DeltaDB found. Access is through the Delta app and the `delta` CLI.

### 1.2 Data model (source: https://delta.dev/deltadb unless noted)

- [F] Unit is the **delta**: each edit by a human or agent is a delta with "a stable identity, its author, and the version it builds on". A delta carries the inserted text, the replaced ranges, and its base version.
- [F] **Messages, comments and file tree changes are also deltas** in the same history as code edits. Each delta records whether a person or an agent made it.
- [F] Types shown on the page: `HistoryDeltaBatch { id, parent: HistoryVersion, payloads: Vec<HistoryDelta> }`, `DeltaId { timestamp: u64, actor_id: ActorId }`.
- [F] CRDT: "built on CRDTs, loosely based on diamond-types and adapted to work with Git". No shared clock; order comes from the causal graph with Lamport timestamps (a batch's timestamp is greater than its parents'). Concurrent inserts at one position: ordered by timestamp, tie broken by actor ID.
- [F] File storage: text plus a B-tree that records which delta created each character; deleted fragments are kept but hidden (tombstones). Versions are immutable trees with structural sharing.
- [F] Base of a file can be earlier deltas **or a Git blob**. A state between commits is named by "the commit it descends from plus the set of delta IDs applied above it". https://zed.dev/blog/agentic-xanadu
- [F] A Delta thread is "a live projection of its structured history", recomputed, not a stored flat document. https://zed.dev/blog/agentic-xanadu
- [I] Granularity is operation level (text insert/replace per edit), finer than a tool call. For third-party harnesses (Claude Code via plugin) the granularity is in practice per turn plus file sync, because the plugin records conversation items and syncs checkout files (see 2.3).

### 1.3 Conversation-to-code link, permalinks

- [F] A message and the edit it produced are "recorded side by side". References are "anchored to a delta instead of a line number". From a line in an old conversation you can open the code as it was or as it is now; from any line of code you can find the conversation that produced it and every later one that touched it. https://zed.dev/blog/introducing-deltadb
- [F] Anchors point to fragments with stable identities; an anchor tracks the same span across snapshots. Agents can traverse provenance and "convene the prior agents" that wrote code. https://zed.dev/blog/agentic-xanadu , https://zed.dev/blog/introducing-deltadb
- [F] Revert: "Revert a thread to an earlier message, and DeltaDB restores its files to match. You don't need a commit." https://delta.dev/deltadb

### 1.4 Relation to Git

- [F] DeltaDB does not replace Git. **A Git remote is required.** Commits, branches, remotes stay in Git; DeltaDB records the work between commits. https://delta.dev/deltadb
- [F] "Every thread is also a Git branch"; teammates without Delta see a normal repository. https://zed.dev/blog/agentic-xanadu
- [F] Ignored files (build output, `.env`) stay on the machine that made them; they are not replicated. https://delta.dev/deltadb
- [F] Roadmap: "build Git storage in DeltaDB" and replacements for other GitHub workflows; content-based builds for CI in threads later. https://zed.dev/blog/delta-public-beta , https://delta.dev/roadmap

### 1.5 Many humans and agents in one worktree; sync

- [F] "embeds conflict-free replicated worktrees"; many people and agents edit the same files at once on different machines. https://zed.dev/blog/introducing-deltadb
- [F] Every client holds a replica; deltas sync "as you type" **through a sync server**; replicas converge to the same history and fingerprint in any arrival order. https://delta.dev/deltadb
- [F] Each thread has an isolated worktree; a thread can be forked. On a local machine Delta **mounts** the replicated files into a real checkout for terminal, builds and editor; "the checkout is temporary; the work stays in DeltaDB". Agents and browsers use the replicated files directly. https://delta.dev/deltadb
- [F] CLI: `delta worktree mount <REF> <path>`. https://delta.dev/cli
- [?] Sync protocol, server architecture, storage location and encryption are not documented publicly.

---

## 2. Delta (delta.dev)

### 2.1 What it is

- [F] "a multiplayer environment for coding with agents and reviewing what they build". https://zed.dev/blog/introducing-delta
- [F] Parts: Delta app (desktop macOS/Linux/Windows, web, mobile browser), Delta CLI (beta), DeltaDB underneath both. https://delta.dev/ , https://zed.dev/blog/delta-public-beta
- [F] Web client is the same Rust app "compiled to WebAssembly and rendered through WebGL". https://zed.dev/blog/introducing-delta
- [F] Features listed: multiplayer threads, subthreads, comments anchored to conversation or code lines, Cloud Runners, remote access from any device, swap model/harness/runtime while history stays in DeltaDB. Claude Agent usable through ACP with an existing Claude subscription. https://delta.dev/
- [F] Status: public beta since 2026-09-16; home page says "Now in Beta". https://zed.dev/blog/delta-public-beta

### 2.2 Pricing (https://delta.dev/pricing , https://zed.dev/blog/delta-public-beta)

- [F] Same account and plans as Zed. Personal $0 (own API keys or external agents). Pro $10/month with Zed-hosted models and $5 tokens. Business: price not listed.
- [F] Free during public beta; paid Delta plans "soon"; "There will always be a free version".
- [F] Cloud Runner compute is free until Delta plans arrive, with fair-use limits, max six runners at once. https://delta.dev/docs/agents/cloud-runners

### 2.3 Threads: storage, share, resume, external harness

- [F] Threads are private by default; invite with one click; invitees can explore, comment live, or continue the task later. DeltaDB replicates conversation and worktree together. https://zed.dev/blog/introducing-delta
- [F] Sharing through the CLI publishes the thread and files to the whole Delta organisation, not only to link holders. https://delta.dev/cli
- [F] Claude Code integration is a plugin: `zed-industries/delta-claude`, **AGPL-3.0-only**, 47 stars, 97 commits. It records the conversation (tool inputs/outputs, thinking) and the checkout: **staged, unstaged and untracked non-ignored files**. Nothing uploads until share/join or the repo sync setting says so. Per-repo setting in `.delta/settings.json`. After each turn it asks Claude Code's `haiku` to write a summary and a search summary. https://github.com/zed-industries/delta-claude
- [F] Sync modes per repo: private (recommended), organisation, manual. Commands: `/delta share`, `/delta join <link>`, `delta thread search`, `delta thread query`, `delta thread fork <THREAD_ID>`, `delta worktree mount`, `delta --json worktree list`. https://delta.dev/cli
- [F] **Not synced**: `--add-dir` folders, Git-ignored files, local branches, unsent prompts, messages from earlier or compacted sessions. https://delta.dev/cli
- [F] **Join = resume on another machine**: `/delta join` runs `/clear`, mounts the thread's worktrees, and loads the thread's items as one snapshot (original request, what Claude tried, uncommitted changes; no summary). For long threads only about 100k tokens of the newest history are loaded; older history sits behind a pointer row. A user can join their own thread from another machine. https://delta.dev/cli
- [F] Harness support: Claude Code (terminal and desktop Code tab). Pi in progress. Not supported: Claude Code cloud sessions, print mode, SDK sessions. A "Build a plugin" guide exists for other harnesses. https://delta.dev/cli
- [I] So cross-harness resume is done by **replaying a rendered thread snapshot as context into a fresh native session**, not by rewriting the harness's native session file. This is the opposite choice from Entire (section 3.5).

### 2.4 Cloud and local (https://delta.dev/docs/agents/cloud-runners)

- [F] Cloud Runner = Linux sandbox (Debian Bookworm x86-64, 2/4/8 CPU sizes) on Zed-hosted infrastructure that runs a thread's agent turns. Chosen per user per thread from the composer; "Current Machine" moves turns back.
- [F] The runner **checks out each repository from Delta's servers, not from the local checkout**. It has no ignored files, local services or local credentials. Agent changes sync back to mounted local checkouts through the Delta worktree.
- [F] Setup: `.agents/prepare`, `.agents/setup` (or `.delta/setup`), run before the first turn; **runner is snapshotted after setup** for faster start. Paused after 10 minutes idle, resumed on next turn. Delta may delete and reprovision a runner at any time.
- [F] Secrets: stored encrypted in the account, redacted from transcripts and terminal output. GitHub through the Delta GitHub App; git and `gh` act as the user; HTTPS only.
- [F] Previews: HTTPS preview URLs for any port, gated by Delta sign-in and thread access.
- [F] "Personal Runners": send turns from another device to a computer you are signed in on.
- [F] Limit: Claude Agent turns are not supported on Cloud Runners yet. Terminals close after one hour.
- [I] The move works because the thread state (conversation + worktree deltas) is already on the server; the compute is disposable and rebuilt from server state plus a post-setup snapshot. The runner is cattle; the thread is the durable object.

### 2.5 Review model

- [F] Review = invite into the thread, or a review subthread with an **isolated copy of the parent's worktrees**; fixes fold back into the parent; the author asks the agent to land. No formal approval step described. CI: the agent triggers the existing CI provider. Zed disabled PRs on Delta's own repo (33 people, 570 changes landed). https://zed.dev/blog/delta-public-beta
- [?] Org roles and permission model are not documented in the pages read.

---

## 3. Entire (entire.com, GitHub `entireio`)

### 3.1 Identity, status, licence, price

- [F] Announced 2026-02-10 by Thomas Dohmke; $60M seed led by Felicis (Madrona, M12, Basis Set and others). Vision in three parts: a git-compatible database for code, intent, constraints and reasoning; a "universal semantic reasoning layer" with a context graph for multi-agent coordination; an AI-native SDLC. https://entire.com/blog/hello-entire-world
- [F] CLI: https://github.com/entireio/cli — **MIT**, Go, 5.4k stars, about 11.8k commits, 170 open issues. Versions seen: 0.10.0 (refs backend default), 0.11.5. Still 0.x. https://github.com/entireio/cli , https://newreleases.io/project/github/entireio/cli/release/v0.11.5
- [F] Capturing sessions needs no account; `entire login` is only for the hosted platform. https://github.com/entireio/cli
- [F] Hosted platform (closed, "early access"/"preview"): Git hosting (Entire-native repos or GitHub mirrors, regional clusters such as `aws-eu-central-1.entire.io`), Trails, session storage, memory, search — free; review agents pay-as-you-go per token; Enterprise by sales contact. https://entire.com/pricing , https://github.com/entireio/cli
- [?] No self-host option for the platform is mentioned. But the checkpoint data itself lives in your own Git remote, so the CLI works with no Entire server (https://docs.entire.com/security.md).

### 3.2 Checkpoint format

- [F] A checkpoint is created **when a commit is made** in or after an agent session. Git hooks add an `Entire-Checkpoint: <id>` trailer to the commit message; the metadata is stored off-branch. "Entire never adds commits to your branch." https://docs.entire.com/guides/checkpoints/capture-checkpoints.md , https://github.com/entireio/cli
- [F] Two backends (https://docs.entire.com/guides/checkpoints/checkpoint-storage.md):
  - `git-refs` (default since 0.10.0): one ref per checkpoint, `refs/entire/checkpoints/<shard>/<id>`, shard = last two characters, id = 26-char ULID. Reason given: concurrent agents do not compete for one branch.
  - `git-branch` (legacy, the launch design): one orphan branch `entire/checkpoints/v1`, path `<first 2 chars>/<rest>/`, 12-char hex id. Described at launch as an "append-only audit log" (https://entire.com/blog/hello-entire-world).
- [F] Files per checkpoint: `prompt.txt`, `full.jsonl`, `transcript.jsonl`, `metadata.json`, `checkpoint.json`, optional `assets/`. Metadata lists touched paths, not contents. https://docs.entire.com/security.md
- [F] Contents: linked commit, session(s), prompts, transcript, tool activity, changed files, token usage, line attribution agent vs human (`entire blame`). Cardinality session:checkpoint is many-to-many. https://docs.entire.com/guides/sessions/overview.md
- [F] Push: pre-push hook pushes checkpoint refs with the code; can go to a separate private repository (`--checkpoint-remote`) or be skipped (`--skip-push-sessions`). https://github.com/entireio/cli
- [F] Redaction: eight layers at write time (entropy, Betterleaks/goredact patterns, provider prefixes, credential URIs, connection strings, user regex, named credential values, optional PII), optional ninth at push. **Not redacted**: images, raw agent session files, shadow-branch snapshots. "If your repository is public, so are [the checkpoints]." https://docs.entire.com/security.md
- [F] Telemetry: opt-in, PostHog EU. https://docs.entire.com/security.md

### 3.3 Between commits: shadow branches (state is changing)

- [F] Shadow branches `entire/<commit>-<worktree>` hold "raw, unredacted snapshots of your working tree"; local only, never pushed by Entire. https://docs.entire.com/security.md
- [F] Agent Integration Protocol lifecycle says TurnStart "creates a git checkpoint of the current state" and TurnEnd "stores a checkpoint in git history". https://docs.entire.com/agents/agent-integration-protocol/lifecycle.md
- [F] But the repository's own agent instructions say: "Turn ends write session state only; checkpoints are metadata refs written at commit, never working-branch commits", manual-commit is the only strategy, and there is "no ... worktree restore path". https://raw.githubusercontent.com/entireio/cli/main/CLAUDE.md
- [F] v0.11.5 release notes: branches left by older versions are not removed automatically; a downgrade discards pending (uncommitted) agent work. https://newreleases.io/project/github/entireio/cli/release/v0.11.5
- [?] These sources conflict on whether per-turn working-tree snapshots are still written. [I] Reading: Entire started with per-turn shadow-branch snapshots (to support rewind) and has moved away from them toward "session state between commits, durable metadata only at commit".

### 3.4 Rewind

- [F] `entire rewind` / `entire checkpoint rewind` are deprecated: hidden from help since v0.7.6 with the advice to "use your agent's native rollback flow"; a v0.10.0 release-notes mirror lists them as removed, while a docs page still says deprecated. https://newreleases.io/project/github/entireio/cli/release/v0.10.0 , https://docs.entire.io/cli-reference/checkpoint.md (search snippet; not opened directly)
- [I] Lesson: a third-party file-rewind next to the harness's own rewind was not worth keeping. Entire gave the job back to the harness.

### 3.5 Resume

- [F] `entire session resume [BRANCH] [--force]`: finds the session ID from checkpoint-linked commits on the branch, **checks out the branch, restores the session log if needed, asks whether to start the agent**. If newer commits lack checkpoints it can reset Git to the last commit with a checkpoint (prompt, or `--force`). https://docs.entire.com/guides/sessions/resume-sessions.md
- [F] "Log resume is distinct from restoring worktree files." https://raw.githubusercontent.com/entireio/cli/main/CLAUDE.md
- [I] So resume = branch at a commit + native transcript written back into the harness's own session store. **Uncommitted changes are not carried.** Resume granularity is the commit.
- [F] Resume support by agent: yes for Claude Code, Codex, Copilot CLI, Factory Droid, OpenCode, Pi, Antigravity; **no for Cursor**. https://docs.entire.com/agents/overview.md

### 3.6 Harness support and hooks

- [F] Matrix (https://docs.entire.com/agents/overview.md): Claude Code (native hooks, full transcript, tokens, all subagents, resume, import), Codex, Copilot CLI (subagents partial: stop event without start), Cursor (no resume), Factory Droid, Antigravity CLI — native hooks; OpenCode — plugin; Pi — extension. Repo has `.claude`, `.codex`, `.cursor`, `.gemini`, `.opencode`, `.pi/extensions/entire` directories (https://github.com/entireio/cli).
- [F] Agent Integration Protocol: any executable named `entire-agent-<name>` on `$PATH` is an external agent. Normalised events: SessionStart, TurnStart, TurnEnd, Compaction, SessionEnd, SubagentStart, SubagentEnd. Subcommands include `parse-hook`, `get-session-id`, `read-session`, `write-session`, `read-transcript`, `chunk-transcript`, `extract-modified-files`, `calculate-tokens`. Examples at github.com/entireio/external-agents. https://docs.entire.com/agents/overview.md , https://docs.entire.com/agents/agent-integration-protocol/lifecycle.md
- [I] OMP (oh-my-pi) is not in the list; Pi is. An OMP adapter would go through the protocol or the Pi extension.

### 3.7 Platform layers

- [F] **Trails**: replacement for the PR. Holds intent, changes (one per linked branch), sessions, review findings; can span several repositories; can exist before any branch. Review agents run in cloud sandboxes on push and give score + rationale; gates per repo. In GitHub mirrors each change still uses a GitHub PR for CI and merge. https://docs.entire.com/guides/trails/overview.md
- [F] **entire-graph**: CLI plugin, code map of symbols and relations for the agent; claims up to 71% token saving. https://docs.entire.com/guides/graph/overview.md
- [F] **entire-brain** (v0.5.1): memory layer from sessions, checkpoints, docs, graph and Git history; local by default; `entire brain mcp` and the HTTP listener were removed in this version. https://docs.entire.com/guides/brain/overview.md
- [F] **Search**: `entire search`, hybrid semantic + keyword over checkpoints, commits, sessions. https://github.com/entireio/cli
- [I] "Semantic reasoning layer / context graph" from the launch post maps today to graph + brain + search plugins. They are separate plugins at 0.x versions with features being removed between releases; not a stable base.
- [?] Licence of the graph and brain plugins was not checked.

---

## 4. Side-by-side

| | DeltaDB / Delta | Entire |
|---|---|---|
| Unit | delta (operation), incl. messages and comments | checkpoint per commit |
| Finest restore point | any message in a thread (files follow) | commit (per-turn rewind deprecated) |
| Uncommitted changes move across machines | Yes (staged, unstaged, untracked; not ignored) | No |
| Store | Zed sync server + local replicas (CRDT) | Git refs in your own remote |
| Conversation-to-code link | same history; anchors at character level | commit trailer `Entire-Checkpoint` + per-line attribution |
| Resume in another place | replay thread snapshot (about 100k tokens) into a fresh session | restore native session log + checkout branch |
| Multiplayer | live, core feature | none live; shared history and Trails |
| Open source | plugin AGPL-3.0; DB and app closed today | CLI MIT; platform closed |
| Self-host | no | data yes (your Git); platform no |
| Harnesses | own agent, Claude Code, ACP agents; Pi soon | 8 agents + protocol |

---

## 5. Lessons for sand (all [I] unless a source is given)

### (a) Workspace checkpoint finer than a commit, restorable in another sandbox

1. Scope rule to copy from Delta: checkpoint = **tracked changes + staged + unstaged + untracked non-ignored files; never ignored files, never local-only branches** (https://delta.dev/cli). Ignored state (node_modules, `.env`) is rebuilt by a setup script in the target (`.agents/setup` pattern, https://delta.dev/docs/agents/cloud-runners). State this limit in the UI, as Delta does.
2. Practical format for sand without a CRDT: a **snapshot commit on a hidden ref**, not a branch. Build a tree from the working directory with a temporary index (`GIT_INDEX_FILE`, `git add -A`, `git write-tree`, `git commit-tree` with parent = HEAD) and push to `refs/sand/checkpoints/<session>/<seq>`. Keep the index state (staged vs unstaged) as a second tree or drop the distinction on restore. This is Entire's refs layout (`refs/entire/checkpoints/<shard>/<id>`, https://docs.entire.com/guides/checkpoints/checkpoint-storage.md) applied to file state instead of metadata.
3. One ref per checkpoint, ULID ids. Entire moved from one shared branch to per-checkpoint refs because concurrent agents fought over the branch (same source). Sand's current "Git branch" checkpoint has the same weakness once there are several sessions per repo.
4. Take checkpoints at **turn end and before pause**, not per tool call. Delta gets per-operation only because it owns the editor buffer. Entire's history shows per-turn shadow snapshots are costly to maintain as a third party.
5. Identify a state as **base commit + ordered checkpoint id** (analogue of Delta's "commit plus set of delta IDs", https://zed.dev/blog/agentic-xanadu). Store that pair in the control plane event log.
6. Compute is disposable, state is on the server: Delta's runner clones from the server and can be deleted at any time. Sand's "move = pause and resume" matches this. A post-setup image snapshot is an optimisation only.

### (b) Linking transcript events to code states

1. Minimum: each `turn.completed` event in the control plane log carries `{base_commit, checkpoint_ref, tree_sha}`. Then "which prompt caused which change" = diff of two adjacent checkpoint trees. No CRDT needed.
2. Commit level: add a trailer (`Sand-Session: <id>`, `Sand-Checkpoint: <ulid>`) through a `prepare-commit-msg` hook, the Entire pattern. It survives in normal Git and gives a link from any commit back to the session in the web UI. Note the trailer is public once pushed and a ULID leaks time (https://docs.entire.com/security.md).
3. Line level attribution (agent vs human) can be derived later from checkpoint diffs; do not design for it now. Delta's character-level anchors need the CRDT and are out of reach.
4. Keep the transcript in the control plane, not in the repo. Entire puts transcripts in Git, which makes them as public as the repo and needs nine redaction layers that still miss images and raw files. Sand's rule "transcript outside the sandbox" avoids this class.

### (c) Multiplayer-ready session and event store

1. Delta's key model choice: **messages, comments and file changes are entries in one causally ordered log, each with actor id and actor kind (human or agent)**. For sand: one append-only log per session, every event has `actor_id`, `actor_kind`, server sequence number, and optional `parent`/`causes` id.
2. Sand does not need a CRDT for the conversation: the control plane is a central sequencer, so a total order per session is free. A CRDT is needed only for concurrent editing of the same files by several live writers, which sand does not plan.
3. Permissions are per turn and per user: in Delta the runner choice "applies only to your own turns" and git acts as the user who steers (https://delta.dev/docs/agents/cloud-runners). With Entra agent identity fixed per sandbox, sand must decide and record which human a turn is attributed to.
4. Threads private by default; share is an explicit event; sharing scope in Delta's CLI is the whole organisation, which surprised the docs enough to need a warning (https://delta.dev/cli). Make sand's share scope explicit (named people or project).
5. Subthreads and forks as first-class: fork = new session with parent pointer + copy of the checkpoint. Delta's review subthread is exactly this (https://zed.dev/blog/delta-public-beta).
6. The thread view is a projection of the log, not a stored document (https://zed.dev/blog/agentic-xanadu). Keep sand's transcript as a derived view over events.
7. Join/resume across harnesses: Delta loads only the newest ~100k tokens and leaves a pointer to older history. Sand needs the same cap and must say so. Decide per harness between Delta's "replay as context" (harness-agnostic, loses native state) and Entire's "restore the native session file" (exact, per-harness code, Cursor not possible).
8. Projects with many repos: a Delta thread has several worktrees; an Entire Trail spans several repositories with one "change" per branch. Model a session checkpoint as a **set** of per-repo `{repo, base_commit, checkpoint_ref}` from the start.

### (d) Reuse candidates and risk

| Component | Use | Licence | Risk |
|---|---|---|---|
| Entire CLI in the sandbox image | Commit-level provenance and native transcript capture for Claude Code, Copilot CLI, Pi, Cursor with no sand code | MIT | 0.x, storage backend and commands changed within months (rewind removed, backend switched, brain MCP removed). Pushes transcripts to the Git remote by default: set `--skip-push-sessions` or a checkpoint remote, or it conflicts with "no transcript in the repo". No help for uncommitted state. Cursor has no resume. Low lock-in because data is plain Git refs. |
| Entire Agent Integration Protocol | Reference for a normalised hook event set (SessionStart, TurnStart, TurnEnd, Compaction, SubagentStart/End, SessionEnd) and for how to read each harness's transcript | MIT (CLI); examples repo licence not checked | Good as a design reference even if not run. |
| delta-claude plugin | Reference for which Claude Code hooks are enough to mirror a session and checkout | AGPL-3.0-only | Do not copy code into sand. Reading for design is fine; ask legal if in doubt. |
| DeltaDB / Delta | None as a component | closed, SaaS only, Zed account | Not compatible with company constraints (no personal logins, Entra, data location). Revisit if Zed open-sources DeltaDB as promised in 2025. |
| diamond-types | CRDT library DeltaDB is "loosely based on" | not checked here | Only if sand ever needs live co-editing. |

### (e) What to avoid

1. Building an operation-level CRDT store. Zed has worked on it since 2025 with a team that already owned a CRDT editor.
2. A single shared checkpoint branch for all sessions (Entire dropped it).
3. An own file-rewind that competes with the harness rewind (Entire dropped it). Offer "restore session to checkpoint N in a new sandbox" instead, which is the same operation as move.
4. Transcripts and raw working-tree snapshots in the user-visible Git remote (Entire's shadow branches are unredacted).
5. Promising that a move carries everything. Both products exclude ignored files and local services; Delta also excludes local branches and compacted history.
6. Coupling the thread to one compute. Delta deletes and reprovisions runners freely; Claude Agent turns cannot run on Cloud Runners yet, which shows the cost of a harness that keeps its own state on the machine.
7. Asking a prompt at commit time ("Link this commit to session context?", https://docs.entire.com/guides/checkpoints/capture-checkpoints.md). In a sandbox it must be non-interactive.

---

## 6. Related prior art (short; items marked * are from my knowledge, not re-fetched in this pass)

- *Jujutsu (jj): the working copy is itself a commit, snapshotted on every command; the operation log allows `jj op restore` to any earlier repo state; `jj workspace` gives several working copies on one repo. Closest open-source fit for "checkpoint finer than a commit". https://jj-vcs.github.io/jj/latest/
- *Git snapshot without touching the branch: `git stash create` / temporary index + `git commit-tree`, stored on a custom ref. This is what Entire's shadow branches and most harness checkpoints do.
- *Claude Code checkpoints / rewind: file state saved before each edit by the edit tools, per user prompt; local to the machine; does not track changes made by shell commands. https://code.claude.com/docs/en/checkpointing
- *Cursor checkpoints: local snapshots of the agent's edits per request, kept apart from Git, restore from the chat. https://cursor.com/docs
- *Warp handoff: local-to-cloud agent handoff that forks the conversation and applies the uncommitted diff as a patch in the cloud environment (as named in the task; not verified here). https://docs.warp.dev/
- *Sculptor (Imbue): each agent runs in its own container with a copy of the repo; "pairing mode" syncs the agent's state into the local checkout; container snapshots allow fork. https://imbue.com/sculptor/
- Azure Container Apps Sandboxes (preview): suspend/resume with snapshot of memory + disk ("memory mode") or disk only; snapshot can clone a sandbox. Preview sandboxes may not be compatible with later releases. https://learn.microsoft.com/en-us/azure/container-apps/sandboxes-overview . [I] Useful for fast pause/resume on the same backend; cannot serve the local-Docker-to-cloud move, so the Git-ref checkpoint stays the portable format.
- *CRIU: process-level checkpoint/restore for Linux containers (Docker experimental `docker checkpoint`, Podman); needs same kernel features and image on both sides; not portable across backends. https://criu.org/
- Delta Cloud Runners: runner image snapshot after the setup script; state comes from the server, not from the snapshot. https://delta.dev/docs/agents/cloud-runners

## 7. Open points

- DeltaDB licence and any self-host plan: ask Zed or watch https://delta.dev/roadmap.
- Entire: exact current behaviour between commits (shadow branches vs session state only) — read `docs/` in https://github.com/entireio/cli at the pinned version before any use.
- Entire: where `session resume` writes the transcript for each harness, and whether it fetches checkpoint refs on a fresh clone (not documented on the pages read).
- Licence of entire-graph, entire-brain, external-agents.
- HN threads were read only through summaries; primary thread: https://hn.svelte.dev/item/49187256.
