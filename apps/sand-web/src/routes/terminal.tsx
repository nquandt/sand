// The terminal of a sandbox: xterm.js and the terminal WebSocket of the control plane (src/control/terminal.ts).
// The same behavior as the old page (src/web/index.html): the keys row, the text box for a phone, the touch scroll,
// and a banner when the program or the connection stops.
import { useEffect, useRef, useState } from "react";
import { useParams, useSearch } from "@tanstack/react-router";
import { Keyboard, RotateCcw, SendHorizontal } from "lucide-react";
import type { Terminal } from "@xterm/xterm";
import { api } from "@/api.ts";
import type { TerminalCommand, TerminalConnection } from "@sand/client-core/types.ts";
import { useQuery } from "@tanstack/react-query";
import { sandboxesQuery, sessionQuery } from "@sand/ui-session/lib/queries.ts";
import { usePageActive } from "@sand/ui-session/lib/page-activity.ts";
import { useTheme } from "@sand/ui-session/lib/theme.ts";
import { cn } from "@sand/ui-session/lib/utils.ts";
import { PageHeader } from "@/components/shell.tsx";
import { BackendLabel } from "@sand/ui-session/components/status.tsx";
import { Button } from "@sand/ui-session/components/ui/button.tsx";
import { EmptyState, LoadingState } from "@sand/ui-session/components/app-state.tsx";

/** "/s/$id/terminal": a terminal on the sandbox of a session. Default: a shell. */
export function SessionTerminalPage() {
  const { id } = useParams({ from: "/s/$id/terminal" });
  const { command = "shell" } = useSearch({ from: "/s/$id/terminal" });
  // The cached session (the route loader filled it): the title and the sandbox show at once.
  const query = useQuery(sessionQuery(api, id));
  if (query.isPending) return <Wait />;
  if (query.isError) return <Note text={query.error.message} />;
  if (!query.data) return <Note text={`No session with the ID ${id}.`} />;
  const s = query.data.snapshot.session;
  if (!s.sandboxId) return <Note text="This session has no sandbox now. Start the session again, then open the terminal." />;
  return <TerminalView title={`${command === "agent" ? "Agent" : "Shell"} · ${s.title}`} sandboxId={s.sandboxId} command={command}
    sub={<BackendLabel backend={s.backend} />} />;
}

/** "/sandboxes/$id/terminal": a terminal from the Sandboxes page. Default: the agent. */
export function SandboxTerminalPage() {
  const { id } = useParams({ from: "/sandboxes/$id/terminal" });
  const { command = "agent" } = useSearch({ from: "/sandboxes/$id/terminal" });
  const query = useQuery(sandboxesQuery(api));
  if (query.isPending) return <Wait />;
  if (query.isError) return <Note text={query.error.message} />;
  const box = query.data.sandboxes.find((s) => s.id === id);
  if (!box) return <Note text={`No sandbox with the ID ${id}.`} />;
  return <TerminalView title={`${box.name} · ${command}`} sandboxId={id} command={command} sub={<BackendLabel backend={box.backend} />} />;
}

const Wait = () => <LoadingState label="Loading…" className="flex h-full items-center justify-center" />;
const Note = ({ text }: { text: string }) => (
  <div className="flex h-full min-h-0 flex-col"><PageHeader back title="Terminal" /><EmptyState className="p-6 text-left text-sm text-foreground">{text}</EmptyState></div>
);

/** The keys that a phone keyboard does not have. */
const KEYS: [string, string][] = [
  ["Esc", "\x1b"], ["Tab", "\t"], ["Ctrl-C", "\x03"], ["↑", "\x1b[A"], ["↓", "\x1b[B"], ["←", "\x1b[D"], ["→", "\x1b[C"],
  ["Enter", "\r"], ["Shift-Tab", "\x1b[Z"], ["Ctrl-D", "\x04"],
];

const THEMES = {
  dark: { background: "#16171a", foreground: "#e6e6e6", cursor: "#e8c070", selectionBackground: "#3a3d44" },
  light: { background: "#fbfbfc", foreground: "#1f2023", cursor: "#9a6b00", selectionBackground: "#d8dce4", black: "#1f2023", green: "#2a7a3b", blue: "#2456b3", cyan: "#1d7a86", yellow: "#8a6100", red: "#b42318" },
};

type Phase = "connecting" | "open" | "ended";

/**
 * An open terminal keeps the control plane and the sandbox awake. After this long out of use (hidden, or no input for
 * 15 minutes), the page closes it; it connects again when the page is in use again. A short switch to another tab
 * keeps the shell.
 */
const TERMINAL_OUT_OF_USE_MS = 5 * 60_000;

