# Spike 0.7: the web stack

Status: done. Date: 2026-11-24. Branch: `ui-architecture`. Code: `spikes/web-stack/` (see its README).
The owner decides. This file gives the measured data and a recommendation.

## 1. The question

Which front-end framework does the new sand web application use (`docs/ui-architecture.md`, section 12)?
Section 12 recommends React 19 + Vite + TanStack + Tailwind 4 + shadcn. The reason is time: many parts exist.
The open risk is speed: a large runtime, and stream text that can make slow renders.
This spike builds the same chat view in React 19 and in Solid 2, and measures the two views on the same data.

## 2. The targets

I wrote the targets after the smoke runs (one run each) and before the final run (five runs each).
Thus the smoke runs had an effect on the targets. Some targets are strict on purpose, and the views do not meet all of them.
The 4x profile is the main phone target. The 6x profile is a worse phone; its targets are less strict.

| ID | Target | Desktop | Phone 4x | Phone 6x |
| --- | --- | --- | --- | --- |
| T1 | Initial JS (the files that `index.html` loads), gzip | ≤ 250 KB | same | same |
| T2 | Navigation to the first render of the last 50 items, cold | ≤ 500 ms | ≤ 1,000 ms | ≤ 1,500 ms |
| T3 | Load 5,000 items into the store and render the bottom | ≤ 500 ms | ≤ 1,500 ms | ≤ 2,000 ms |
| T4 | Live part at 20 fps: worst long task | ≤ 100 ms | ≤ 100 ms | ≤ 100 ms |
| T4 | Live part, drafts: worst frame | ≤ 50 ms | ≤ 100 ms | ≤ 100 ms |
| T5 | Scroll from the bottom to the top: frame p95 | ≤ 17 ms | ≤ 33 ms | ≤ 33 ms |
| T5 | Scroll: frame p99 | ≤ 33 ms | ≤ 50 ms | ≤ 50 ms |
| T5 | Scroll: frames over 50 ms, as a share of all frames | ≤ 1 % | ≤ 5 % | ≤ 5 % |
| T6 | JS heap after load, after GC | ≤ 50 MB | same | same |
| T7 | The live text is correct at the end, and the view stays at the bottom | yes | yes | yes |

## 3. The method

### The data

- `gen/generate.ts` makes a recorded session with a fixed seed (7). The shapes are the `Item` and `ToolDetail` types of section 8.
- The session has 5,000 items (4,310 at the top level; the others are child tool calls of a subagent).
  It is 5,407 stream events in JSONL, 13.4 MB. It is not committed (it is more than 5 MB). The generator makes it again in about 1 s.
- The mix of kinds: 411 user messages, 879 assistant messages, 545 reasoning items, 263 todo lists, 136 subagents, 23 compactions,
  and 2,743 tool calls (shell 1,098, read 416, edit 434, write 150, search 248, fetch 133, other 264).
  Shell output is 5 to 200 lines. Each edit has a unified diff. Assistant messages have Markdown with code blocks, lists and tables.
  20 % of the tool calls have a `running` upsert before the `completed` upsert.
- The live part (`live.jsonl`, 401 events):
  - 50 tool calls: each goes from `running` to `completed` (100 durable events);
  - then 300 `draft` frames of one assistant message, each with the full text so far (section 9), up to 4,995 characters with code blocks;
  - then the durable upsert of the final message.
- The end of the live text is the marker `END-OF-LIVE-MESSAGE 7`.

### The two views

Both views use the same framework-free code in `shared/`:

- `store.ts`: the transcript store, a reducer over events, outside the components.
  It ignores a durable event with a `seq` that is not new. A `draft` frame replaces the draft text of its item. A durable upsert deletes the draft.
  `applyMany` applies a batch and then tells the subscribers one time.
- `follow.ts`: the "at the bottom" follow mode. A `ResizeObserver` on the content keeps the view at the bottom while follow mode is on.
  A scroll up stops follow mode. A scroll back to the bottom starts it again.
- `estimate.ts`: the first estimate of the height of each kind of row. The virtual list measures each row after the render.
- `bench.ts`: the part of the benchmark that runs in the page.
- `app.css`: the same styles for both views.

