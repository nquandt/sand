# Monorepo layout

sand is one Bun-workspace repository. It provides sandbox, session, identity and web primitives. Other systems use sand only through its public API.

Status: the root `package.json` has `workspaces: ["packages/*", "apps/*", "services/*"]` and one `bun.lock`.

- `packages/contract` (`@sand/contract`) re-exports `src/contract` (slice 0).
- `apps/sand-web` (`sand-web`) is the web app, moved from `web/`. It keeps the router, the routes, the app shell, the settings pages, the update bar, the install prompt, and the mock API. `src/api.ts` chooses the mock or the control plane; `src/ui.tsx` gives the API and the routes to the session views.
- `packages/client-core` (`@sand/client-core`) has no DOM and no React: the `SandApi` interface, `HttpApi`, the SSE reader, the wire converter (`SessionConverter`), the session store, the logic of the right panel, the Entra sign-in (`EntraSignIn`, with storage, fetch and navigation as options), and the types of the views. The CLI (`src/cli/chat.ts`, `src/client/control.ts`) imports it too.
- `packages/ui-session` (`@sand/ui-session`) has the shared React views and web skeleton: responsive `AppFrame`, `AppSettingsFrame`, app states, session chat/store, repository picker, transcript, composer, requests, failure panel, model select, right panel, status, session list, sandbox card/form, logo, UI primitives and shared libraries. It does not own routes; each app supplies its API, navigation and links.

- `packages/entra` (`@sand/entra`) has the Entra access-token check (`EntraVerifier`, `parseObjectIds`), moved from `src/control/identity.ts`, which re-exports it. The sand control plane uses it, and other services can use it too.
- `packages/repo-key` (`@sand/repo-key`) normalizes repository keys for Sand sessions and for the services that bind repositories.
- `packages/handoff` (`@sand/handoff`) has the handoff of the store: one SQLite writer and many readers, with Litestream on Azure Blob Storage and a blob lease that selects the writer. The control plane uses it (`src/control/serve.ts`).

Each package exports `.` (an `index.ts`) and each file (`"./*": "./src/*"`), for example `@sand/client-core/http.ts`.

The CLI and web direction is `src/cli -> @sand/client-core`, while `apps/sand-web -> @sand/ui-session -> @sand/client-core`. client-core does not import `@sand/contract` yet: its wire types are a copy of the contract (`wire.ts`), as before the move.

Tailwind: the classes of `packages/ui-session` are found through `@source` in `apps/sand-web/src/index.css`. The theme (the dark variant, the CSS variables, `@theme inline`, the base layer) is `packages/ui-session/src/tokens.css`; the app imports it (`@import "@sand/ui-session/tokens.css"`). sand-web's built CSS did not change with the move (the same file hash).

TypeScript: the root `tsconfig.json` checks `packages/client-core` with no DOM lib (`document` or `window` fails the check; Bun declares `localStorage`, so the boundary test rejects that and other DOM globals) and excludes `packages/ui-session`. `apps/sand-web/tsconfig.json` checks the app and both packages.

## Target layout

src/
  cli/                 sand CLI
packages/
  contract/            schemas and types of the sand API (today: re-export of src/contract)
  client-core/         HTTP client, SSE, session store, token provider (no DOM)
  ui-session/          React components for sessions and sandboxes
  entra/               the Entra token check, shared (slice 4)
  handoff/             the SQLite writer handoff of the store
  repo-key/            repository keys
apps/
  sand-web/            the web app (was web/)
scripts/               deploy-control.ts and the other scripts

## Import rule

- sand code (today `src/`, `apps/sand-web`, and the sand packages; later `services/sand-control`) imports no code of a service. A service uses only the public API.
- A package (`packages/*`) must not import an app (`apps/*`), a service (`services/*`) or the control plane (`src/control`).
- `packages/client-core` must not import React, a UI package, or a DOM-only module, and must not use DOM globals.
- `test/boundary.test.ts` enforces the package rules. The folder lists are in `test/sources.ts` (one place for each test that scans sources).

## Image builds

The Dockerfiles copy `package.json` and `bun.lock` before `bun install --frozen-lockfile`. With workspaces, each workspace manifest must be copied too, so both images copy manifests for `packages/contract`, `packages/client-core`, `packages/ui-session`, `packages/entra`, `packages/handoff`, `packages/repo-key`, and `apps/sand-web`. `test/dockerfiles.test.ts` checks this list.

Bun installs each workspace with its own `node_modules` (isolated). The `web` stage in `images/control/Dockerfile` uses `--filter sand-web`; its service stage uses `--production --filter sand`. The bridge stage in `images/base/Dockerfile` uses `--production --filter sand`. The control image includes the built `apps/sand-web/dist`, `packages/client-core/src`, `packages/entra/src`, `packages/handoff/src`, and `packages/repo-key/src` used by its service and CLI.

