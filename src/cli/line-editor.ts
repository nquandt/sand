/**
 * A small raw-mode line editor for the terminal chat client (`sand chat`, `sand agent`).
 *
 * Why it exists: `readline.createInterface({ input, terminal: true })` with no `output` sets the terminal to raw
 * mode and shows nothing of what the person types (the echo is written to `output`, and there is none). With
 * `terminal: false` the echo depends on the line mode of the console, which Bun does not keep on Windows. This
 * editor does the echo itself, and it keeps the typed line below the text that the agent writes.
 *
 * The line can hold more than one line of text ("\n"): a line that ends with a backslash, and pasted text.
 * The marker of the first line is "> ", of the others ". ". The line is drawn again as a block of rows, with
 * the wrap of the terminal width counted (a row is `columns` wide).
 *
 * The pure parts (`KeyParser`, `applyKey`, `continuation`, `layout`, `clearSequence`, `PromptScreen`,
 * `interruptAction`) have tests.
 */

export type Key =
  | { type: "char"; text: string }
  /** Pasted text, literal. It can hold "\n". */
  | { type: "paste"; text: string }
  | { type: "enter" | "backspace" | "delete" | "left" | "right" | "home" | "end" | "ctrl-c" | "ctrl-d" | "ctrl-u" };

export const PASTE_START = "\x1b[200~";
export const PASTE_END = "\x1b[201~";
export const PASTE_ON = "\x1b[?2004h";
export const PASTE_OFF = "\x1b[?2004l";

const normalizeNewlines = (text: string) => text.replace(/\r\n?/g, "\n");

/** The longest suffix of `data` that is the start of `marker` (a marker that a chunk end cut). */
function partialSuffix(data: string, marker: string): string {
  for (let n = Math.min(marker.length - 1, data.length); n > 0; n--) {
    if (marker.startsWith(data.slice(data.length - n))) return data.slice(data.length - n);
  }
  return "";
}

/** The key presses in text that holds no paste markers. */
function parsePlain(chunk: string): Key[] {
  const keys: Key[] = [];
  let text = "";
  const flush = () => {
    if (text) keys.push({ type: "char", text });
    text = "";
  };
  const chars = Array.from(chunk);
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    let key: Key | null = null;
    if (c === "\r") {
      if (chars[i + 1] === "\n") i++;
      key = { type: "enter" };
    } else if (c === "\n") key = { type: "enter" };
    else if (c === "\x7f" || c === "\b") key = { type: "backspace" };
    else if (c === "\x03") key = { type: "ctrl-c" };
    else if (c === "\x04") key = { type: "ctrl-d" };
    else if (c === "\x15") key = { type: "ctrl-u" };
    else if (c === "\x01") key = { type: "home" };
    else if (c === "\x05") key = { type: "end" };
    else if (c === "\x1b") {
      // CSI ("ESC [") or SS3 ("ESC O") sequence: parameters, then one final character.
      const lead = chars[i + 1];
      if (lead !== "[" && lead !== "O") continue; // a lone Escape, or Alt+key: ignore
      let j = i + 2;
      let params = "";
      while (j < chars.length && /[0-9;]/.test(chars[j]!)) params += chars[j++];
      const final = chars[j] ?? "";
      i = j;
      key =
        final === "D" ? { type: "left" }
        : final === "C" ? { type: "right" }
        : final === "H" ? { type: "home" }
        : final === "F" ? { type: "end" }
        : final === "~" && params === "3" ? { type: "delete" }
        : final === "~" && (params === "1" || params === "7") ? { type: "home" }
        : final === "~" && (params === "4" || params === "8") ? { type: "end" }
        : null;
      if (!key) continue;
    } else if (c < " " && c !== "\t") continue; // another control character
    else {
      text += c;
      continue;
    }
    flush();
    keys.push(key);
  }
  flush();
  return pasteFallback(keys);
}

/**
 * A terminal without bracketed paste sends a paste as one chunk: text, Enter, more text. When an Enter in the
 * chunk is followed by more text, the Enters inside the chunk are literal newlines. Only an Enter at the end of
 * the chunk submits.
 */
