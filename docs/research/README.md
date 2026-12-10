# Research for the sand UI

These files are the research of 2026-11-24 that supports `docs/ui-architecture.md` and `docs/ui-plan.md`.
They are a record. They are not the design. Where a file here and `docs/ui-architecture.md` are different, `docs/ui-architecture.md` is correct.

The language of these files is not Simplified Technical English. Do not change them to it.

## One conclusion that the owner did not accept

`ui-fork-or-build.md` recommends the Paseo daemon in each sandbox as a possible adapter layer ("borrow Paseo's daemon").
The owner refused this on 2026-11-24. Sand has its own bridge and its own adapters. The other conclusions of that report stay.

## How the facts were found

No researcher installed or ran a product. The researchers read source code, documents, and public pages.
The marks in the files ([CODE], [WEB], [PROPOSAL], [UNVERIFIED], and equivalent marks) say where each statement comes from.
Test a statement before you rely on it.

## License caution

Do not copy code from a product with an AGPL license (for example the plugin `delta-claude`).
Paseo and Jean are Apache-2.0. T3 Code, Open-Inspect, and the Entire CLI are MIT.
Ideas and interface shapes are free to use. Copied code needs the license notice and a review.

## The files

| File | Contents |
| --- | --- |
| `ui-fork-or-build.md` | The first report: fork Paseo, contribute, or build. The thesis test. The project model. |
| `source-study-paseo-adapters-and-acp.md` | How Paseo speaks to each harness; ACP; the adapter contract that sand uses as a start. |
| `source-study-openinspect-t3code-jean.md` | The session store, the bridge protocol, the client API, the front-end stack. |
| `source-study-deltadb-delta-entire.md` | Checkpoints, the link between a conversation and the code state. |
| `notes-paseo-code-architecture.md` | Notes on the Paseo repository. |
| `notes-paseo-product-and-health.md` | Notes on the Paseo product, license, and project health. |
| `notes-alternative-orchestration-uis.md` | herdr, T3 Code, Jean, Warp Oz, and other products. |
| `notes-multiplayer-coding-agents.md` | Hoplite and other products with many participants. |
| `notes-project-model-and-admin-plane.md` | Projects, spaces, and admin surfaces in other products. |
| `notes-sandbox-activity-timeline.md` | 2026-12-01: an activity timeline for each sandbox (startup steps, Git events, links to agent turns). A proposal. |
| `notes-terminal-uis.md` | 2026-12-03: terminal UIs of pi, omp, opencode, Codex, Claude Code, FreeHand, Toad, ahpc. The basis of phase 3e of `docs/ui-plan.md`. |
| `notes-backend-model-and-agent-identity.md` | 2026-12-03: one model for more sandbox backends (`sbx`, AWS, Firecracker), the sandbox edge, and agent identity with personas. Decisions and proposals for later. |
