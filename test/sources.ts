// The folders of the code of the monorepo, in one place for the tests that scan sources (test/boundary.test.ts).
// Paths are relative to the repository root.

/** The web code: the web app and the packages that it uses. */
export const WEB_SOURCES = ["apps/sand-web/src", "packages/client-core/src", "packages/ui-session/src"];

/** All sand code: the service and the CLI (src/), the web code, the contract package, the shared Entra check and the handoff library. */
export const SAND_SOURCES = ["src", "packages/contract", "packages/repo-key/src", "packages/entra/src", "packages/handoff/src", ...WEB_SOURCES];

/** The shared packages. A package must not import an app, a service or the control plane. */
export const PACKAGE_SOURCES = [
  "packages/contract",
  "packages/client-core/src",
  "packages/ui-session/src",
  "packages/entra/src",
  "packages/handoff/src",
  "packages/repo-key/src",
];