function pasteFallback(keys: Key[]): Key[] {
  const first = keys.findIndex((k) => k.type === "enter");
  if (first < 0 || !keys.slice(first).some((k) => k.type === "char")) return keys;
  const out: Key[] = [];
  const last = keys.length - 1;
  keys.forEach((key, i) => {
    const k: Key = key.type === "enter" && i !== last ? { type: "char", text: "\n" } : key;
    const prev = out[out.length - 1];
    if (k.type === "char" && prev?.type === "char") out[out.length - 1] = { type: "char", text: prev.text + k.text };
    else out.push(k);
  });
  return out;
}

/** Keeps what a chunk end cut: a paste in progress, and a paste marker that is cut. */
export class KeyParser {
  private pasting = false;
  private carry = "";

  feed(chunk: string): Key[] {
    const keys: Key[] = [];
    let data = this.carry + chunk;
    this.carry = "";
    while (data !== "") {
      if (this.pasting) {
        const end = data.indexOf(PASTE_END);
        if (end < 0) {
          this.carry = partialSuffix(data, PASTE_END);
          this.paste(keys, data.slice(0, data.length - this.carry.length));
          return keys;
        }
        this.paste(keys, data.slice(0, end));
        this.pasting = false;
        data = data.slice(end + PASTE_END.length);
      } else {
        const start = data.indexOf(PASTE_START);
        if (start < 0) {
          this.carry = partialSuffix(data, PASTE_START);
          keys.push(...parsePlain(data.slice(0, data.length - this.carry.length)));
          return keys;
        }
        keys.push(...parsePlain(data.slice(0, start)));
        this.pasting = true;
        data = data.slice(start + PASTE_START.length);
      }
    }
    return keys;
  }

  private paste(keys: Key[], raw: string): void {
    const text = Array.from(normalizeNewlines(raw)).filter((c) => c >= " " || c === "\n" || c === "\t").join("");
    if (text) keys.push({ type: "paste", text });
  }
}

/** The key presses in one chunk of raw input (a new parser; the editor keeps one parser across chunks). */
export function parseKeys(chunk: string): Key[] {
  return new KeyParser().feed(chunk);
}

export interface LineState { text: string; cursor: number }
export type KeyAction = "submit" | "interrupt" | "eof" | undefined;

/** The result of one key press on the line. Text and cursor are counted in code points. */
export function applyKey(state: LineState, key: Key): { state: LineState; action?: KeyAction } {
  const chars = Array.from(state.text);
  const at = state.cursor;
  const set = (next: string[], cursor: number) => ({ state: { text: next.join(""), cursor } });
  switch (key.type) {
    case "char":
    case "paste": {
      const add = Array.from(key.text);
      return set([...chars.slice(0, at), ...add, ...chars.slice(at)], at + add.length);
    }
    case "enter": return { state, action: "submit" };
    case "ctrl-c": return { state, action: "interrupt" };
    case "ctrl-d":
      if (chars.length === 0) return { state, action: "eof" };
      return at < chars.length ? set([...chars.slice(0, at), ...chars.slice(at + 1)], at) : { state };
    case "backspace": return at > 0 ? set([...chars.slice(0, at - 1), ...chars.slice(at)], at - 1) : { state };
    case "delete": return at < chars.length ? set([...chars.slice(0, at), ...chars.slice(at + 1)], at) : { state };
    case "left": return { state: { ...state, cursor: Math.max(0, at - 1) } };
    case "right": return { state: { ...state, cursor: Math.min(chars.length, at + 1) } };
    case "home": return { state: { ...state, cursor: 0 } };
    case "end": return { state: { ...state, cursor: chars.length } };
    case "ctrl-u": return set(chars.slice(at), 0);
  }
}

/** A submitted line that ends with a backslash continues on the next line: the backslash becomes the line break. */
export function continuation(line: string): { continues: boolean; text: string } {
  return line.endsWith("\\") ? { continues: true, text: `${line.slice(0, -1)}\n` } : { continues: false, text: line };
}

export const PROMPT = "> ";
export const CONTINUE_PROMPT = ". ";
export const DEFAULT_COLUMNS = 80;

/** The rows that a line of `width` characters takes. A line that is exactly one row wide takes one row. */
export function rowCount(width: number, columns: number): number {
  return Math.max(1, Math.ceil(width / Math.max(1, columns)));
}