export function TerminalView({ title, sub, sandboxId, command }: { title: string; sub?: React.ReactNode; sandboxId: string; command: TerminalCommand }) {
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<{ fit(): void } | null>(null);
  const conn = useRef<TerminalConnection | null>(null);
  const { resolved } = useTheme();
  const [ready, setReady] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<Phase>("connecting");
  const [banner, setBanner] = useState<{ text: string; error?: boolean } | null>(null);
  const active = usePageActive();
  const [paused, setPaused] = useState(false);
  const coarse = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  const send = (data: string) => conn.current?.send(data);

  // The terminal: one for the life of the page.
  useEffect(() => {
    let disposed = false;
    let cleanup = () => {};
    void Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]).then(([{ Terminal }, { FitAddon }]) => {
      if (disposed || !host.current) return;
      const term = new Terminal({
        fontFamily: '"JetBrains Mono", "Cascadia Code", Menlo, Consolas, monospace', fontSize: coarse ? 12 : 13,
        cursorBlink: true, scrollback: 5000, theme: document.documentElement.classList.contains("dark") ? THEMES.dark : THEMES.light,
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(host.current);
      fit.fit();
      const input = term.onData((d) => conn.current?.send(d));
      const size = term.onResize(({ cols, rows }) => conn.current?.resize(cols, rows));
      const ro = new ResizeObserver(() => fit.fit());
      ro.observe(host.current);
      const untouch = touchScroll(host.current, term, (d) => conn.current?.send(d));
      termRef.current = term;
      fitRef.current = fit;
      // On a phone, the text box is the input. A touch on the screen must not open the keyboard.
      if (!coarse) term.focus();
      setReady(true);
      cleanup = () => { untouch(); ro.disconnect(); input.dispose(); size.dispose(); term.dispose(); termRef.current = null; };
    });
    return () => { disposed = true; cleanup(); };
  }, [coarse]);

  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = resolved === "dark" ? THEMES.dark : THEMES.light;
  }, [resolved, ready]);

  // Out of use for a time: close the connection. In use again: a new connection.
  useEffect(() => {
    if (active) {
      if (paused) {
        setPaused(false);
        setAttempt((n) => n + 1);
      }
      return;
    }
    const timer = setTimeout(() => setPaused(true), TERMINAL_OUT_OF_USE_MS);
    return () => clearTimeout(timer);
  }, [active, paused]);

  // The connection: a new one for each attempt.
  useEffect(() => {
    const term = termRef.current;
    if (!ready || !term) return;
    if (paused) {
      setPhase("ended");
      setBanner({ text: command === "agent"
        ? "Closed while the page was out of use, so that the service and the sandbox can sleep. The agent continues in the sandbox. It connects again when you use the page."
        : "Closed while the page was out of use, so that the service and the sandbox can sleep. The shell stopped. A new shell starts when you use the page." });
      return;
    }
    if (attempt > 0) term.reset();
    fitRef.current?.fit();
    setPhase("connecting");
    setBanner(null);
    let exited = false;
    let failed = false;
    let live = true;
    const c = api.openTerminal(sandboxId, command, { cols: term.cols, rows: term.rows }, {
      onOpen: () => { if (live) setPhase("open"); },
      onData: (bytes) => term.write(bytes),
      onExit: (code) => {
        exited = true;
        if (live) setBanner({ text: command === "agent" ? "Disconnected. The agent continues in the sandbox." : `The shell stopped (exit code ${code}).` });
      },
      onError: (message) => {
        failed = true;
        if (live) setBanner({ text: message, error: true });
      },
      onClose: () => {
        if (!live) return;
        setPhase("ended");
        if (!exited && !failed) setBanner({ text: command === "agent" ? "The connection stopped. The agent continues in the sandbox." : "The connection stopped." });
      },
    });
    conn.current = c;
    return () => { live = false; c.close(); if (conn.current === c) conn.current = null; };
  }, [ready, attempt, sandboxId, command, paused]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader back title={title} sub={sub}
        actions={<>
          <span className="hidden items-center gap-1.5 text-[11px] text-muted-foreground sm:flex" data-testid="terminal-state">
            <span className={cn("size-1.5 rounded-full", phase === "open" ? "bg-ok" : phase === "connecting" ? "bg-warn" : "bg-muted-foreground")} />
            {phase === "open" ? "Connected" : phase === "connecting" ? "Connecting…" : "Not connected"}
          </span>
        </>} />
      {banner && (
        <div role="status" className={cn("flex items-center gap-2 border-b border-border px-3 py-1.5 text-[13px]", banner.error ? "bg-danger-bg text-danger" : "bg-muted")}>
          <span className="flex-1">{banner.text}</span>
          {phase === "ended" && <Button size="sm" variant="outline" onClick={() => setAttempt((n) => n + 1)}><RotateCcw />Connect again</Button>}
        </div>
      )}
      <div className="min-h-0 flex-1 bg-[#fbfbfc] p-2 dark:bg-[#16171a]">
        <div ref={host} className="h-full w-full" data-testid="terminal" />
      </div>
      <div className="flex shrink-0 gap-1 overflow-x-auto border-t border-border px-2 py-1.5" aria-label="Terminal keys">
        <Button size="sm" variant="ghost" aria-label="Keyboard" className="shrink-0" onPointerDown={(e) => e.preventDefault()} onClick={() => termRef.current?.focus()}>
          <Keyboard />
        </Button>
        {KEYS.map(([label, data]) => (
          // pointerdown: keep the focus where it is, thus the on-screen keyboard does not open or close.
          <Button key={label} size="sm" variant="subtle" className="min-w-9 shrink-0 font-mono" onPointerDown={(e) => e.preventDefault()} onClick={() => send(data)}>{label}</Button>
        ))}
      </div>
      {coarse && <Composer send={send} />}
    </div>
  );
}