| Part | React view | Solid view |
| --- | --- | --- |
| Framework | React 19.3.1, `react-dom` | Solid 2.0.4, `@solidjs/web` 2.0.4 |
| Build | Vite 8.3.8, `@vitejs/plugin-react` 6.3.0 | Vite 8.3.8, `@solidjs/vite-plugin` 3.0.1 |
| Virtual list, variable heights | `@tanstack/react-virtual` 3.14.28 | `@tanstack/virtual-core` 3.19.13 and an adapter of 49 lines that I wrote |
| Markdown, stream | Streamdown 2.8.1 (with Tailwind 4.3.5) | `remend` 1.5.1 + `marked` 18.3.0 + DOMPurify 3.5.0, one cached HTML string for each block |
| Diff | `@pierre/diffs` 1.7.1, React `PatchDiff`, lazy | `@pierre/diffs` 1.7.1, vanilla `FileDiff` class, lazy |
| Store connection | `useSyncExternalStore` for the list and for each item | a signal for each item, set by a store subscription |

The features of each view: a virtual list with rows of variable height; a tool call that is closed by default and opens on a click
(a shell output, a diff, a JSON body, or the child tool calls of a subagent); the follow mode; a composer (a text area and a send button).

I also measured a third variant, **react-lite**: the React view with the Markdown method of the Solid view (no Streamdown, no Tailwind).
It shows which part of the cost comes from React, and which part comes from Streamdown.
`vite build --mode lite` makes it from the same source; only the Markdown file is different.

Solid 2 is usable. Solid 2.0.0 was released on 2026-11-17, and 2.0.4 is the latest version on npm. I did not use Solid 1.9.
I built the Solid view because the React view does not meet all targets with a large margin:
in the smoke runs, the initial JS was 241.7 KB gzip (target 250 KB) and the scroll at 6x had a p95 of 150 ms.

### The measurement

- `bench/run.ts` serves each production build with a small static Node server on 127.0.0.1. Playwright 1.65.1 drives Chromium 159.0.8154.6, headless.
- Profiles:
  - desktop: 1280x900, no CPU throttle;
  - 4x and 6x: 390x844, DPR 3, `isMobile`, touch, and the CDP command `Emulation.setCPUThrottlingRate` with the rate 4 or 6.
- **The phone profiles are an emulation on a Windows desktop, not a real phone.** The CPU throttle slows the main thread only.
  It does not copy the GPU, the memory, the thermal limits, or the network of a phone. Spike 0.8 does the test on a real phone.
- Each run uses a new browser context. In each run:
  1. Go to `/?mode=tail` (cold: the first navigation in the context). The page gets `tail.jsonl` (the last 50 top-level items) and renders the bottom.
     The time is from the navigation start to the frame after the last item is visible.
  2. Go to `/?mode=tail` again (warm: the HTTP cache is off, but the code cache of V8 is there).
  3. Go to `/?mode=full`. The page gets `session.jsonl` (13.4 MB), parses it, applies all 5,407 events, and renders the bottom.
     "Load 5,000 + render" is the time from the start of the fetch to the frame after the last item is visible.
  4. Force a GC (CDP `HeapProfiler.collectGarbage`), then read the used JS heap (`Runtime.getHeapUsage`).
  5. In the first run only: open the first closed tool call with a click, and wait for its body.
  6. Play the live part at 20 events each second (`setTimeout` pacing): the 100 tool events, then the 300 drafts, then the final upsert.
     Record the long tasks (`PerformanceObserver`, type `longtask`) and the time between `requestAnimationFrame` callbacks.
     At the end, check that the store text is the final text, that the DOM shows the end marker and all code blocks, and that the view is at the bottom.
  7. Scroll from the bottom to the top: `scrollTop -= 800` in each animation frame, until `scrollTop` is 0. Record the time of each frame.
- 5 runs for each view and profile. The tables show the median of the 5 runs.
- `bench/size.ts` measures the build output: raw, gzip (level 9) and brotli (quality 11), JS and CSS separately.
  "Initial" is the files that `index.html` loads. "Lazy" is all the other chunks: they load only when a diff opens.
- `bench/diffbytes.ts` measures the bytes that load when the user opens the first edit tool call.

### Limits of the measurement

