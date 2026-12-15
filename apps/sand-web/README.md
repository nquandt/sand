# sand web: design prototype

## What this is

This folder contains a clickable design prototype of the sand web application.
The prototype uses mock data only. It does not connect to a control plane or to a sandbox.
There is no sign-in.

Use the prototype to examine the layout, the flows, and the density of the pages.
Do not use it as production code. A later phase replaces the mock API with the real client.

The prototype is phone first. On a phone, the session list and the session are on different pages.
On a screen that is 1024 px or wider, the list shows at the left of the session.

The stack is React 19, Vite, TanStack Router, TanStack Query (persisted in IndexedDB), TanStack Virtual, and Tailwind 4. The data layer is described in docs/web.md ("The data layer").
The UI components are shadcn-style source files in `packages/ui-session/src/components/ui`. We own these files.
The API client is `@sand/client-core` (`packages/client-core`); the session views are `@sand/ui-session` (`packages/ui-session`). This app keeps the router, the routes, the shell, the settings, and the mock API.
Markdown uses remend, marked, and DOMPurify, with a cache for each block.
The diff view is `@pierre/diffs`. The app loads it only when you open a diff.
The terminal page uses xterm.js with mock output.

## Commands

Run these commands in the `apps/sand-web` folder. The root `bun install` installs the packages of all workspaces (one `bun.lock` at the root).

| Command | What it does |
| --- | --- |
| `bun install` | Installs the packages (in the repository root, or here). |
| `bun run dev` | Starts the dev server on port 5180, on all network interfaces (`--host`). Open it from a phone on the same network. |
| `bun run build` | Does a type check, then builds the app into `dist/`. |
| `bun run typecheck` | Does a type check only. |
| `bun run shots` | Takes the Playwright screenshots into `design/screenshots/`. Start the dev server first. |

To take all sizes and themes for each page, set `ALL=1`:

```sh
ALL=1 node scripts/screenshots.mjs /some/other/folder
```

The root `bun test` covers `packages/client-core` and parts of `packages/ui-session` (`test/web-*.test.ts`). The root `bun run typecheck` does not check this folder, and checks `packages/ui-session` only where a test imports it; run `bun run typecheck` here (its `tsconfig.json` includes `packages/ui-session` and `packages/client-core`).

## Pages

| Path | Page |
| --- | --- |
| `/` | Sessions. Four groups: Waiting, In progress, Review, and Idle. Filters for backend and project. A collapsed Ended section. The search box also finds text in transcripts. |
| `/new` | New session. |
| `/s/$id` | Session. Open requests are at the top. Then the transcript, then the composer. |
| `/s/$id?item=...` | Session, scrolled to one item. Search results use this link. |
| `/s/$id/terminal` | Terminal (a placeholder with mock output). |
| `/settings` | Settings: account, harnesses, backends, and theme. |

Useful mock sessions:

| ID | Shows |
| --- | --- |
| `s1` | An approval request for a shell command. Tool calls, a subagent, a diff, and a compaction marker. |
| `s2` | A question with two parts (one choice, more than one choice). |
| `s3` | A failed session. |
| `s4` | A live turn. Text, reasoning, and shell output stream in. |
| `s9` | The Copilot harness. It has fewer capabilities, so the composer shows fewer controls. |
| `s10` | A paused session. |
| `s11` | A session in terminal mode. |
| `s12` | A long session with 3,000 items. |
| `s13` to `s15` | Ended sessions (read-only, with a mock Resume button). |

## The mock interface

The UI uses only the `SandApi` interface in `src/mock/api.ts`.
`MockApi` implements this interface in memory. A later phase replaces `MockApi` with the real
`client-runtime` (REST commands and the SSE stream).

The main operations are:

- `listSessions`, `subscribeList`: the session list and its changes.
- `getSession`, `subscribe(id, after, onEvent)`: a snapshot, then stream events after a cursor.
- `sendPrompt(id, text, intent)`, `cancelPrompt`: send a prompt as `queue` or `steer`.
- `answerRequest`: answer an approval or a question.
- `interrupt`, `pause`, `resume`, `move`, `markRead`.
- `searchTranscripts`, `createSession`.
- `listBackends`, `listProjects`, `listRepositories`, `listEnvironments`, `listHarnesses`, `getAccount`, `signOut`.

The types in `src/lib/types.ts` come from section 8 of the architecture (`Item`, `ToolDetail`,
`AgentRequest`, `RequestDecision`, `SessionConfigState`, `Capability`, and the stream events).
`AgentRequest` has one extra mock field, `preview`.

The UI does not branch on the harness name. It shows or hides a control only by capability.
For example, the Steer button needs `prompt.steer`, and the model menu needs `session.configure`.

The mock data is in `src/mock/data.ts`, `src/mock/content.ts`, and `src/mock/generate.ts`.

## Known limits

- The long session (`s12`) opens a small distance above the last item. The "Latest" button shows. [not verified on a real phone]
- The prototype was examined only in Chromium (Playwright). Safari and Firefox are [not verified].
- The PWA manifest is present. Installation on a phone is [not verified].
- The terminal echoes keys locally. It does not run commands.

## Design questions for the owner

1. Do sessions with an error go in Waiting? The prototype puts them there.
2. Does opening a session clear Review at once? The prototype clears it when you open the session.
3. When a turn runs, is Steer or Queue the default? The prototype uses Steer.
4. Where do ended sessions go? The prototype shows them in a collapsed section at the end of the list.
5. What does transcript search include? The prototype searches messages and tool output in all sessions, also ended ones.
6. Does a session in terminal mode show in the same list? The prototype shows it there and opens the terminal page.
7. Do we want a bottom navigation bar on a phone? The prototype has no bottom bar. Settings is in the list header.
8. Where do the model and thinking controls go? The prototype puts them in the composer.
9. Is a confirmation necessary before Move? The prototype asks in a sheet.
10. Is the density of the tool rows correct? The prototype shows one line for each tool call, closed by default.
