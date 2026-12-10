# Notes: terminal UIs of coding agents (2026-12-03)

The survey behind `docs/ui-plan.md`, phase 3e (the terminal client). The question: what does a terminal client of a
coding agent look like that developers know, and that can show any harness behind Sand's session API?

Method: read the source and the documents of each product (shallow reads of the default branch on 2026-12-03, no commit
SHA recorded). Nothing was installed or run, except the pi-tui check at the end. Statements marked [unverified] were
not checked in the source.

## Summary

| Product | Renderer | Default screen | Seam to the agent | Use for Sand |
|---|---|---|---|---|
| pi (`@earendil-works/pi-tui` 1.8.0, MIT) | Own library; line diff; DEC 2026 synchronized output | Inline; full screen optional (`TuiAltScreen`) | Library is harness-free; the app uses `AgentSession` in process | **Selected** as a dependency |
| omp (`@oh-my-pi/pi-tui` 19.4.2, MIT) | Own library; blocks settle once into scrollback ("elastic speculative slots") | Inline; full screen optional (`tui.screen`) | `AgentSessionEvent`; RPC JSONL; Collab | Ideas. Needs Bun >= 1.4.4 and `pi-natives` 19.x |
| opencode (OpenTUI 0.9.13, MIT) | Zig native cell diff; SolidJS | Alternate screen; 42-column sidebar | HTTP + SSE client of `opencode serve` | Fallback library. 8 native packages |
| OpenAI Codex (`codex-rs/tui`, Apache-2.0) | ratatui fork; history inserted above an inline viewport | Inline | JSON-RPC app-server | Ideas (Rust) |
| Claude Code (closed) | Classic inline, or full screen (`/tui fullscreen`) | Inline | n/a | The reference for "familiar" |
| FreeHand (`microsoft/FreeHand`, MIT, Python) | prompt_toolkit + rich | Inline live area; alternate screen with a log | In process | Ideas |
| Toad (`batrachianai/toad`, **AGPL-3.0**, Python) | Textual | Alternate screen | ACP client (one TUI for many agents) | Ideas only. Do not copy code |
| ahpc (`ahpio/ahpc`, MIT) | TextUI (pre-1.0) cell diff | Full screen | AHP over WebSocket | Not mature (10 stars) |

## Common layout and keys

All products put the transcript on top and a dock at the bottom: the composer, a status or footer line, and the open
approval or question. Overlays hold pickers (model, session) and the command menu.

Keys that most products share:

- Enter sends. Shift+Enter, Alt+Enter or Ctrl+J add a new line (FreeHand, opencode, Claude Code).
- A message sent while the agent works is queued (Claude Code, FreeHand) or steers (opencode). pi: Alt+Enter is a
  follow-up after the task.
- Esc interrupts the turn. Ctrl+C clears the input, then exits on a second press. Ctrl+D exits.
- Ctrl+O expands tool output (pi, omp, FreeHand) or opens the transcript view (Claude Code).
- Ctrl+G (or Ctrl+X E) opens `$EDITOR`.
- `/` commands, `@` file mentions, `!` shell, `?` help.
- Model picker: Ctrl+L (pi), Alt+P (FreeHand, Claude Code), `<leader>m` (opencode). Shift+Tab: permission mode (Claude
  Code), thinking level (pi), agent (opencode).
- Approval prompt: allow once, allow always, deny (with a message). opencode shows an action-specific body (a diff for an
  edit, the command for a shell call).

## pi

- Repository: `github.com/earendil-works/pi` (was `badlogic/pi-mono`), MIT, about weekly releases.
- `packages/tui/src/`: `tui-main-screen.ts` (inline, differential), `tui-alt-screen.ts` (fixed viewport, mouse wheel,
  search, prints the final document on exit), `editor-component.ts`, `keys.ts`, `keybindings.ts`, `utils.ts`
  (`visibleWidth`, `truncateToWidth`, `wrapTextWithAnsi`), `terminal-image.ts` (Kitty, iTerm2).
- Components return `render(width): string[]`; containers reuse the array when children do not change. Render requests
  coalesce to 16 ms.
- Editor: multiline, history, kill ring, undo, large-paste markers, autocomplete providers (`@` files, `/` commands).
- Themes: JSON with `vars`, hex, `oklch()`, 256-index; a `system` theme from the terminal palette (OSC 10/11/4).
- The interactive app (`packages/coding-agent/src/modes/interactive/`) is bound to `AgentSession`. Sand uses only the
  library and copies patterns: `tool-execution.ts` (per-tool call/result rendering, expand state), `footer.ts`,
  `custom-editor.ts` (key precedence).
- Native helpers in `native/` (clipboard, platform) have prebuilds for darwin, linux (x11), and win32.

## omp

- `github.com/can1357/oh-my-pi`, MIT, Bun. `@oh-my-pi/pi-tui` 19.4.2 needs Bun >= 1.4.4 and depends on `pi-wire`,
  `pi-utils`, `pi-natives`. Sand pins Bun 1.3.14 and OMP 18.22.2 (`pi-ai`, `pi-natives` embedded by
  `scripts/embed-native.ts`).