- On this host, `requestAnimationFrame` runs at 100 Hz in headless and in headed Chromium. Thus a frame time is a multiple of about 10 ms.
  A p95 of 10 ms means "no missed frame". The 17 ms target of the desktop is in effect "at most one frame interval".
- The scroll test moves 800 px in each frame. This is faster than a person scrolls (about 48,000 px/s at 60 Hz).
  It is a stress test: each frame renders new rows. A real scroll renders fewer new rows in each frame.
- The two views measure a different total height for the same data, because the Markdown renderers make different output.
  Thus the count of scroll steps is different. Compare the share of slow frames, not the count.
- The first cold navigation of a new browser is slower (about 1 s more) than the later ones. The median removes it.
- The time of the fetch of 13.4 MB from localhost is not the time on a real network. The spike does not measure a network.

## 4. The commands

Run from `spikes/web-stack/` in Git Bash. Bun 1.3.14 and Node 26.13.0 were on the host.

```sh
bun gen/generate.ts                            # data/ (13.4 MB)
(cd react && bun install && bun run build)     # react/dist and react/dist-lite
(cd solid && bun install && bun run build)     # solid/dist
(cd bench && bun install && node node_modules/playwright/cli.js install chromium)
node bench/size.ts                             # bundle sizes
node bench/run.ts --runs 5 --tag final         # all views and profiles; about 2 hours on this host
node bench/report.ts final                     # the tables of section 6
node bench/diffbytes.ts                        # bytes that load when a diff opens
```

## 5. The versions

| Library | Version | Where | License |
| --- | --- | --- | --- |
| `@pierre/diffs` | 1.7.1 | both | Apache-2.0 |
| `react`, `react-dom` | 19.3.1 | React | MIT |
| `@tanstack/react-virtual` | 3.14.28 | React | MIT |
| `@tanstack/virtual-core` | 3.19.13 | both (React through `react-virtual`) | MIT |
| `streamdown` | 2.8.1 | React | Apache-2.0 |
| `tailwindcss`, `@tailwindcss/vite` | 4.3.5 | React | MIT |
| `solid-js`, `@solidjs/web` | 2.0.4 | Solid | MIT |
| `@solidjs/vite-plugin` | 3.0.1 | Solid | MIT |
| `marked` | 18.3.0 | Solid, react-lite | MIT |
| `remend` | 1.5.1 | Solid, react-lite | Apache-2.0 |
| `dompurify` | 3.5.0 | Solid, react-lite | MPL-2.0 OR Apache-2.0 |
| `vite` | 8.3.8 (Rolldown) | both | MIT |
| `@vitejs/plugin-react` | 6.3.0 | React | MIT |
| `typescript` | 5.9.3 | both | Apache-2.0 |
| `playwright` | 1.65.1 | bench | Apache-2.0 |
| Chromium (Playwright build) | 159.0.8154.6 | bench | - |

Libraries that I examined and did not use:

| Library | Version | Why not |
| --- | --- | --- |
| `@tanstack/solid-virtual` | 3.13.55 | Its peer dependency is `solid-js ^1.3`. It does not support Solid 2. |
| `@solid-primitives/virtual` | 1.0.1 | It supports Solid 2, but only a fixed row height. The transcript needs variable heights. |
| `solid-markdown` | 2.1.1 | Its peer dependency is `solid-js ^1.6`. |
| `vite-plugin-solid` | 2.x | Solid 1 only. Solid 2 uses `@solidjs/vite-plugin`. |

## 6. The results

All values are the median of 5 runs. "(over)" means that the median does not meet the target.
Frame times are multiples of about 10 ms (see "Limits of the measurement"). For example, the p99 of react-lite at 4x is 50.1 to 60 ms in the 5 runs: one frame interval over the target.
The opening of one closed tool call (first run only) took 6 to 29 ms in all views and profiles.

Measured with Chromium 159.0.8154.6, 5 runs, median. Measured 2026-11-25T05:01:54.587Z.

#### Desktop (1280x900, no throttle)