/** The escape text that goes from the cursor (on row `cursorRow` of a drawn block) to the first column of the block, and clears it. */
export function clearSequence(cursorRow: number): string {
  return `\r${cursorRow > 0 ? `\x1b[${cursorRow}A` : ""}\x1b[J`;
}

export interface Layout {
  /** The text to write: the marker of each line and the text, with "\r\n" between the lines. */
  body: string;
  /** The rows of the block. */
  rows: number;
  /** The row of the cursor after the block is drawn and the cursor is placed. */
  cursorRow: number;
  /** The text that moves the cursor from the end of the body to its place (empty when it is at the end). */
  place: string;
}

/** The block of a line: the rows that it takes at `columns`, and where the cursor is. */
export function layout(marker: string, state: LineState, columns: number): Layout {
  const lines = state.text.split("\n").map((l) => Array.from(l));
  let rows = 0;
  let cursorRow = -1;
  let col = 0;
  let index = 0; // the position of the start of the line, in code points
  lines.forEach((line, i) => {
    const prefix = (i === 0 ? marker : CONTINUE_PROMPT).length;
    if (cursorRow < 0 && state.cursor <= index + line.length) {
      const abs = prefix + (state.cursor - index);
      // The end of a line that fills a row exactly is still on that row.
      const row = abs > 0 && abs % columns === 0 && state.cursor === index + line.length ? abs / columns - 1 : Math.floor(abs / columns);
      cursorRow = rows + row;
      col = Math.min(abs - row * columns, columns - 1);
    }
    rows += rowCount(prefix + line.length, columns);
    index += line.length + 1;
  });
  const total = Array.from(state.text).length;
  const body = lines.map((l, i) => (i === 0 ? marker : CONTINUE_PROMPT) + l.join("")).join("\r\n");
  if (state.cursor >= total) return { body, rows, cursorRow: rows - 1, place: "" };
  const up = rows - 1 - cursorRow;
  return { body, rows, cursorRow, place: `${up > 0 ? `\x1b[${up}A` : ""}\r${col > 0 ? `\x1b[${col}C` : ""}` };
}

/**
 * What is on the screen. The editor writes everything through it. Text of the agent goes above the typed line:
 * the block of the line is cleared, the text is written, and the block is drawn again. When the agent has
 * written half a line (a streamed draft), the line stays hidden until the text reaches a line end.
 */
export class PromptScreen {
  /** The block that is on the screen now, or null. */
  private drawn: { marker: string; state: LineState } | null = null;
  private atLineStart = true;
  private active = false;
  marker = PROMPT;
  state: LineState = { text: "", cursor: 0 };

  constructor(private readonly out: (text: string) => void, private readonly columns: () => number = () => DEFAULT_COLUMNS) {}

  /** Show the marker and the line (the client waits for input). */
  start(): void {
    this.active = true;
    this.draw();
  }

  /** Erase the marker and the line. */
  stop(): void {
    this.clear();
    this.active = false;
  }

  /** Text of the agent. */
  write(text: string): void {
    if (text === "") return;
    this.clear();
    this.out(text);
    this.atLineStart = text.endsWith("\n");
    if (this.active) this.draw();
  }

  /** The line changed (a key press): draw it, or only keep it when the agent text holds the line. */
  update(state: LineState, marker = this.marker): void {
    this.state = state;
    this.marker = marker;
    if (this.active) this.draw();
  }

  /** The width of the terminal changed: the terminal wrapped the block again. Clear it with the new width and draw it. */
  redraw(): void {
    if (this.active) this.draw();
  }

  private clear(): void {
    if (!this.drawn) return;
    this.out(clearSequence(layout(this.drawn.marker, this.drawn.state, this.columns()).cursorRow));
    this.drawn = null;
  }

  private draw(): void {
    this.clear();
    if (!this.atLineStart) return; // a streamed draft is on this line: wait for its end
    const block = layout(this.marker, this.state, this.columns());
    this.out(block.body + block.place);
    this.drawn = { marker: this.marker, state: this.state };
  }
}

/** The decision of a Ctrl+C: the first one in a turn stops the turn. A second one within the window, or one at idle, exits. */
export function interruptAction(running: boolean, lastInterruptAt: number | null, now: number, windowMs = 2000): "interrupt" | "exit" {
  if (!running) return "exit";
  return lastInterruptAt !== null && now - lastInterruptAt <= windowMs ? "exit" : "interrupt";
}

export interface EditorInput {
  setEncoding?(encoding: BufferEncoding): unknown;
  setRawMode?(mode: boolean): unknown;
  on(event: "data" | "end", listener: (chunk: any) => void): unknown;
  off?(event: "data" | "end", listener: (chunk: any) => void): unknown;
  resume?(): unknown;
  pause?(): unknown;
}

export interface EditorOptions {
  /** The width of the terminal now (process.stdout.columns). The default is 80. */
  columns?: () => number | undefined;
  /** Restore the terminal when the process exits, also on a crash. */
  guardExit?: boolean;
}

/**
 * The editor on a terminal. `lines` yields each finished prompt (a line with its backslash continuations
 * or pasted line breaks as "\n"). `write` shows text above the line. `onInterrupt` gets a Ctrl+C. Ctrl+D at an
 * empty line, or `close()`, ends `lines`. Call `redraw()` when the terminal is resized.
 */
export class LineEditor {
  private readonly screen: PromptScreen;
  private readonly parser = new KeyParser();
  private state: LineState = { text: "", cursor: 0 };
  private readonly queue: string[] = [];
  private wake: (() => void) | null = null;
  private closed = false;
  private readonly guarded: boolean;
  private interrupt: () => void = () => this.close();
  private readonly onData = (chunk: string | Uint8Array) => this.feed(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
  private readonly onEnd = () => this.close();
  private readonly onExit = () => this.restore();

  constructor(private readonly input: EditorInput, private readonly out: (text: string) => void, options: EditorOptions = {}) {
    this.screen = new PromptScreen(out, () => {
      const columns = options.columns?.();
      return columns && columns > 0 ? columns : DEFAULT_COLUMNS;
    });
    this.guarded = options.guardExit === true;
    input.setRawMode?.(true);
    input.setEncoding?.("utf8");
    input.on("data", this.onData);
    input.on("end", this.onEnd);
    input.resume?.();
    if (this.guarded) process.once("exit", this.onExit);
    out(PASTE_ON);
    this.screen.start();
  }

  onInterrupt(handler: () => void): void {
    this.interrupt = handler;
  }

  write = (text: string): void => {
    if (!this.closed) this.screen.write(text);
  };

  redraw(): void {
    if (!this.closed) this.screen.redraw();
  }

  /** Handle raw input. The tests of the editor call it with a fake terminal. */
  feed(chunk: string): void {
    for (const key of this.parser.feed(chunk)) {
      if (this.closed) return;
      const result = applyKey(this.state, key);
      this.state = result.state;
      if (result.action === "submit") this.submit();
      else if (result.action === "interrupt") this.interrupt();
      else if (result.action === "eof") this.close();
      else this.screen.update(this.state);
    }
  }

  private submit(): void {
    const typed = continuation(this.state.text);
    if (typed.continues) {
      // The backslash becomes a line break; the line goes on in the next row with the marker ". ".
      this.state = { text: typed.text, cursor: Array.from(typed.text).length };
      this.screen.update(this.state);
      return;
    }
    this.state = { text: "", cursor: 0 };
    this.screen.update(this.state); // the typed line goes; the agent shows the prompt as an item
    this.queue.push(typed.text);
    this.wake?.();
  }

  /** Give the terminal back: bracketed paste off, raw mode off. Also called at the exit of the process. */
  private restore(): void {
    this.out(PASTE_OFF);
    this.input.setRawMode?.(false);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.screen.stop();
    this.input.off?.("data", this.onData);
    this.input.off?.("end", this.onEnd);
    if (this.guarded) process.off("exit", this.onExit);
    this.restore();
    this.input.pause?.();
    this.wake?.();
  }

  get lines(): AsyncIterable<string> {
    const self = this;
    return {
      async *[Symbol.asyncIterator]() {
        while (true) {
          const line = self.queue.shift();
          if (line !== undefined) { yield line; continue; }
          if (self.closed) return;
          await new Promise<void>((resolve) => (self.wake = resolve));
          self.wake = null;
        }
      },
    };
  }
}