- Renderer: a `Surface` with `main` (transcript), `dock`, and `layer`; blocks settle once into native scrollback;
  `FramePlan` writer (`packages/tui/src/driver/output/writer.ts`); docs `docs/tui-core-renderer.md`.
- Themes (`docs/theme.md`): JSON, `colors` (about 60 tokens), `vars`, `terminal.ansi`, `symbols`; OSC 11 then
  `COLORFGBG` for light or dark; color depth truecolor, 256, 16.
- RPC (`--mode rpc`, `rpc-ui`): JSONL; `ready` gives `maxFrameBytes` 1 MiB for protocol 1; protocol 2 has `rpc_chunk`.
  Frames include `available_commands_update` (Sand's converter ignores it now) and `prompt` accepts images [unverified:
  field name in 18.22.2].
- Collab (`docs/collab.md`, since v18.3.0): guests render an omp host session. The host must be an omp process with the
  collab host side; the production relay is closed. A Sand bridge cannot be a host without reimplementing it. Not usable.

## opencode and OpenTUI

- `github.com/anomalyco/opencode` (was `sst/opencode`), `github.com/anomalyco/opentui`, both MIT.
- The TUI is a Solid app on OpenTUI and a typed HTTP + SSE client of `opencode serve`. The event seam is
  `packages/tui/src/context/event.ts`.
- OpenTUI: alternate screen by default; `main-screen` and `split-footer` modes; synchronized output `auto` (off for tmux,
  screen, Zellij); Bun >= 1.3.14; native packages for darwin, linux (glibc, musl), win32 (x64, arm64).
- Layout rules (`ui/layout.ts`): sidebar 42 columns; the sidebar shows automatically above 120 columns.
- One command registry feeds the palette (Ctrl+P), the `/` commands, and the key bindings.
- Server event feed drops a subscriber after 4,096 queued events; the client must reconnect and load a snapshot.

## Codex, Claude Code, FreeHand, Toad, ahpc

- Codex (`codex-rs/tui`): `insert_history.rs` writes final cells above the inline viewport with a scroll region;
  `custom_terminal.rs` forks ratatui's terminal. `styles.md` is a short style guide (semantic colors, key hints with `·`).
  The TUI talks to the app-server (`app_server_session.rs`).
- Claude Code (docs only): two renderers; fullscreen has mouse selection, wheel scroll, "N new messages", and click to
  expand. Notes: no synchronized output on tmux 3.6; a ConPTY full-repaint workaround.
- FreeHand (`src/freehand/tui.py`): a live area at the bottom (activity line, input, footer); `!cmd` adds shell output to
  the context, `!!cmd` does not; auto light or dark follows the terminal.
- Toad: maps ACP `session/update` to Textual messages (`src/toad/acp/agent.py`, `messages.py`); a permission request
  waits on a future that the UI resolves. AGPL-3.0 with a commercial license.
- ahpc: an AHP client on TextUI; conformance file lists 30 of 30 requests. Young.

## Rendering mode

- Inline (Codex, Claude Code classic, omp, pi default, FreeHand): native scrollback, search, and copy work; a written row
  cannot change. Sand's items change after they show (`item.upsert`, `draft`), so an inline client must hold each item
  until it is final.
- Full screen (opencode, Claude Code fullscreen, Toad): the app draws everything and can change any item; it must give
  scrolling, search, and copy itself. The owner chose full screen on 2026-12-03.
- Terminal test matrix that the products name: tmux (synchronized output), Zellij, ConPTY and Windows Terminal, WSL,
  macOS Terminal.app (no synchronized output), SSH.

## The pi-tui check (2026-12-03)

In `/tmp`, `bun add @earendil-works/pi-tui@1.8.0` under Bun 1.3.14. A script rendered a `Markdown` component to lines and
imported `Editor`, `TuiMainScreen`, and `ProcessTerminal`. `bun build --compile` made a linux-x64 program (94 MB) and a
windows-x64 program (98 MB); the linux program ran. Interactive use, the native clipboard helper inside a compiled
program, and the alternate screen were not tested.

## Sources

- pi: https://github.com/earendil-works/pi (`packages/tui`, `packages/coding-agent/src/modes/interactive`, `docs/usage.md`)
- omp: https://github.com/can1357/oh-my-pi (`packages/tui`, `docs/tui-core-renderer.md`, `docs/theme.md`, `docs/rpc.md`,
  `docs/collab.md`)
- opencode: https://github.com/anomalyco/opencode (`packages/tui`, `packages/server/src/event-feed.ts`)
- OpenTUI: https://github.com/anomalyco/opentui (`packages/core/src/renderer.ts`)
- Codex: https://github.com/openai/codex (`codex-rs/tui`)
- Claude Code: https://code.claude.com/docs (interactive mode, fullscreen, permissions)
- FreeHand: https://github.com/microsoft/FreeHand (`src/freehand/tui.py`, `docs/usage.md`)
- Toad: https://github.com/batrachianai/toad (`src/toad/acp/`)
- ahpc: https://github.com/ahpio/ahpc; AHP: https://microsoft.github.io/agent-host-protocol