| Measurement | Target | react | react-lite | solid |
| --- | --- | --- | --- | --- |
| First render at the bottom, cold (ms) | ≤ 500 | 296 | 163 | 156 |
| First render at the bottom, warm (ms) | - | 126 | 88 | 77 |
| Load 5,000 items + render (ms) | ≤ 500 | 220 | 137 | 134 |
| - of it: fetch + parse 13 MB + reduce (ms) | - | 101 | 90 | 87 |
| - of it: render to the bottom (ms) | - | 119 | 47 | 47 |
| JS heap after load, after GC (MB) | ≤ 50 | 19 | 17 | 16 |
| Drafts: long tasks (count) | - | 0.0 | 0.0 | 0.0 |
| Drafts: worst long task (ms) | ≤ 100 | 0.0 | 0.0 | 0.0 |
| Drafts: worst frame (ms) | ≤ 50 | 11 | 14 | 10 |
| Drafts: frames over 50 ms (count) | - | 0.0 | 0.0 | 0.0 |
| Tool calls (100 events): worst long task (ms) | ≤ 100 | 0.0 | 0.0 | 0.0 |
| Tool calls: worst frame (ms) | - | 30 | 10 | 10 |
| Scroll: frame p50 (ms) | - | 10 | 10 | 10 |
| Scroll: frame p95 (ms) | ≤ 17 | 10 | 10 | 10 |
| Scroll: frame p99 (ms) | ≤ 33 | 20 | 10 | 10 |
| Scroll: frames over 50 ms (count) | - | 0.0 | 0.0 | 0.0 |
| Scroll: frames over 50 ms (% of frames) | ≤ 1 | 0.0 | 0.0 | 0.0 |
| Scroll: steps of 800 px to the top (count) | - | 1852 | 1897 | 1897 |
| Live text correct, all code blocks, view at the bottom | yes | yes (5 of 5) | yes (5 of 5) | yes (5 of 5) |
| Scroll reached the top | yes | yes | yes | yes |
| Page errors | 0 | 0 | 0 | 0 |

#### Phone emulation (390x844, DPR 3, touch, CPU throttle 4x)

| Measurement | Target | react | react-lite | solid |
| --- | --- | --- | --- | --- |
| First render at the bottom, cold (ms) | ≤ 1000 | 1121 (over) | 744 | 675 |
| First render at the bottom, warm (ms) | - | 449 | 211 | 228 |
| Load 5,000 items + render (ms) | ≤ 1500 | 874 | 513 | 530 |
| - of it: fetch + parse 13 MB + reduce (ms) | - | 316 | 298 | 315 |
| - of it: render to the bottom (ms) | - | 568 | 214 | 215 |
| JS heap after load, after GC (MB) | ≤ 50 | 19 | 17 | 16 |
| Drafts: long tasks (count) | - | 0.0 | 0.0 | 0.0 |
| Drafts: worst long task (ms) | ≤ 100 | 0.0 | 0.0 | 0.0 |
| Drafts: worst frame (ms) | ≤ 100 | 50 | 30 | 20 |
| Drafts: frames over 50 ms (count) | - | 0.0 | 0.0 | 0.0 |
| Tool calls (100 events): worst long task (ms) | ≤ 100 | 0.0 | 0.0 | 0.0 |
| Tool calls: worst frame (ms) | - | 40 | 40 | 20 |
| Scroll: frame p50 (ms) | - | 20 | 10 | 10 |
| Scroll: frame p95 (ms) | ≤ 33 | 90 (over) | 40 (over) | 30 |
| Scroll: frame p99 (ms) | ≤ 50 | 110 (over) | 50 (over) | 40 |
| Scroll: frames over 50 ms (count) | - | 382 | 48 | 9.0 |
| Scroll: frames over 50 ms (% of frames) | ≤ 5 | 17 (over) | 2.1 | 0.4 |
| Scroll: steps of 800 px to the top (count) | - | 2197 | 2292 | 2291 |
| Live text correct, all code blocks, view at the bottom | yes | yes (5 of 5) | yes (5 of 5) | yes (5 of 5) |
| Scroll reached the top | yes | yes | yes | yes |
| Page errors | 0 | 0 | 0 | 0 |

#### Phone emulation (390x844, DPR 3, touch, CPU throttle 6x)

