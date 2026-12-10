import { describe, expect, test } from "bun:test";
import {
  applyKey, clearSequence, continuation, interruptAction, KeyParser, layout, LineEditor, parseKeys, PASTE_END, PASTE_OFF, PASTE_ON, PASTE_START,
  PromptScreen, rowCount, type LineState,
} from "../src/cli/line-editor.ts";

const BS = String.fromCharCode(92);
const type = (text: string, state: LineState = { text: "", cursor: 0 }) => {
  let current = state;
  for (const key of parseKeys(text)) current = applyKey(current, key).state;
  return current;
};
const at = (text: string): LineState => ({ text, cursor: Array.from(text).length });

describe("parseKeys", () => {
  test("text and Enter", () => {
    expect(parseKeys("ab\r")).toEqual([{ type: "char", text: "ab" }, { type: "enter" }]);
    expect(parseKeys("ab\r\n")).toEqual([{ type: "char", text: "ab" }, { type: "enter" }]);
  });
  test("control keys and arrows", () => {
    expect(parseKeys("\x03\x04\x7f\x1b[D\x1b[C\x1b[H\x1b[F\x1b[3~\x1bOH").map((k) => k.type)).toEqual([
      "ctrl-c", "ctrl-d", "backspace", "left", "right", "home", "end", "delete", "home",
    ]);
  });
  test("unknown escapes and lone Escape are dropped, text stays", () => {
    expect(parseKeys("a\x1b[Zb\x1bc")).toEqual([{ type: "char", text: "abc" }]);
  });
});

describe("paste", () => {
  test("bracketed paste: the text is literal, with newlines, CRLF and CR normalized", () => {
    expect(parseKeys(`${PASTE_START}one\r\ntwo\rthree\nfour${PASTE_END}`)).toEqual([{ type: "paste", text: "one\ntwo\nthree\nfour" }]);
  });
  test("bracketed paste: an Enter after the paste submits it", () => {
    expect(parseKeys(`${PASTE_START}a\nb${PASTE_END}\r`)).toEqual([{ type: "paste", text: "a\nb" }, { type: "enter" }]);
  });
  test("bracketed paste split across chunks, also inside a marker", () => {
    const parser = new KeyParser();
    const keys = [
      ...parser.feed(`x${PASTE_START.slice(0, 3)}`), // the start marker is cut
      ...parser.feed(`${PASTE_START.slice(3)}first\nse`),
      ...parser.feed(`cond${PASTE_END.slice(0, 2)}`), // the end marker is cut
      ...parser.feed(`${PASTE_END.slice(2)}\r`),
    ];
    let state: LineState = { text: "", cursor: 0 };
    let submits = 0;
    for (const key of keys) {
      const r = applyKey(state, key);
      state = r.state;
      if (r.action === "submit") submits++;
    }
    expect(state.text).toBe("xfirst\nsecond");
    expect(submits).toBe(1); // only the Enter after the paste
  });
  test("fallback: newlines inside a chunk that has more text are literal; an Enter at the end submits", () => {
    expect(parseKeys("line1\r\nline2\r\nline3\r")).toEqual([{ type: "char", text: "line1\nline2\nline3" }, { type: "enter" }]);
    expect(parseKeys("line1\nline2")).toEqual([{ type: "char", text: "line1\nline2" }]);
  });
  test("fallback: a single typed Enter still submits, and a chunk of Enters submits each", () => {
    expect(parseKeys("hi\r")).toEqual([{ type: "char", text: "hi" }, { type: "enter" }]);
    expect(parseKeys("\r\r").map((k) => k.type)).toEqual(["enter", "enter"]);
  });
  test("paste into the line at the cursor", () => {
    expect(applyKey({ text: "ab", cursor: 1 }, { type: "paste", text: "x\ny" }).state).toEqual({ text: "ax\nyb", cursor: 4 });
  });
});