/** The text box of a phone. The text goes as a paste, thus a new line in it does not send a part of the message. */
function Composer({ send }: { send: (data: string) => void }) {
  const [text, setText] = useState("");
  const submit = () => {
    const value = text;
    setText("");
    if (value) send(value.includes("\n") ? `\x1b[200~${value.replace(/\r?\n/g, "\r")}\x1b[201~` : value);
    setTimeout(() => send("\r"), value ? 120 : 0);
  };
  return (
    <form className="flex shrink-0 items-end gap-2 border-t border-border p-2" onSubmit={(e) => { e.preventDefault(); submit(); }}>
      <textarea value={text} onChange={(e) => setText(e.target.value)} rows={Math.min(5, text.split("\n").length)} placeholder="Type, then send"
        aria-label="Terminal input" className="min-h-9 flex-1 resize-none rounded-md border border-border bg-background px-2 py-1.5 text-base outline-none focus:border-ring" />
      <Button type="submit" size="icon" aria-label="Send"><SendHorizontal /></Button>
    </form>
  );
}

/**
 * The scroll with a finger. xterm.js moves about one line for each move of the finger, thus the page does the
 * scroll: the text follows the finger and continues for a short time after the finger goes up. A full-screen
 * program has no history in the terminal: it gets the mouse wheel, or the arrow keys.
 */
function touchScroll(element: HTMLElement, term: Terminal, send: (data: string) => void): () => void {
  const scroll = (lines: number) => {
    if (!lines) return;
    if (term.buffer.active.type !== "alternate") return term.scrollLines(lines);
    const count = Math.min(Math.abs(lines), 20);
    const one = term.modes.mouseTrackingMode !== "none"
      ? `\x1b[<${lines < 0 ? 64 : 65};1;1M`
      : `\x1b${term.modes.applicationCursorKeysMode ? "O" : "["}${lines < 0 ? "A" : "B"}`;
    send(one.repeat(count));
  };
  let last: number | null = null, rest = 0, speed = 0, time = 0, frame = 0;
  const lineHeight = () => (element.querySelector(".xterm-screen")?.clientHeight || element.clientHeight) / term.rows || 16;
  const move = (pixels: number) => {
    rest += pixels;
    const lines = Math.trunc(rest / lineHeight());
    rest -= lines * lineHeight();
    scroll(lines);
  };
  const start = (e: TouchEvent) => {
    cancelAnimationFrame(frame);
    if (e.touches.length !== 1) { last = null; return; }
    last = e.touches[0]!.clientY; rest = 0; speed = 0; time = performance.now();
  };
  const touchMove = (e: TouchEvent) => {
    if (last === null || e.touches.length !== 1) return;
    e.preventDefault();
    e.stopPropagation();
    const y = e.touches[0]!.clientY, now = performance.now();
    const delta = last - y;
    speed = 0.7 * speed + 0.3 * (delta / Math.max(now - time, 1));
    last = y; time = now;
    move(delta);
  };
  const end = () => {
    if (last === null) return;
    last = null;
    if (performance.now() - time > 80 || Math.abs(speed) < 0.3) return;
    let before = performance.now();
    const glide = (now: number) => {
      const elapsed = Math.min(now - before, 50);
      before = now;
      move(speed * elapsed);
      speed *= Math.pow(0.996, elapsed);
      if (Math.abs(speed) > 0.05) frame = requestAnimationFrame(glide);
    };
    frame = requestAnimationFrame(glide);
  };
  const options = { capture: true, passive: false } as const;
  element.style.touchAction = "none";
  element.addEventListener("touchstart", start, options);
  element.addEventListener("touchmove", touchMove, options);
  element.addEventListener("touchend", end, options);
  return () => {
    cancelAnimationFrame(frame);
    element.removeEventListener("touchstart", start, options);
    element.removeEventListener("touchmove", touchMove, options);
    element.removeEventListener("touchend", end, options);
  };
}