| Measurement | Target | react | react-lite | solid |
| --- | --- | --- | --- | --- |
| First render at the bottom, cold (ms) | ≤ 1500 | 1869 (over) | 1218 | 1100 |
| First render at the bottom, warm (ms) | - | 704 | 344 | 387 |
| Load 5,000 items + render (ms) | ≤ 2000 | 1352 | 897 | 827 |
| - of it: fetch + parse 13 MB + reduce (ms) | - | 481 | 489 | 502 |
| - of it: render to the bottom (ms) | - | 846 | 376 | 325 |
| JS heap after load, after GC (MB) | ≤ 50 | 19 | 17 | 16 |
| Drafts: long tasks (count) | - | 1.0 | 0.0 | 0.0 |
| Drafts: worst long task (ms) | ≤ 100 | 69 | 0.0 | 0.0 |
| Drafts: worst frame (ms) | ≤ 100 | 90 | 50 | 50 |
| Drafts: frames over 50 ms (count) | - | 4.0 | 0.0 | 0.0 |
| Tool calls (100 events): worst long task (ms) | ≤ 100 | 60 | 0.0 | 0.0 |
| Tool calls: worst frame (ms) | - | 60 | 60 | 34 |
| Scroll: frame p50 (ms) | - | 30 | 20 | 10 |
| Scroll: frame p95 (ms) | ≤ 33 | 140 (over) | 80 (over) | 60 (over) |
| Scroll: frame p99 (ms) | ≤ 50 | 180 (over) | 100 (over) | 80 (over) |
| Scroll: frames over 50 ms (count) | - | 653 | 411 | 193 |
| Scroll: frames over 50 ms (% of frames) | ≤ 5 | 30 (over) | 18 (over) | 8.4 (over) |
| Scroll: steps of 800 px to the top (count) | - | 2197 | 2292 | 2291 |
| Live text correct, all code blocks, view at the bottom | yes | yes (5 of 5) | yes (5 of 5) | yes (5 of 5) |
| Scroll reached the top | yes | yes | yes | yes |
| Page errors | 0 | 0 | 0 | 0 |

### Bundle sizes

Measured with `node bench/size.ts`. KB = 1,024 bytes. "Initial" is the files that `index.html` loads. T1: initial JS ≤ 250 KB gzip.

| View | Initial JS raw | Initial JS gzip | Initial JS brotli | Initial CSS raw | CSS gzip | CSS brotli | T1 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| react (Streamdown + Tailwind) | 799.8 | 241.7 | 204.6 | 23.8 | 5.5 | 4.8 | yes (small margin) |
| react-lite | 367.4 | 116.4 | 101.3 | 1.4 | 0.7 | 0.5 | yes |
| solid | 189.4 | 64.7 | 58.0 | 1.4 | 0.7 | 0.5 | yes |

- Lazy JS (all other chunks) is about 10.9 MB raw, 2.18 MB gzip, 1.84 MB brotli in each view. It is `@pierre/diffs`, Shiki, and all the Shiki languages and themes. Only the necessary chunks load.
- When the user opens the first edit tool call (desktop, `node bench/diffbytes.ts`), the browser loads 12 to 17 files: 862 to 900 KB raw, 204 to 213 KB gzip, in each view.
  The largest part is `@pierre/diffs` (React view: 97 KB gzip; Solid view: 76 KB gzip) and the Shiki core and JavaScript engine (46 KB gzip).
- The source size of the large parts of the React entry: `react-dom` 620 KB. Streamdown adds `parse5` (307 KB), the micromark, remark and rehype stack, `tailwind-merge` (107 KB) and `streamdown` (94 KB).
  The react-lite entry has `react-dom` 620 KB, DOMPurify 85 KB, `virtual-core` 75 KB, `marked` 53 KB and `remend` 24 KB.

## 7. The licenses

### `@pierre/diffs`

| Check | Result |
| --- | --- |
| npm `license` field of 1.7.1 (the latest version) | `apache-2.0` |
| `LICENSE.md` in the npm tarball | Apache License 2.0, "Copyright 2025 Pierre Computer Company" |
| Source repository | `github.com/pierrecomputer/pierre` (public). The npm metadata has no repository URL; I found the repository by its name. |
| GitHub license of the repository | Apache-2.0 |
| `packages/diffs/LICENSE.md` in the repository | Apache License 2.0 |
| Its dependencies | `@pierre/theme` and the other `@pierre/*` packages: Apache-2.0. `shiki`: MIT. `diff`: BSD-3-Clause. `lru_map`: MIT. `hast-util-to-html`: MIT. |