describe("applyKey", () => {
  test("typing, cursor movement, and insertion", () => {
    expect(type("abc")).toEqual({ text: "abc", cursor: 3 });
    expect(type("abc\x1b[D\x1b[Dx")).toEqual({ text: "axbc", cursor: 2 });
    expect(type("abc\x01x")).toEqual({ text: "xabc", cursor: 1 });
  });
  test("Backspace and Delete", () => {
    expect(type("abc\x7f")).toEqual({ text: "ab", cursor: 2 });
    expect(type("\x7f")).toEqual({ text: "", cursor: 0 });
    expect(type("abc\x01\x1b[3~")).toEqual({ text: "bc", cursor: 0 });
  });
  test("Ctrl+U erases before the cursor", () => {
    expect(type("abc\x1b[D\x15")).toEqual({ text: "c", cursor: 0 });
  });
  test("code points are one position", () => {
    expect(type("a😀\x7f")).toEqual({ text: "a", cursor: 1 });
  });
  test("actions", () => {
    expect(applyKey({ text: "", cursor: 0 }, { type: "ctrl-d" }).action).toBe("eof");
    expect(applyKey({ text: "a", cursor: 0 }, { type: "ctrl-d" }).state.text).toBe("");
    expect(applyKey({ text: "a", cursor: 1 }, { type: "ctrl-c" }).action).toBe("interrupt");
    expect(applyKey({ text: "a", cursor: 1 }, { type: "enter" }).action).toBe("submit");
  });
});

test("continuation: a trailing backslash becomes a line break", () => {
  expect(continuation(`one ${BS}`)).toEqual({ continues: true, text: "one \n" });
  expect(continuation("one")).toEqual({ continues: false, text: "one" });
});

test("interruptAction", () => {
  expect(interruptAction(false, null, 1000)).toBe("exit");
  expect(interruptAction(true, null, 1000)).toBe("interrupt");
  expect(interruptAction(true, 1000, 2500)).toBe("exit");
  expect(interruptAction(true, 1000, 3500)).toBe("interrupt");
});

describe("rows and clear sequence", () => {
  test("row count", () => {
    expect(rowCount(0, 80)).toBe(1);
    expect(rowCount(79, 80)).toBe(1);
    expect(rowCount(80, 80)).toBe(1); // exactly one row wide
    expect(rowCount(81, 80)).toBe(2);
    expect(rowCount(202, 80)).toBe(3);
  });
  test("200 characters at 80 columns: marker + text is 202, three rows, the cursor on the last", () => {
    const block = layout("> ", at("x".repeat(200)), 80);
    expect(block.rows).toBe(3);
    expect(block.cursorRow).toBe(2);
    expect(block.place).toBe("");
    expect(clearSequence(block.cursorRow)).toBe("\r\x1b[2A\x1b[J");
  });
  test("a line exactly 80 wide is one row", () => {
    const block = layout("> ", at("x".repeat(78)), 80);
    expect(block.rows).toBe(1);
    expect(clearSequence(block.cursorRow)).toBe("\r\x1b[J");
    expect(layout("> ", at("x".repeat(79)), 80).rows).toBe(2);
  });
  test("a new line after a break has its own marker and rows", () => {
    const block = layout("> ", at(`a\n${"y".repeat(100)}`), 80);
    expect(block.body).toBe(`> a\r\n. ${"y".repeat(100)}`);
    expect(block.rows).toBe(1 + 2);
    expect(block.cursorRow).toBe(2);
  });
  test("the cursor inside the text: move up and to its column", () => {
    const block = layout("> ", { text: "x".repeat(200), cursor: 10 }, 80);
    expect(block.cursorRow).toBe(0);
    expect(block.place).toBe("\x1b[2A\r\x1b[12C");
  });
});

