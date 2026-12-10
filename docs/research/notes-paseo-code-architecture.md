# Paseo source code and architecture (fork / upstream / concepts decision for sand)

Read state: repository `github.com/getpaseo/paseo` (verified: `package.json` `repository.url` and `homepage: https://paseo.sh`), shallow clone of `main` at commit `0a856ab7fc567a16752a52e812812796ffe16980`, commit date 2026-11-25T09:58:26+07:00, version 0.17.4. Nothing from the repository was installed, built or run. All file links below are pinned to that commit; base for links: `https://github.com/getpaseo/paseo/blob/0a856ab/`.

Convention: "Cited Findings" are facts read from files or the GitHub API. "Inferences" are my own conclusions. Size estimates (small / medium / large) are inferences.

---

## 1. License, CLA, open-core split, trademark

### Takeaway
Paseo is Apache-2.0 (one copyright holder, no CLA file, no open-core split in this repo). An internal fork served to employees has no source-disclosure duty; the duties are notice/attribution on redistribution, and the license gives no right to the "Paseo" name.

### Cited Findings
- `LICENSE` starts with "Copyright (c) 2025-present Mohamed Boudra", then: third-party components keep their own licenses; "Except for those third-party components, Paseo is licensed under the Apache License, Version 2.0". — [LICENSE](https://github.com/getpaseo/paseo/blob/0a856ab/LICENSE)
- Root manifest: `"license": "Apache-2.0"`, author Mohamed Boudra; `@getpaseo/server` also `Apache-2.0`. — [package.json](https://github.com/getpaseo/paseo/blob/0a856ab/package.json), [packages/server/package.json](https://github.com/getpaseo/paseo/blob/0a856ab/packages/server/package.json)
- A file search for `LICENSE|NOTICE|CLA|TRADEMARK` in the tree finds only the root `LICENSE` (and `CLAUDE.md`). No CLA, no NOTICE file, no trademark policy file. — [repository tree](https://github.com/getpaseo/paseo/tree/0a856ab7fc567a16752a52e812812796ffe16980)
- `CONTRIBUTING.md` has no CLA or DCO requirement. — [CONTRIBUTING.md](https://github.com/getpaseo/paseo/blob/0a856ab/CONTRIBUTING.md)
- Product doc: "Open source: Paseo is Apache-2.0 licensed. You can inspect it, modify it, and build on it." and "No Paseo telemetry, tracking, or forced account." — [docs/product.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/product.md)
- Other organization repositories (GitHub API, 2026-11-24): `paseo-relay` Apache-2.0 ("distributed, protocol-compatible relay"), `hub` Apache-2.0 ("Self-hosted automation for Paseo daemons"), `plugins` MIT. GitHub reports the main repo license as `NOASSERTION` because of the preamble in `LICENSE`. — [GitHub API org repos](https://api.github.com/orgs/getpaseo/repos)
- Commercial side: a hosted "Paseo Hub" has Free and Pro plans (seats, team invitations, billing); the docs state "Hosted Hub runs the same open-source software as a self-hosted Hub" and a self-hosted Hub "has no plans or billing". — [public-docs/hub/hosted.md](https://github.com/getpaseo/paseo/blob/0a856ab/public-docs/hub/hosted.md)
- `docs/hub.md`: "The consumer implementation lives in Paseo Cloud. Cloud owns its copy of the Hub wire schemas and has no Paseo runtime or build dependency." — [docs/hub.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/hub.md)

### Inferences
- Apache-2.0 is not network-copyleft. Serving a modified fork to employees over a network creates no duty to publish source. If we redistribute binaries or source (for example a desktop build installed on employee machines, a container image), Apache-2.0 section 4 applies: include the license, keep copyright/attribution notices, mark modified files. Section 3 gives a patent grant that ends if we start patent litigation. Section 6 gives no trademark rights: a fork should be renamed and re-branded (app name, icons, bundle id, `app.paseo.sh` links, default relay endpoint). This is not legal advice; legal review is needed.
- There is no open-core split inside this repository. The commercial product is the hosted Hub and hosted relay service; both server codes are Apache-2.0 in separate repositories.
- One person holds the copyright and there is no CLA, so a later relicense of new versions is possible for the owner's own code but contributed code stays Apache-2.0. The version we fork stays Apache-2.0.

### Gaps
- I did not read the `getpaseo/hub` repository source; "Paseo Cloud" may contain closed parts (billing). Not verified.
- No trademark registration search was done.

---

## 2. Repository layout, languages, frameworks, size, tests

### Takeaway
An npm-workspaces TypeScript monorepo: Node.js daemon (Express + `ws`), one Expo / React Native app that also builds for web and is wrapped by Electron for desktop, a Commander CLI, a protocol package (Zod), a client SDK, and a plugin SDK. It is very large (about 0.75 M non-test lines) and releases almost every day.

### Cited Findings
- Workspaces: `plugins`, `packages/expo-two-way-audio`, `react-native-enriched-markdown`, `highlight`, `plugin`, `protocol`, `client`, `server`, `app`, `relay`, `website`, `desktop`, `cli`. Lint/format: `oxlint`, `oxfmt`; `knip`; `lefthook`; Nix flake; `electron` 44.2.0, `electron-builder`. — [package.json](https://github.com/getpaseo/paseo/blob/0a856ab/package.json)
- App stack: `expo ~57`, `expo-router ~57`, `react 19.2.3`, `react-native 0.86.3`, `react-native-web ~0.21`, `react-native-unistyles`, `zustand`, `@tanstack/react-query`; tests `vitest`, `@playwright/test`. — [packages/app/package.json](https://github.com/getpaseo/paseo/blob/0a856ab/packages/app/package.json)
- Server stack: `express ^4`, `ws`, `zod ^4`, `node-pty`, `@anthropic-ai/claude-agent-sdk 0.3.326`, `@agentclientprotocol/sdk ^0.17.1`; runtime is Node.js ("Daemon (Node.js)"). — [packages/server/package.json](https://github.com/getpaseo/paseo/blob/0a856ab/packages/server/package.json), [docs/architecture.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/architecture.md)
- Roles: `packages/server` daemon; `packages/protocol` wire schemas; `packages/client` daemon client + `PaseoClient` SDK facade; `packages/app` Expo client for iOS, Android, web and the shared desktop UI; `packages/cli` Commander CLI; `packages/relay` relay transport + E2EE (the Cloudflare relay in the monorepo is "legacy code and is not deployed"; production relay is the Elixir `getpaseo/paseo-relay`); `packages/desktop` Electron wrapper; `packages/website` TanStack Router + Cloudflare Workers. — [docs/architecture.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/architecture.md)
- Line counts (my count over `git ls-files`, extensions ts/tsx/js/mjs/rs/swift/kt, test files = `*.test|spec|e2e.*`; approximate): app 362,493 source lines + 1,044 test files (229,149 lines); server 226,676 + 683 test files (351,229 lines); protocol 17,560 + 72 test files; client 14,001 + 12; cli 17,292 + 102; desktop 20,637 + 65; plugin 8,090 + 14; relay about 2,948; website 20,679 + 30; react-native-enriched-markdown 49,304 (vendored native module); highlight 3,103. — [repository tree](https://github.com/getpaseo/paseo/tree/0a856ab7fc567a16752a52e812812796ffe16980)
- Biggest single files: `packages/protocol/src/messages.ts` 8,565 lines; `packages/server/src/server/session.ts` 9,794; `agent/agent-manager.ts` 6,735; `websocket-server.ts` 3,485; `packages/app/src/runtime/host-runtime.ts` over 3,290. — [messages.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/protocol/src/messages.ts), [session.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/server/src/server/session.ts)
- Release cadence: `CHANGELOG.md` has 148 version headings; 0.15.0 on 2026-11-03, 0.16.0 on 2026-11-16, 0.17.1 on 2026-11-21, 0.17.4 on 2026-11-23. — [CHANGELOG.md](https://github.com/getpaseo/paseo/blob/0a856ab/CHANGELOG.md)
- Repo metadata (GitHub API, 2026-11-24): created 2025-10-13, 25,113 stars, 3,115 forks, 2,210 open issues+PRs, discussions enabled. — [GitHub API repo](https://api.github.com/repos/getpaseo/paseo)

### Inferences
- A fork must carry about 590 k lines of app + server TypeScript with an upstream that moves several releases per week. Staying in sync with upstream is the main cost of a fork, more than the first change.
- Runtime is Node, not Bun; `node-pty` (native) and Electron make a Bun port of the daemon unlikely to be cheap. sand's control plane (Bun) would talk to it over the network, not embed it.

### Gaps
- No coverage percentage is published in the repo; I only counted test files. Test code is larger than source code in the server package.

---

## 3. Architecture: daemon vs clients, connection, state, users/auth

### Takeaway
One daemon per machine, single operator by design: every admitted connection is the principal `"owner"` with all permissions. Clients connect by WebSocket (direct, E2EE relay, or SSH tunnel). State is JSON files under `$PASEO_HOME`; there is no database on the daemon and no user/tenant/role model in the daemon. A permission vocabulary and a "principal -> grants" design exist, used today for Hub and host-link service principals.

### Cited Findings
- "Paseo is a client-server system for monitoring and controlling local AI coding agents. The daemon runs on your machine ... Your code never leaves your machine. Paseo is local-first." Deployment models: local daemon on `127.0.0.1:6767`; managed desktop; remote + relay. — [docs/architecture.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/architecture.md)
- Admission code: with no password hash configured, any connection gets `{ principalId: "owner", permissions: OWNER_PERMISSIONS }`; with a password, a correct password or the local credential file gives the same `"owner"` principal. There is no other human principal. — [packages/server/src/server/session-admission-auth.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/server/src/server/session-admission-auth.ts)
- Password: one shared secret, `daemon.auth.password` (bcrypt) or `PASEO_PASSWORD`; sent in WS `hello`. "Connected clients are trusted operators of the daemon user. ... a preview request may read any regular file the daemon process can read." "With no password configured, anything that can reach the daemon socket can control the daemon." — [SECURITY.md](https://github.com/getpaseo/paseo/blob/0a856ab/SECURITY.md)
- Permission list in the protocol: `daemon.read`, `daemon.manage`, `tunnel.manage`, `access.manage`, `workspace.read`, `workspace.write`, `workspace.manage`, `automation.manage`, `hub.execute`. — [packages/protocol/src/messages.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/protocol/src/messages.ts) (line 153)
- Permission design doc: "principal -> grants"; "Owner, operator, and viewer are UI presets expanded into explicit permissions"; "Permissions are daemon-wide today. Future grants may select workspaces or agents"; "the daemon does not interpret accounts, organizations, or roles"; "File preview currently accepts any daemon-readable regular file, so it must gain resource enforcement before workspace-specific access ships." — [docs/permissions.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/permissions.md)
- Authorization module is 2 files: `SessionAuthorization` checks a permission set per inbound/outbound message type. — [packages/server/src/server/authorization/index.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/server/src/server/authorization/index.ts)
- Relay: daemon connects outbound; Noise NK (`Noise_NK_25519_ChaChaPoly_SHA256`) keyed to the daemon static key, legacy NaCl box fallback; pairing by QR / link that carries the daemon public key in the URL fragment; relay is off until pairing consent. — [SECURITY.md](https://github.com/getpaseo/paseo/blob/0a856ab/SECURITY.md)
- Storage: "Paseo uses file-based JSON persistence instead of a traditional database"; `$PASEO_HOME` (default `~/.paseo`) holds `config.json`, `server-id`, `daemon-keypair.json`, `agents/{sanitized-cwd}/{agentId}.json`, `projects/projects.json`, `projects/workspaces.json`, `schedules/`, `plugins/`, `push-tokens.json`. Timeline rows are runtime memory; "provider history is the durable transcript authority". — [docs/data-model.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/data-model.md), [docs/architecture.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/architecture.md)
- Client-side storage: saved hosts in AsyncStorage key `@paseo:daemon-registry` (includes passwords); a replica cache in IndexedDB (web/Electron) or expo-sqlite (native) keyed `(serverId, kind, id)`. — [docs/data-model.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/data-model.md)
- Multiple clients: "multiple clients can use the same daemon"; `AgentManager` "broadcasts updates to all subscribers". — [docs/product.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/product.md), [docs/architecture.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/architecture.md)
- The daemon can serve the web app from its own HTTP origin (`features.webUi.enabled`, `PASEO_WEB_UI_ENABLED=true`); the page connects back to the same origin. Official Docker image `ghcr.io/getpaseo/paseo` runs daemon + web UI on `0.0.0.0:6767` and does not bundle agent CLIs. — [public-docs/web-ui.md](https://github.com/getpaseo/paseo/blob/0a856ab/public-docs/web-ui.md), [public-docs/docker.md](https://github.com/getpaseo/paseo/blob/0a856ab/public-docs/docker.md)
- Hub (separate product): organizations, members, seats, triggers from GitHub/Slack/Discord/Linear/schedules; daemon enrolls outbound; Hub is a service principal with `hub.execute`; "Hub user and role identifiers remain opaque external subjects". — [docs/hub.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/hub.md), [public-docs/hub/concepts.md](https://github.com/getpaseo/paseo/blob/0a856ab/public-docs/hub/concepts.md)

### Inferences
- The daemon is single-tenant by design and by code. "Many users" in the Paseo world means "many daemons", with organizations only in the Hub.
- Users, Entra, roles would have to live outside the daemon (our control plane or a reverse proxy) unless we do a deep fork.

### Gaps
- I did not read `websocket-server.ts` in full; principal handling for Hub and routed links was read only by search hits.

---

## 4. Agents: provider interface, adding a harness, remote agent host

### Takeaway
There is a clear provider interface (`AgentClient` / `AgentSession`) and a plugin provider contract. Claude Code, Codex, Copilot (ACP), OpenCode, Cursor (ACP), Pi and OMP are already supported, so harness coverage for sand is close to complete. Making the "agent host" a remote sandbox inside one daemon is not supported by the design: files, git, terminals and worktrees all assume the daemon's own filesystem.

### Cited Findings
- `AgentClient` (`createSession`, `resumeSession`, `fetchCatalog`, `isAvailable`, optional `importSession`, `listImportableSessions`, `archiveNativeSession`, `shutdown`) and `AgentSession` (`run`, `startTurn`, `steerActiveTurn?`, `subscribe`, `streamHistory`, `setMode`, `respondToPermission`, `describePersistence`, `interrupt`, `close`, ...). — [packages/server/src/server/agent/agent-sdk-types.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/server/src/server/agent/agent-sdk-types.ts) (lines 725-967)
- Built-in user-facing providers: "Claude Code, Codex, Copilot, OpenCode, Pi, and OMP"; table: Claude wraps the Anthropic Agent SDK, Codex the Codex app server, Copilot and Cursor via ACP, generic ACP wrapper, Pi a local RPC process. Built-in provider IDs: `claude`, `codex`, `copilot`, `opencode`, `pi`, `omp`. — [docs/architecture.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/architecture.md), [docs/data-model.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/data-model.md)
- Provider directory contains `claude/`, `codex/`, `opencode/`, `pi/`, `omp/`, `acp-agent.ts`, `copilot-acp-agent.ts`, `cursor-acp-agent.ts`, `generic-acp-agent.ts`, `kimi-`, `kiro-`, `trae-acp-agent.ts`. The OMP adapter alone is about 2,734 lines in `omp/agent.ts` plus about 25 helper files; Pi `pi/agent.ts` is 2,987 lines. — [packages/server/src/server/agent/providers](https://github.com/getpaseo/paseo/tree/0a856ab7fc567a16752a52e812812796ffe16980/packages/server/src/server/agent/providers)
- New providers: "Add new providers through the plugin SDK." A plugin registers a `ProviderRegistration` with `connect(request)` returning a `ProviderConnection { send(input), onEvent(listener), close() }`; for ACP agents use `runAcpProvider()`. Custom provider IDs in `config.json` can `extends` a built-in or `"acp"` with their own `command` and `env`. — [docs/providers.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/providers.md), [public-docs/plugins/providers.md](https://github.com/getpaseo/paseo/blob/0a856ab/public-docs/plugins/providers.md), [packages/plugin/src/server/provider.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/plugin/src/server/provider.ts)
- Credentials: "Paseo wraps agent CLIs ... but does not manage their authentication. Each agent provider handles its own credentials. Paseo never stores or transmits provider API keys. Agents run in your user context with your existing credentials." — [SECURITY.md](https://github.com/getpaseo/paseo/blob/0a856ab/SECURITY.md)
- Local-filesystem coupling: terminals are PTYs in a detached terminal worker on the daemon host; git and forge data come from a "daemon-level, directory-keyed store" with file watchers; workspace `cwd` is "the exact execution directory" on the daemon; worktrees are created under `$PASEO_HOME/worktrees`. — [docs/architecture.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/architecture.md), [docs/data-model.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/data-model.md)
- A user discussion asks for "plugin-backed remote workspaces should reuse native project and file UI" (#4546, 1 upvote, 0 comments). — [Discussion 4546](https://github.com/getpaseo/paseo/discussions/4546)

### Inferences
- Adding a harness: small to medium as a plugin (ACP agent: small; custom protocol: medium, compare the size of the built-in OMP/Pi adapters). For sand's list (Claude Code, OMP/pi, Copilot CLI, Cursor CLI) nothing needs to be added.
- Remote sandbox as the execution place behind one central daemon: large. A plugin `ProviderConnection` could proxy the chat stream to an agent in a sandbox (medium), but the file explorer, diff, git status, terminals and worktree features would show the daemon host, not the sandbox. A real remote-workspace abstraction touches the largest server modules.
- The fitting model is the opposite one: one daemon inside each sandbox (see section 10). Then all of the local-filesystem assumptions are correct.

### Gaps
- I did not verify how complete the Copilot CLI and Cursor CLI ACP adapters are in practice.

---

## 5. Data model in code

### Takeaway
Hierarchy: Host (client profile of one daemon, `serverId`) -> Project (one root path on one daemon) -> Workspace (one `cwd`) -> Agent session / Terminal. A project is host-local and tied to one root directory; the same repository on several hosts is grouped only by an opaque `projectKey`. There is no object that owns many repositories or many hosts.

### Cited Findings
- Project record (`$PASEO_HOME/projects/projects.json`): `projectId` (`prj_<16 hex>`, host-local), `projectKey` (opaque cross-host grouping key; "today's producer prefers a normalized Git remote and otherwise uses the local project root"), `rootPath`, `kind: "git" | "non_git"`, `displayName`, `customName`, `archivedAt`. — [docs/data-model.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/data-model.md)
- Workspace record (`workspaces.json`): `workspaceId` (`wks_<hex>`, opaque), `projectId` FK, `cwd`, `kind: "local_checkout" | "worktree" | "directory"`, `branch`, `worktreeRoot`, `mainRepoRoot`, `baseBranch`, `isPaseoOwnedWorktree`, `labels`, `metadata` (plugin-owned), `pinnedAt`. Glossary: "Workspace — One concrete `cwd` on one daemon, with git state; belongs to exactly one project." — [docs/data-model.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/data-model.md), [docs/glossary.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/glossary.md)
- Agent record (`agents/{sanitized-cwd}/{agentId}.json`): `id` (UUID), `provider`, `cwd`, `workspaceId`, `title`, `labels`, `metadata` (plugin-owned), `lastStatus` (`initializing|idle|running|error|closed`), `config` (`SerializableConfig`), `runtimeInfo`, `persistence` (`PersistenceHandle { provider, sessionId, nativeHandle, metadata }`), `archivedAt`. Wire type `AgentSnapshotPayload`. — [docs/data-model.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/data-model.md)
- "Agent session — One running instance of an agent inside a workspace (one provider, one model, one cwd, one timeline)." "Session" also means the per-client connection (`Session` in `session.ts`). Terminals are runtime-only, carry a `workspaceId`. — [docs/glossary.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/glossary.md)
- Client types: `HostProfile { serverId, password?, label, appearance, connections: HostConnection[], preferredConnectionId }`; `HostConnection = RoutedHostConnection | DirectTcpHostConnection | DirectSocketHostConnection | DirectPipeHostConnection | RemoteSshHostConnection | RelayHostConnection`. "Project host entry — One row in a project for a single (project, daemon) pair" (`ProjectHostEntry`, `packages/app/src/utils/projects.ts`). — [packages/app/src/types/host-connection.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/app/src/types/host-connection.ts), [docs/glossary.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/glossary.md)
- App routes: `/h/[serverId]/workspace/[workspaceId]`, `/h/[serverId]/agent/[agentId]`. — [docs/architecture.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/architecture.md)
- Timeline items: `user_message { text, messageId?, clientMessageId? }`, `assistant_message`, `reasoning`, tool call, `todo`, `error`, `notification`, compaction, plugin item. `user_message` has no author/user field. — [packages/protocol/src/agent-types.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/protocol/src/agent-types.ts) (line 411)
- Multi-repository: open discussion "Multi-repository workspaces as a first-class model for agentic development" (#3254, 9 upvotes, 3 comments); #6530 mentions problems "in a multi-repo workspace"; #4175 "Linking workspaces". — [Discussion 3254](https://github.com/getpaseo/paseo/discussions/3254), [Discussion 6530](https://github.com/getpaseo/paseo/discussions/6530)

### Inferences
- One workspace can only "hold" several repositories as a plain parent directory (`kind: "directory"`, non-git) with repos checked out below it; git status, diff, PR and worktree features then do not work per repo. A project cannot own more than one root.
- The app already merges the same logical project across hosts (via `projectKey`) and shows a host badge per workspace row. This is the nearest thing to "one project, many sandboxes": one repo, many daemons. sand's "project owns many repos and many sandboxes" has no counterpart.
- Plugin-owned `metadata` on agents, workspaces and hosts gives a place to store sand IDs (sandbox id, sand project id, sand session id) without a fork.

### Gaps
- I did not find whether a client or plugin can set `projectKey` directly. If not, grouping depends on git remote.

---

## 6. Protocol: documented, versioned, stable? "Server-compatible" option

### Takeaway
The protocol is defined in code (Zod schemas), append-only, capability-negotiated, and carefully kept compatible between app and daemon versions. It is not a small published specification; it is about 17.5 k lines of schema plus behavior contracts. Re-implementing the daemon side in sand's control plane is a large effort and not a realistic first step.

### Cited Findings
- "Schemas live in `packages/protocol/src/messages.ts`"; one WebSocket carries JSON text frames plus binary frames for terminals and file transfer; handshake is `hello { clientId, clientType: "mobile"|"browser"|"cli"|"mcp", protocolVersion, capabilities }` answered by `status.server_info { serverId, hostname, version, capabilities, features }`. — [docs/architecture.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/architecture.md)
- Rules: "WebSocket schemas are append-only"; "A schema change must not break parsing in either direction"; features gated by `server_info.features` flags; "No fallback paths"; compat shims tagged `COMPAT(...)` with a removal date. — [docs/protocol-compatibility.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/protocol-compatibility.md)
- New RPC names are dotted with `.request` / `.response` (`docs/rpc-namespacing.md`); older flat names remain. — [docs/rpc-namespacing.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/rpc-namespacing.md)
- Behavior contracts beyond schemas: owned subscriptions, directory sync with per-entity sequences and tombstones, timeline epochs/sequences and paged catch-up, creation journal with idempotency keys, liveness lease, 8 MiB send high-water mark, binary chunking. — [docs/architecture.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/architecture.md), [docs/protocol-compatibility.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/protocol-compatibility.md)
- Public SDK: `@getpaseo/client` with `PaseoClient` / `PaseoApi` over workspaces, agents, terminals, providers, config, hosts; docs under `public-docs/sdk/`. "A separate dashboard, automation service, or client can build on the same agent infrastructure." — [public-docs/sdk/reference.md](https://github.com/getpaseo/paseo/blob/0a856ab/public-docs/sdk/reference.md), [docs/product.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/product.md)
- The Hub is itself an example of a second implementation that keeps "its copy of the Hub wire schemas" and is verified cross-repository by end-to-end tests. — [docs/hub.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/hub.md)

### Inferences
- "Server-compatible sand" (our control plane speaks the daemon protocol so the Paseo app works unchanged): large and fragile. The app expects directory sync, timelines, providers catalog, git/checkout, terminals; the schema changes weekly (append-only, but new required behavior appears behind feature flags). A partial implementation is possible in principle because features are flag-gated, but there is no conformance suite for third-party servers.
- The cheap direction is the other one: sand's control plane as a client of real Paseo daemons through the published SDK (`@getpaseo/client`), and Paseo clients talking to real daemons.
- A thin WebSocket reverse proxy in the control plane (authenticate with Entra, then forward frames to the daemon in the sandbox) keeps the protocol opaque and is small. It fits direct `ws(s)://` connections, not relay E2EE.

### Gaps
- No protocol version history document was found; `protocolVersion` negotiation details were read only from the compatibility doc.

---

## 7. Extension points

### Takeaway
Extension surface is wide and is the maintainer's preferred route: plugins (server + client), the SDK, CLI, MCP tools for agents, `config.json`, `paseo.json` per repo, themes and translations. There is no white-label switch; branding changes need a fork build.

### Cited Findings
- Plugins: server entry (`index.server.ts`: `registerProvider`, hooks named `subject.operation.position`, usage sources, `context.paseo` API including `context.paseo.hosts`) and client entry (`index.client.tsx`: screens, sidebar views, workspace/file panels, composer controls, timeline item renderers, buttons, settings, themes, translations). Examples: `plugin-examples/` has 26 examples including `hosts`, `provider-direct`, `provider-acp-transformer`, `sidebar-views`, `catppuccin` (theme), `worktree-placement`, `agent-tools`, `linear`. Install with `paseo plugin install` from npm or Git. — [plugin-examples](https://github.com/getpaseo/paseo/tree/0a856ab7fc567a16752a52e812812796ffe16980/plugin-examples), [public-docs/plugins/reference.md](https://github.com/getpaseo/paseo/blob/0a856ab/public-docs/plugins/reference.md)
- "Trusted server plugins retain the authority of their runtime; they are not sandboxed". — [docs/connected-hosts.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/connected-hosts.md)
- CLI command groups: `agent`, `daemon` (`start/run/stop/restart/status/reload/config/pair/set-password`), `terminal`, `script`, `schedule`, `heartbeat`, `project`, `workspace`, `permit`, `provider`, `hub`, `host`; global `--host <target>`. — [docs/architecture.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/architecture.md), [public-docs/connectivity.md](https://github.com/getpaseo/paseo/blob/0a856ab/public-docs/connectivity.md)
- MCP: the daemon exposes a tool catalog to agents (workspaces, agents, permissions, automation; `list_hosts`, `create_agent` with `serverId`, ...) natively or through `/mcp/agents`. — [docs/architecture.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/architecture.md), [docs/connected-hosts.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/connected-hosts.md)
- Config: `config.json` (listen, hostnames, trustedProxies, cors, relay, auth, providers, agent profiles, terminal profiles, plugins, features) with env overrides such as `PASEO_PASSWORD`, `PASEO_HOSTNAMES`, `PASEO_WEB_UI_ENABLED`, `PASEO_SERVER_ID`, `PASEO_HOME`, `PASEO_LISTEN`; `paseo.json` per repository for worktree setup and scripts/services. — [docs/data-model.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/data-model.md), [paseo.json](https://github.com/getpaseo/paseo/blob/0a856ab/paseo.json), [packages/server/src/server/server-id.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/server/src/server/server-id.ts)
- Schedules and heartbeats (cron) exist in the daemon; Hub adds event triggers. — [docs/data-model.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/data-model.md), [public-docs/hub/concepts.md](https://github.com/getpaseo/paseo/blob/0a856ab/public-docs/hub/concepts.md)

### Inferences
- Much sand-specific UI (a "sand sandboxes" sidebar view, start/stop/move buttons, a panel that calls the control plane API) can be a client plugin, with no fork. Sign-in screens and the host model cannot.
- White-label: themes by plugin are possible; name, icons, links and store identity need a fork build of `packages/app` / `packages/desktop`.

### Gaps
- I did not check whether client plugins can make authenticated HTTP calls to an outside API (CORS, token storage) on all platforms.

---

## 8. Changes needed for sand, with size estimates

### Takeaway
With "one Paseo daemon inside each sandbox" most needs are met without a fork or with plugins; the hard parts are exactly sand's differentiators: Entra identity, per-user authorization, multi-repo projects and attributed multiplayer. Those are large in the daemon and against its single-operator design.

### Cited Findings
- Auth today: single shared password, principal `"owner"` (30-line `resolveSessionAdmission`); `hello.auth` credential kinds are a password or a local credential token. — [session-admission-auth.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/server/src/server/session-admission-auth.ts)
- Reverse-proxy support exists: `daemon.trustedProxies`, `daemon.hostnames` allowlist (`PASEO_HOSTNAMES`), `cors.allowedOrigins`; HTTP uses bearer header; "If you expose the daemon beyond loopback ... you are responsible for restricting and securing that access." — [docs/data-model.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/data-model.md), [SECURITY.md](https://github.com/getpaseo/paseo/blob/0a856ab/SECURITY.md)
- Per-resource grants are a documented future (`Grant { permission, resource: daemon | workspace ids }`) and not implemented: "Permissions are daemon-wide today." — [docs/permissions.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/permissions.md)
- No author on `user_message`; all clients of one daemon share one identity. — [packages/protocol/src/agent-types.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/protocol/src/agent-types.ts)
- Project = one root; workspace = one cwd (section 5). — [docs/data-model.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/data-model.md)

### Inferences (estimates)
| Need | Daemon-per-sandbox, no fork | In a fork | Size |
| --- | --- | --- | --- |
| Entra sign-in | Put Entra in front: control plane (or proxy) authenticates the user, then forwards the WebSocket to the sandbox daemon and injects the daemon password. Works for web UI served behind the proxy and for direct `wss://` hosts. Desktop/mobile apps have no OIDC login screen. | Add a token credential kind to `hello.auth` + validation in `session-admission-auth.ts` (small) + login UI and token refresh in app on 4 platforms (medium). | Proxy: small-medium (our code). Fork: medium. |
| Multi-user server (one daemon, many users, isolation) | Not available. Use one daemon per sandbox so the isolation boundary is the sandbox. | Real principals, per-workspace grants on every RPC and outbound stream, file-preview scoping, OS-level separation of agents. | Large (design doc says key enforcement is missing). |
| Remote sandboxes as execution place | Daemon runs in the sandbox image; sand gives reachability. | Central daemon driving remote sandboxes: rework agents, files, git, terminals. | No-fork: small (image + start). Fork: large. |
| Dynamic host list from control plane | Plugin or SDK script on a "home" daemon calls `hosts.add/update/remove`; app discovers them as routed hosts (section 11). | Add an external host-directory source in `HostRuntimeStore`. | Plugin: small-medium. Fork: medium. |
| Projects with many repos and many sandboxes | Only: same repo grouped across hosts by `projectKey`; multi-repo as plain directory workspace. | New project entity across hosts and repos in protocol, daemon registry and app sidebar. | Large. |
| Shared sessions (multiplayer) | Several people can connect to the same sandbox daemon and see and steer the same agent timeline, all as "owner", no attribution, no roles. | Author on messages, presence, viewer/operator roles. | View-only sharing: small (via proxy). Real multiplayer: large. |
| Simple chat UI for non-engineers | The Paseo app is an engineer UI (workspaces, git, terminals, diffs). A simpler chat can be built on `@getpaseo/client` SDK against the same daemons. | Strip the app down. | SDK-based own UI: medium. |
| No credentials in sandbox | Paseo does not manage provider credentials at all; the daemon password would be one more secret inside the sandbox unless the listener is loopback-only and reached through a trusted tunnel. | — | Design item, not code. |

### Gaps
- Whether the browser web client can send auth that a reverse proxy accepts on the WebSocket upgrade (cookie same-origin: likely yes; custom header: no in browsers) was not tested.
- Admin plane: Paseo has nothing comparable (no user admin, audit, quota). The Hub dashboard is the nearest (organization, daemons, triggers, activity); not read in source.

---

## 9. What is plausible upstream

### Takeaway
Upstream contribution is a weak path for sand's core needs. One maintainer decides everything; pull requests are "closed by default"; features must show broad demand and stay under about 3,000 lines. Teams, SSO and multi-repo have open discussions with little traction; the maintainer's own direction is device auth, principals/grants, connected hosts and Hub.

### Cited Findings
- "Pull requests are closed by default. I may reopen the ones I want to take forward."; "PRs adding more than roughly 3,000 lines of production code are unlikely to be accepted"; "Feature requests opened as issues will be closed"; "There is no feature request backlog"; "Product, design, architecture, and workflow decisions remain with the maintainer"; "Specialized workflows and integrations belong in the extension ecosystem"; "If an extension point is missing, describe the workflow in Discussions. A reusable capability that enables several plugins may be a better addition". — [CONTRIBUTING.md](https://github.com/getpaseo/paseo/blob/0a856ab/CONTRIBUTING.md)
- Product direction: "lean, opinionated core built to be extended"; "Paseo should remain self-hosted and respectful of your privacy and control"; "An alternative client can explore a different interface while using the same daemon." — [docs/product.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/product.md)
- Maintainer's own open design issue #416 (by `boudra`, opened 2026-04-15, still open): "Device auth, TCP relay, and client-configurable daemon" — "Redesign the security model to support hosted deployments and remote configuration", devices list with public keys, one-time pairing secrets, "Every connection authenticates." — [Issue 416](https://github.com/getpaseo/paseo/issues/416)
- Community discussions (GitHub search 2026-11-24): "Interest in contributing optional self-hosted OIDC authentication / SSO" #5173 (4 upvotes, 0 comments); "Guest access per workspace: viewer/ask-only role instead of full daemon password" #9430 (1 upvote, 0 comments); "Multi-repository workspaces as a first-class model" #3254 (9 upvotes, 3 comments); "[Design] First-party sandboxing via Bubblewrap" #3084 (9 upvotes, 0 comments); "plugin-backed remote workspaces" #4546 (1 upvote); "Project defaults: base branch, host, isolation, and provider per project" #6231; "Cursor-style Projects" #5888. — [Discussion 5173](https://github.com/getpaseo/paseo/discussions/5173), [Discussion 9430](https://github.com/getpaseo/paseo/discussions/9430), [Discussion 3254](https://github.com/getpaseo/paseo/discussions/3254), [Discussion 3084](https://github.com/getpaseo/paseo/discussions/3084)
- 2,210 open issues and PRs on the repository. — [GitHub API repo](https://api.github.com/repos/getpaseo/paseo)

### Inferences
- Plausible upstream (small, generic, plugin-enabling): a missing plugin/SDK hook we find while building a sand plugin (for example host-directory metadata in the UI, a host "wake" action hook, programmatic sign-in to a host); bug fixes with tests.
- Not plausible upstream: Entra-specific sign-in, multi-tenant daemon, sand's project model, a non-engineer chat mode. Generic OIDC might match issue #416's direction, but the maintainer's design there is device keys, not identity-provider tokens.
- Risk for a fork: upstream is also building the same area (permissions, principals, connected hosts, Hub organizations) with its own model; a fork that changes auth and hosts will conflict on every sync.

### Gaps
- I did not read the discussion bodies or maintainer replies; counts come from the search API. No public roadmap file was found.

---

## 10. Connectivity focus: direct, relay, SSH; daemon inside each sand sandbox

### Takeaway
The SSH mode is only a transport: the client starts the system `ssh` with `-W 127.0.0.1:<daemonPort>` to reach a daemon that already runs on the remote host. It works in the CLI, in the Electron desktop app, and daemon-to-daemon; it does not work in the web or mobile client. A daemon in each sand sandbox is reachable with no fork if sand gives either an SSH endpoint, a `wss://` endpoint through the control plane, or lets the daemon dial out to a (self-hosted) relay.

### Cited Findings
- Connection target grammar (shared by CLI and saved hosts): `host:port`, `ws(s)://`, `tcp://`, `unix://`, `pipe://`, `ssh://`, `relay://` or a pairing URL. `ws(s)://...?password=` and `ssh://...?password=` carry the daemon password. — [packages/protocol/src/host-target.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/protocol/src/host-target.ts)
- SSH URI: `ssh://user@host[:sshPort][?daemonPort=N]`; default daemon port 6767; only `daemonPort` is accepted as an option; URI password for SSH itself is rejected. SSH arguments built: `-T -o BatchMode=yes -o ConnectTimeout=10 -o ClearAllForwardings=yes -o ExitOnForwardFailure=yes [-p port] -W 127.0.0.1:<daemonPort> <host>`. — [packages/protocol/src/ssh-transport.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/protocol/src/ssh-transport.ts)
- Tunnel implementation: a local TCP server on `127.0.0.1:0`; on the first accepted socket it spawns `ssh` and pipes socket <-> ssh stdin/stdout; the WebSocket client connects to the local port. One fresh `ssh` process per connection attempt. — [packages/client/src/node/ssh-tunnel.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/client/src/node/ssh-tunnel.ts), [packages/desktop/src/daemon/local-transport.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/desktop/src/daemon/local-transport.ts)
- Docs: "SSH transport connects to an existing daemon through your local OpenSSH client. It does not install, start, or configure Paseo on the remote host." "Paseo uses non-interactive SSH and follows your OpenSSH config." "SSH login itself stays key-based — Paseo never prompts for an SSH password." "Paseo Desktop and the CLI can tunnel through SSH. Mobile clients can connect through the Paseo relay or directly with Tailscale." Daemon password (if set) is stored with the host and sent on every connection. — [public-docs/connectivity.md](https://github.com/getpaseo/paseo/blob/0a856ab/public-docs/connectivity.md)
- "Direct TCP and relay connections use the ordinary client transport; desktop socket, pipe, and SSH connections cross one Electron-owned transport boundary. SSH only tunnels to an already-running daemon." — [docs/architecture.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/architecture.md)
- Daemon-to-daemon: "The shared Node connector owns the target grammar and each connection attempt, including a fresh SSH process. SSH reaches an already running daemon." — [docs/connected-hosts.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/connected-hosts.md)
- Direct mode: daemon listens on `daemon.listen`; client connection `DirectTcpHostConnection { endpoint, useTls, password }`; Host header allowlist defaults to `localhost`, `*.localhost` and literal IPs, more names via `PASEO_HOSTNAMES`. — [packages/protocol/src/host-connection-schema.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/protocol/src/host-connection-schema.ts), [SECURITY.md](https://github.com/getpaseo/paseo/blob/0a856ab/SECURITY.md)
- Relay mode: daemon dials out; E2EE; pairing offer carries the daemon public key; self-hosted relays supported (`daemon.relay.endpoint`, `useTls`); "For remote access, use the relay connection. It is the supported path for reaching the daemon off-machine". Outbound connections honor `HTTPS_PROXY`/`NO_PROXY`. — [SECURITY.md](https://github.com/getpaseo/paseo/blob/0a856ab/SECURITY.md), [docs/architecture.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/architecture.md)
- Docker image runs daemon and agents as non-root `paseo`, state in `/home/paseo/.paseo`, listens on `0.0.0.0:6767`, no agent CLIs bundled. — [public-docs/docker.md](https://github.com/getpaseo/paseo/blob/0a856ab/public-docs/docker.md)
- Daemon identity: `$PASEO_HOME/server-id` (`srv_<12 chars>`), overridable and persisted with `PASEO_SERVER_ID`. — [packages/server/src/server/server-id.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/server/src/server/server-id.ts)

### Inferences: daemon per sand sandbox, no fork or small fork
What sand must supply:
- Base image: Node.js + `@getpaseo/server`/CLI (or derive from `ghcr.io/getpaseo/paseo`) + the agent CLIs; start `paseo daemon run` at sandbox start (SSH transport never starts it). Pin the daemon version in the image; clients tolerate version skew by design.
- Stable identity: persistent `PASEO_HOME` volume, or set `PASEO_SERVER_ID` from the sandbox record, so a resumed sandbox is the same host in the UI.
- A reachability path, one of:
  1. SSH: an sshd in the sandbox (or an SSH gateway) that allows `direct-tcpip` forwarding to `127.0.0.1:6767`, key or agent auth only. Because Paseo uses the system `ssh` and "follows your OpenSSH config", a `ProxyCommand` in `~/.ssh/config` (for example a `sand` CLI command that opens an exec/stream tunnel through the control plane) should work without a fork; this is my inference from the ssh arguments, not tested. Works for desktop and CLI only.
  2. Direct `wss://`: control plane exposes one WebSocket URL per sandbox, does Entra auth, forwards to the daemon. Works for web, desktop, mobile, CLI. Needs `PASEO_HOSTNAMES`/trusted proxy settings.
  3. Relay: daemon dials out to a self-hosted `paseo-relay`; no inbound port in the sandbox; clients need the pairing offer (public key), which the control plane could hand out. E2EE means the control plane cannot inspect or authorize traffic.
- Host list: generated from the control plane API (section 11).

What does not work:
- Web client + SSH (SSH is in Node/Electron code only). Mobile + SSH also no.
- Many users with separate rights on one daemon: every connection is "owner".
- Entra: no identity-provider sign-in in daemon or app; only a shared password and transport-level trust (SSH keys, relay pairing key, our proxy).
- SSH key handling by Paseo: none; it relies on the user's ssh agent/config. Short-lived SSH certificates from the control plane would be sand's job.
- Port forwarding in general: SSH mode clears all forwardings and forwards only the daemon port. Access to dev servers in the sandbox goes through the daemon's own service proxy (`docs/service-proxy.md`, not read in detail).
- "No credentials in the sandbox": the daemon password hash and relay keypair would be in the sandbox; with loopback-only listen + trusted tunnel the password can be left unset.

### Gaps
- Not tested: `ProxyCommand` with `-W`, Azure Container Apps Sandboxes ingress for long-lived WebSockets, suspended-sandbox behavior of the terminal worker.
- `docs/service-proxy.md` and `docs/relay-endpoint-security.md` were not read in full.

---

## 11. One UI across many backends; dynamic host list; session "move"; short-life hosts

### Takeaway
Paseo already lists agents and workspaces from many daemons in one sidebar and groups the same repository across hosts. A daemon can hold a host directory that is filled through the API, and the app picks those hosts up automatically, so the host list can come from sand's control plane through a plugin or SDK script with no fork. A session cannot move between daemons and keep its identity; identity in the UI is `(serverId, agentId)`. A move is only transparent if the daemon identity itself moves (same `PASEO_HOME` / `serverId`, new address).

### Cited Findings
- Connected hosts: a daemon A stores host registrations in `hosts.json`; API `hosts.add { connection, label?, metadata?, sourceKey? }`, `hosts.update { label, metadata, enabled, connection, replaceIdentity }`, `hosts.remove`, `hosts.list` with `observe`, event `hosts.changed`; summary has `registrationId`, `serverId`, `source { id, key }`, `status: connecting|online|offline|error|disabled`, `lastOnlineAt`, `nextRetryAt`. — [packages/protocol/src/hosts.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/protocol/src/hosts.ts)
- Same API in SDK and plugins: `client.hosts.add({ connection: "ssh://deploy@build-box", label, metadata, sourceKey })`; `context.paseo.hosts` in a server plugin; "The authenticated producer owns its source key. Repeating an unchanged add returns the saved entry"; "A valid but unreachable connection is saved and retried." — [public-docs/sdk/reference.md](https://github.com/getpaseo/paseo/blob/0a856ab/public-docs/sdk/reference.md), [docs/connected-hosts.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/connected-hosts.md)
- The app discovers them: `HostRuntimeStore.syncHostDiscovery` calls `client.observeHosts()` on each connected daemon with the `connectedHosts` feature and upserts every listed host as a `HostConnection { type: "routed", id: "via:<serverId>", originServerId }`, then acquires directory demand for it. — [packages/app/src/runtime/host-runtime.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/app/src/runtime/host-runtime.ts) (about lines 2765-2815)
- Routing limits: "Routing supports one hop"; "A routed API cannot select a second hop"; B admits virtual sessions "under the actual physical link principal, then intersects forwarded caller grants with that link's current authority"; both daemons need `connectedHosts` and `hostMultiplexing` features. — [docs/connected-hosts.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/connected-hosts.md), [public-docs/sdk/reference.md](https://github.com/getpaseo/paseo/blob/0a856ab/public-docs/sdk/reference.md)
- Recovery for unreliable hosts: "Unreachable registrations remain saved. Identity is pinned when discovered."; "a changed destination requires explicit identity replacement"; "Replacing a connection preserves the expected server ID unless `replaceIdentity: true`"; older/unreachable destination is retried "with capped backoff"; "Self, duplicate, changed-identity, and authentication failures stay in `error`". The app caches directory and timelines per host (replica store) and paints cached rows while offline. — [docs/connected-hosts.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/connected-hosts.md), [docs/data-model.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/data-model.md)
- A host profile can have several connections for one `serverId` and a preferred one ("If the host was already paired through the relay, Paseo adds the direct connection to the same host"). — [packages/app/src/types/host-connection.ts](https://github.com/getpaseo/paseo/blob/0a856ab/packages/app/src/types/host-connection.ts), [public-docs/connectivity.md](https://github.com/getpaseo/paseo/blob/0a856ab/public-docs/connectivity.md)
- Identity keys: routes `/h/[serverId]/agent/[agentId]`; replica rows `(serverId, kind, id)`; agent record path derived from `cwd`; "provider history is the durable transcript authority and resumed agents rebuild from it" (for Claude: `~/.claude/projects/{cwd}/{session-id}.jsonl`). — [docs/architecture.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/architecture.md), [docs/data-model.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/data-model.md)
- Related features, none of them a host-to-host move: `paseo agent import` / `importSession` (adopt a provider-native session on the same machine); "Fork — Starting a NEW agent session seeded with a copy of another session's curated chat history ... does not resume or branch the provider-side session"; agents can create agents on another connected host through MCP (`create_agent` with `serverId`). A search of `docs/` and `public-docs/` for moving or migrating an agent between hosts found nothing. — [docs/glossary.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/glossary.md), [docs/connected-hosts.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/connected-hosts.md)
- Cross-host grouping: `projectKey` "used only to group the same logical project across hosts"; host badge on workspace rows when the sidebar spans more than one host. — [docs/data-model.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/data-model.md), [docs/glossary.md](https://github.com/getpaseo/paseo/blob/0a856ab/docs/glossary.md)

### Inferences
- Dynamic host list from the control plane, no fork: run a small server plugin (or an SDK script) on the developer's "home" daemon (the desktop-managed local daemon, which also covers local Docker work). It polls sand's API and calls `hosts.add/update/remove` with `sourceKey = sandbox id` and `metadata = { sandProject, backend, state }`. The app then shows every sandbox daemon as a routed host and loads its agents. Limits: one hop only; traffic for cloud sandboxes flows through the home daemon; the home daemon needs credentials for each link (SSH key or daemon password); the pure web client has no home daemon unless we host one per user. Size: small-medium.
- A shared central "gateway daemon" for all users is not safe: everyone admitted to it is "owner" and could reach every registered sandbox.
- Short-life hosts (suspend/resume, new address): fits reasonably. Keep `serverId` stable (persistent `PASEO_HOME` or `PASEO_SERVER_ID`), and on resume call `hosts.update(registrationId, { connection: <new address> })`; identity pinning accepts it because the `serverId` is unchanged. While suspended the host shows `offline` with cached rows; retry is automatic with backoff. Missing: no "wake on demand" hook, so a suspended sandbox is not resumed by a UI click unless our plugin adds a button that calls the control plane.
- Session move local <-> cloud:
  - Not as a Paseo operation. A session started on daemon L and resumed on daemon C becomes a different `(serverId, agentId)`, new route, new replica rows; the UI shows two agents (the old one closed/archived).
  - Possible approach A (no fork, sand-side): move the whole daemon home with the sandbox state: `PASEO_HOME` (server-id, agents, projects), the provider's session files, and the working tree at the same absolute `cwd`. Start the daemon on the target with the same `serverId`, update the host connection. The UI then sees the same host at a new address and the same agent ids. This needs one daemon per session-sandbox (not one shared local daemon for all local sessions) and never two live daemons with one `serverId` ("duplicate" goes to `error`). Untested; depends on every provider tolerating a moved session file.
  - Possible approach B (plugin): "move" = import the provider-native session on the target daemon (`importSession`), archive the source agent, and link the two with plugin `metadata` so a sand sidebar view shows them as one logical session. Identity in Paseo's own lists still changes.
  - In a fork: a first-class "logical session" above `(serverId, agentId)` touches routes, replica cache keys, timeline sync. Large.
- First deliverable "simple chat UI": the SDK (`@getpaseo/client`: agents list/send, timeline observe, permissions) against per-sandbox daemons would give a harness-agnostic chat backend without forking the app; sand keeps its own session identity above Paseo's and maps it to the current `(serverId, agentId)`. This uses Paseo as the in-sandbox agent adapter layer (its strongest reusable part: 6+ harness adapters with normalized timeline, tool calls and permission flow) and leaves UI, identity, projects and move semantics to sand.

### Gaps
- I did not verify whether the app removes a routed host when the registration disappears from the directory (the code path read only upserts).
- Not verified: behavior of a daemon restored from a copied `PASEO_HOME` on a different machine; whether `agents/{sanitized-cwd}` and provider session lookup survive a different home directory path.
- Latency and limits of routed (one-hop) links for terminals and large timelines were not measured (docs state caps on channels, frames and queued bytes without numbers).