Result: `@pierre/diffs` is Apache-2.0. Open item 7 of section 15 is closed. Apache-2.0 needs the license text and the NOTICE (if one exists) in a product that ships it.
`react` is an optional peer dependency: the vanilla `FileDiff` class works with no React (the Solid view uses it).

### All libraries

- The license of each library that the views use is in section 5.
- A scan of the `license` field of all packages in `react/node_modules` and `solid/node_modules` found no GPL and no AGPL.
- Other licenses in the trees: `lightningcss` is MPL-2.0 (a build tool only; it is not in the bundle). `dompurify` is MPL-2.0 OR Apache-2.0; use Apache-2.0.
  `graceful-fs` is BlueOak-1.0.0 (build tool). `tslib` is 0BSD.
- I did not copy code from a library into the spike. The Solid adapter for `virtual-core` uses its public API; it is my own code.

## 8. What was easy, and what was hard

Lines of code (`wc -l`, with no blank-line filter):

| Part | React | Solid |
| --- | --- | --- |
| View (`main.tsx`) | 134 | 172 |
| Virtual list adapter | 0 (`@tanstack/react-virtual`) | 49 (`virtual.ts`) |
| Markdown | 8 (Streamdown) or 24 (lite) | 26 |
| Vite config | 12 | 4 |
| Shared, both views (`shared/*.ts`) | 312 | 312 |

### React

Easy:

- All the parts exist and work together: `@tanstack/react-virtual` (variable heights with `measureElement`), Streamdown, the React `PatchDiff` of `@pierre/diffs`.
- `useSyncExternalStore` connects the external store with no extra code. A `memo` row with a subscription for each item keeps a draft update to one row.
- The documents and examples are good. I wrote the view in less time than the Solid view.

Hard:

- Streamdown needs Tailwind. With no Tailwind, code blocks were on one line and bold text did not show. I added Tailwind 4, a `@source` line for the Streamdown files, and `streamdown/styles.css`.
- Streamdown is large: its entry adds about 125 KB gzip (react 241.7 KB compared with react-lite 116.4 KB gzip). The large parts are `parse5`, the micromark, remark and rehype stack, and `tailwind-merge`.
- The cost of each render is higher. See section 6: the scroll and the draft frames.

### Solid

Easy:

- Fine-grained updates: a draft frame changes one signal, and only the blocks that changed get new HTML.
- The bundle is small with no work.
- The Solid 2 package has a `CHEATSHEET.md` with the changes from Solid 1. It was sufficient.

Hard:

- Solid 2 is one week old. The ecosystem is not ready: `@tanstack/solid-virtual` and `solid-markdown` support Solid 1 only.
  I wrote a virtual list adapter (49 lines) and a Markdown block renderer (26 lines). There is no Solid version of Streamdown and no shadcn for Solid 2.
- Solid 2 changed many rules: `createEffect` takes two functions; `onSettled` replaces `onMount`; setters batch until a microtask or `flush()`;
  a signal write in an owned scope is an error in development; `<For>` gives values or accessors by the `keyed` option; a `ref` runs before the element is attached.
  The adapter must call `flush()` when TanStack reports a sync change, and must measure an element only after it is connected.
  Agents know Solid 1 well and Solid 2 badly; examples on the web are mostly Solid 1.
- I used the vanilla `FileDiff` class of `@pierre/diffs` with a `ref`. This worked with no problem.

## 9. The answer

### The targets for each view

| Target | react, desktop / 4x / 6x | react-lite, desktop / 4x / 6x | solid, desktop / 4x / 6x |
| --- | --- | --- | --- |
| T1 initial JS ≤ 250 KB gzip | yes (241.7) | yes (116.4) | yes (64.7) |
| T2 cold first render | yes / no (1,121) / no (1,869) | yes / yes / yes | yes / yes / yes |
| T3 load 5,000 + render | yes / yes / yes | yes / yes / yes | yes / yes / yes |
| T4 live part | yes / yes / yes | yes / yes / yes | yes / yes / yes |
| T5 scroll | yes / no / no | yes / no (p95 40, p99 50.2) / no | yes / yes / no |
| T6 heap | yes (19 MB) | yes (17 MB) | yes (16 MB) |
| T7 live text and follow mode | yes | yes | yes |