describe("PromptScreen redraw", () => {
  const screenAt = (columns: { n: number }) => {
    let out = "";
    const screen = new PromptScreen((t) => (out += t), () => columns.n);
    return { screen, out: () => out, reset: () => (out = "") };
  };
  test("agent text goes above the typed line, which is drawn again", () => {
    const s = screenAt({ n: 80 });
    s.screen.start();
    s.screen.update(at("hel"));
    s.reset();
    s.screen.write("agent says hi\n");
    expect(s.out()).toBe("\r\x1b[Jagent says hi\n> hel");
  });
  test("a long typed line is cleared over all its rows before agent text and before the next draw", () => {
    const s = screenAt({ n: 80 });
    s.screen.start();
    s.screen.update(at("x".repeat(200)));
    s.reset();
    s.screen.write("hi\n");
    expect(s.out()).toBe(`\r\x1b[2A\x1b[Jhi\n> ${"x".repeat(200)}`);
    s.reset();
    s.screen.update(at("")); // submit: the line is cleared and the marker comes back
    expect(s.out()).toBe("\r\x1b[2A\x1b[J> ");
  });
  test("a resize: the block is cleared with the new width, then drawn", () => {
    const columns = { n: 80 };
    const s = screenAt(columns);
    s.screen.start();
    s.screen.update(at("x".repeat(300))); // 302 wide: 4 rows at 80
    columns.n = 150; // the terminal reflows to 3 rows
    s.reset();
    s.screen.redraw();
    expect(s.out()).toBe(`\r\x1b[2A\x1b[J> ${"x".repeat(300)}`);
  });
  test("a streamed half line holds the prompt until a line end", () => {
    const s = screenAt({ n: 80 });
    s.screen.start();
    s.screen.write("partial");
    s.reset();
    s.screen.update(at("x"));
    expect(s.out()).toBe(""); // no echo into the agent line
    s.screen.write(" more\n");
    expect(s.out()).toBe(" more\n> x");
  });
  test("the cursor is moved back when it is not at the end", () => {
    expect(layout("> ", { text: "abc", cursor: 1 }, 80).place).toBe("\r\x1b[3C");
  });
});

describe("LineEditor with a fake terminal", () => {
  function fake(columns?: () => number | undefined) {
    const handlers: Record<string, (c: any) => void> = {};
    const raw: boolean[] = [];
    const input = { setRawMode: (m: boolean) => raw.push(m), setEncoding() {}, on: (e: string, h: any) => (handlers[e] = h), off() {}, resume() {}, pause() {} };
    let out = "";
    const editor = new LineEditor(input, (t) => (out += t), { columns });
    return { editor, raw, key: (s: string) => handlers.data!(s), out: () => out };
  }
  test("keystrokes echo before Enter; bracketed paste is on at the start and off at the close", () => {
    const t = fake();
    expect(t.raw).toEqual([true]);
    expect(t.out().startsWith(PASTE_ON)).toBe(true);
    t.key("h");
    expect(t.out()).toContain("> h");
    t.key("i");
    expect(t.out()).toContain("> hi");
    t.editor.close();
    expect(t.out().endsWith(PASTE_OFF)).toBe(true);
    expect(t.raw).toEqual([true, false]);
  });
  test("a backslash and Enter continue the prompt with the marker; Enter sends both lines", async () => {
    const t = fake();
    const got: string[] = [];
    const reading = (async () => { for await (const l of t.editor.lines) got.push(l); })();
    t.key(`one${BS}`);
    t.key("\r");
    expect(t.out()).toContain("\r\n. "); // the continuation marker
    t.key("two\r");
    t.key("\x04"); // Ctrl+D at an empty line ends
    await reading;
    expect(got).toEqual(["one\ntwo"]);
  });
  test("a bracketed paste of three lines is one prompt, shown with the continuation markers", async () => {
    const t = fake();
    const got: string[] = [];
    const reading = (async () => { for await (const l of t.editor.lines) got.push(l); })();
    t.key(`${PASTE_START}a\nb`);
    t.key(`\nc${PASTE_END}`);
    expect(got).toEqual([]); // the newlines did not submit
    expect(t.out()).toContain("> a\r\n. b\r\n. c");
    t.key("\r");
    t.key("\x04");
    await reading;
    expect(got).toEqual(["a\nb\nc"]);
  });
  test("a long typed line is erased over its rows when the line is sent", () => {
    const t = fake(() => 80);
    t.key("x".repeat(200));
    t.key("\r");
    expect(t.out().endsWith("\r\x1b[2A\x1b[J> ")).toBe(true);
  });
  test("Ctrl+C calls the handler; the default closes", async () => {
    const t = fake();
    let n = 0;
    t.editor.onInterrupt(() => n++);
    t.key("\x03");
    expect(n).toBe(1);
    const u = fake();
    u.key("\x03");
    const ended: string[] = [];
    for await (const l of u.editor.lines) ended.push(l);
    expect(ended).toEqual([]);
  });
});
