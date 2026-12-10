# Spike 0.7 `web-stack`

The same chat view in React 19 and in Solid 2, with a benchmark. The result file is `docs/research/spike-web-stack.md`.
The team deletes this folder later. It is not part of the product.

| Folder | What it has |
| --- | --- |
| `gen/` | `generate.ts`: the synthetic recorded session (seed 7). Output in `data/` (not committed, 14 MB). |
| `shared/` | Framework-free code that both views use: the types of section 8, the transcript store (a reducer over events), the follow mode, the page side of the benchmark, the CSS. |
| `react/` | React 19 + Vite + TanStack Virtual + Streamdown + Tailwind 4 + `@pierre/diffs`. `vite build --mode lite` makes `dist-lite`: the same view with the Markdown method of the Solid view. |
| `solid/` | Solid 2.0.4 + Vite + `@tanstack/virtual-core` (own adapter) + marked/remend/DOMPurify + `@pierre/diffs` (vanilla class). |
| `bench/` | `run.ts` (Playwright, Chromium) and `size.ts` (bundle sizes). Results go to `results/`. |

## Commands

Run from this folder (Windows: Git Bash). Bun 1.3 and Node 26 are necessary.

```sh
bun gen/generate.ts                      # data/session.jsonl, tail.jsonl, live.jsonl, live-final.txt
(cd react && bun install && bun run build)   # dist/ and dist-lite/
(cd solid && bun install && bun run build)   # dist/
(cd bench && bun install && node node_modules/playwright/cli.js install chromium)
node bench/size.ts                       # bundle sizes
node bench/run.ts --runs 5 --tag final   # all views, profiles desktop, 4x, 6x; about 1 to 2 hours
node bench/run.ts --fw solid --profiles 4x --runs 1 --tag try   # one quick run
node bench/report.ts final               # the median tables against the targets (results/tables-final.md)
node bench/diffbytes.ts                  # the bytes that load when the first diff opens
```

A real recording can replace `data/session.jsonl` if it has one `StreamEvent` (see `shared/types.ts`) on each line.
Then also write `tail.jsonl` (the last 50 top-level items) and `live.jsonl`.

To look at a view in a browser: `cd react && bun run build && npx vite preview`, but the data must be at `/data/`.
The easy way is the static server in `bench/run.ts`; or copy `data/` into `react/dist/data/`.

Do not name a file `*.test.ts` or `*.spec.ts` here: the `bun test` of the repository would run it.