### What the data shows

1. Most of the cost of the React view comes from Streamdown, not from React.
   With the same Markdown method, react-lite and Solid are near: cold first render at 4x 744 ms and 675 ms; load 5,000 at 4x 513 ms and 530 ms;
   render to the bottom at 4x 214 ms and 215 ms. With Streamdown, React needs 1,121 ms and 874 ms.
2. Solid is faster in the scroll stress test. At 4x, 0.4 % of the frames are over 50 ms (react-lite 2.1 %, react 17 %).
   At 6x, no view meets T5. Solid is the best (8.4 %), then react-lite (18 %), then react (30 %).
3. The live part is not a problem for any view. The store sends a draft frame to one row only, and no view had a long task over 100 ms.
   React with Streamdown at 6x had one long task of 69 ms during the drafts. The text was correct and the view stayed at the bottom in all 45 runs.
4. The heap is small (16 to 19 MB) in all views. It is not a reason to choose.
5. The fetch and parse of 13.4 MB is 300 ms at 4x and 500 ms at 6x in all views. This is the same in each framework.
   Thus the product must load the tail first and older items on demand. The framework does not change this.
6. Solid 2 is one week old. The parts for it do not exist yet: no virtual list for variable heights, no Markdown component, no shadcn, no Streamdown.
   The Solid view needed 75 more lines of my own code for the virtual list and the Markdown, and Solid 2 rules caused most of the problems in the spike.

### The recommendation

Use React 19 + Vite + TanStack (Router, Query, Virtual) + Tailwind 4 + shadcn, as section 12 recommends, with one change:
do not use Streamdown for the transcript. Use a Markdown renderer with a cache for each block (`remend` + `marked` + DOMPurify, as in react-lite),
and keep it in framework-free code. With this change, React meets all targets at desktop and at 4x, except the scroll stress test at 4x
(p95 40 ms against 33 ms; 2.1 % slow frames, which meets the 5 % limit). Solid is faster by a measured but small margin
(scroll at 4x: 0.4 % against 2.1 % slow frames; cold render: 675 ms against 744 ms). This margin does not pay for an ecosystem that is one week old,
and for the parts that the team must write itself. The owner decides.

When to change this recommendation:

- If spike 0.8 on a real phone shows that the scroll of react-lite is not smooth, measure the Solid view on the same phone, because it is ready in `spikes/web-stack/solid/`.
- `client-runtime` (the store, the follow mode, the Markdown blocks) has no framework code. The spike did this in `shared/`, and both views use it with no change.
  Thus a later change to Solid replaces only the view layer.
- Use `@pierre/diffs` through its vanilla `FileDiff` class or its React `PatchDiff`. Both worked. Load it lazily: it is about 205 KB gzip on the first diff.
- [not verified] The shadcn AI "response" component uses Streamdown. If the team uses shadcn AI components, replace that one part.

## 10. Open items

1. The phone results are an emulation. Spike 0.8 measures the chosen view on a real phone (iOS Safari and Android Chrome).
2. Frame times have a 10 ms granularity on this host (100 Hz). A 60 Hz or 120 Hz display was not measured. [not verified]
3. The scroll test is a stress test (800 px in each frame). A touch fling on a real phone was not measured. [not verified]
4. The fetch of 13.4 MB from localhost is not the time on a real network. A real session must load the tail first and older items on demand
   (section 12 already says this). [not verified] The load time on a phone network.
5. The synthetic data is not a real recording. A real recording can replace `data/session.jsonl` (see the README). [not verified]
6. Safari and Firefox were not measured. [not verified]
7. shadcn AI components and assistant-ui were not built into the React view. Their cost in bundle size and in render time is [not verified].
8. Solid 2 is new. Its bug rate and the speed of its ecosystem are [not verified]. Check again in some months.
9. The Shiki languages of `@pierre/diffs` are many lazy chunks (about 2.2 MB gzip in total). A product build can limit the languages. [not verified]
