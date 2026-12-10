import { describe, expect, test } from "bun:test";
import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { codeBlockText, copyCodeBlock, copyText, COPIED_MS, type ClipboardEnv, type CodeCopyButton, type Schedule } from "../src/lib/clipboard.ts";
import { renderMarkdown } from "../src/lib/markdown.tsx";
import { CopyButton, copyWithFeedback } from "../src/components/copy-button.tsx";

// Theme initialization (transcript.tsx imports it) reads browser globals: load the transcript only after these shims.
const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
const media = { matches: false, addEventListener: () => {}, removeEventListener: () => {} };
Object.defineProperty(globalThis, "window", { configurable: true, value: { matchMedia: () => media } });
Object.defineProperty(globalThis, "document", { configurable: true, value: { documentElement: { classList: { toggle: () => {}, contains: () => false } } } });
const { AssistantMessage } = await import("../src/components/transcript.tsx");
if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
else Reflect.deleteProperty(globalThis, "window");
if (documentDescriptor) Object.defineProperty(globalThis, "document", documentDescriptor);
else Reflect.deleteProperty(globalThis, "document");

/** A schedule that runs nothing by itself: the test runs the callbacks. */
function manualSchedule() {
  const pending = new Map<number, { fn: () => void; ms: number }>();
  let next = 0;
  const schedule: Schedule = {
    set: (fn, ms) => { pending.set(++next, { fn, ms }); return next; },
    clear: (h) => { pending.delete(h as number); },
  };
  const runAll = () => { for (const [h, t] of [...pending]) { pending.delete(h); t.fn(); } };
  return { schedule, pending, runAll };
}

/** A document with only the parts that the textarea copy uses. */
function fakeDocument(execResult: boolean) {
  const log: string[] = [];
  const body = { children: [] as unknown[], appendChild(n: unknown) { this.children.push(n); return n; }, removeChild(n: unknown) { this.children = this.children.filter((c) => c !== n); return n; } };
  const focused = { focus: () => { log.push("focus restored"); } };
  let copied: string | undefined;
  let area: { value: string; style: Record<string, string>; attrs: Record<string, string>; setAttribute(n: string, v: string): void; select(): void } | undefined;
  const doc: NonNullable<ClipboardEnv["document"]> = {
    activeElement: focused,
    body,
    createElement: () => {
      area = { value: "", style: {}, attrs: {}, setAttribute(n, v) { this.attrs[n] = v; }, select() { log.push("select"); } };
      return area;
    },
    execCommand: (command) => {
      log.push(`exec ${command}`);
      if (execResult) copied = area?.value;
      return execResult;
    },
  };
  return { doc, body, log, copied: () => copied, area: () => area };
}

describe("copyText", () => {
  test("uses the Clipboard API when there is one", async () => {
    const written: string[] = [];
    const ok = await copyText("const a = 1;", { navigator: { clipboard: { writeText: async (t) => { written.push(t); } } } });
    expect(ok).toBe(true);
    expect(written).toEqual(["const a = 1;"]);
  });

  test("without the Clipboard API (no secure context): a hidden textarea and execCommand('copy')", async () => {
    const f = fakeDocument(true);
    const ok = await copyText("line 1\nline 2", { navigator: {}, document: f.doc });
    expect(ok).toBe(true);
    expect(f.copied()).toBe("line 1\nline 2");
    expect(f.area()!.attrs).toEqual({ readonly: "", "aria-hidden": "true" });
    expect(f.area()!.style.position).toBe("fixed");
    expect(f.log).toEqual(["select", "exec copy", "focus restored"]);
    expect(f.body.children).toEqual([]);
  });

  test("a refused Clipboard API write falls back to the textarea", async () => {
    const f = fakeDocument(true);
    const ok = await copyText("x", { navigator: { clipboard: { writeText: () => Promise.reject(new Error("NotAllowedError")) } }, document: f.doc });
    expect(ok).toBe(true);
    expect(f.copied()).toBe("x");
  });

  test("false when nothing can copy", async () => {
    expect(await copyText("x", {})).toBe(false);
    const f = fakeDocument(false);
    expect(await copyText("x", { document: f.doc })).toBe(false);
    expect(f.body.children).toEqual([]);
  });
});

describe("the copy button of a code block", () => {
  test("each fenced block gets a button, also in a list; inline code does not", () => {
    const html = renderMarkdown("```ts\nconst a = 1;\n```");
    expect(html).toStartWith('<div class="md-code"><pre><code class="language-ts">const a = 1;\n</code></pre><button type="button" class="md-copy" data-copy-code aria-label="Copy code"');
    expect(html).toContain('<span class="sr-only" role="status" data-copy-status></span></div>');
    expect(renderMarkdown("- a step\n\n  ```sh\n  bun test\n  ```")).toContain('aria-label="Copy code"');
    expect(renderMarkdown("Run `bun test` now.")).not.toContain("md-copy");
  });

  /** The button of a rendered block, as the browser has it: the code element's text is the decoded HTML. */
  function fakeButton(codeText: string | undefined) {
    const attrs: Record<string, string> = { "aria-label": "Copy code" };
    const status = { textContent: "" as string | null };
    const button: CodeCopyButton & { attrs: Record<string, string>; status: typeof status } = {
      attrs, status,
      parentElement: { querySelector: (s) => (s === "[data-copy-status]" ? status : codeText === undefined ? null : { textContent: codeText }) },
      setAttribute: (n, v) => { attrs[n] = v; },
      removeAttribute: (n) => { delete attrs[n]; },
    };
    return button;
  }

  test("copies the raw code: no language label, no line end that marked adds", async () => {
    const copied: string[] = [];
    const m = manualSchedule();
    const button = fakeButton('if (a < b) print("x")\n  indented\n');
    expect(await copyCodeBlock(button, async (t) => { copied.push(t); return true; }, m.schedule)).toBe(true);
    expect(copied).toEqual(['if (a < b) print("x")\n  indented']);
    expect(button.attrs).toEqual({ "aria-label": "Copied", "data-copied": "" });
    expect(button.status.textContent).toBe("Copied");
    expect([...m.pending.values()].map((t) => t.ms)).toEqual([COPIED_MS]);
    m.runAll();
    expect(button.attrs).toEqual({ "aria-label": "Copy code" });
    expect(button.status.textContent).toBe("");
  });

  test("a second copy restarts the Copied time; a failed copy shows nothing", async () => {
    const m = manualSchedule();
    const button = fakeButton("x");
    await copyCodeBlock(button, async () => true, m.schedule);
    await copyCodeBlock(button, async () => true, m.schedule);
    expect(m.pending.size).toBe(1);
    m.runAll();
    const failed = fakeButton("y");
    expect(await copyCodeBlock(failed, async () => false, m.schedule)).toBe(false);
    expect(failed.attrs).toEqual({ "aria-label": "Copy code" });
    expect(m.pending.size).toBe(0);
  });

  test("no code element: nothing to copy", () => {
    expect(codeBlockText(fakeButton(undefined))).toBeUndefined();
  });
});

describe("the copy button of an agent message", () => {
  const source = "Run this:\n\n```sh\nbun test\n```\n\n**Done** and [docs](https://example.com).";

  function copyButtonOf(view: ReactElement): ReactElement<{ text: string; label: string }> | undefined {
    let found: ReactElement<{ text: string; label: string }> | undefined;
    const walk = (node: ReactNode) => {
      Children.forEach(node, (child) => {
        if (!isValidElement(child)) return;
        if (child.type === CopyButton) found = child as ReactElement<{ text: string; label: string }>;
        walk((child.props as { children?: ReactNode }).children);
      });
    };
    walk(view);
    return found;
  }

  test("copies the Markdown source of the message, not the rendered text", () => {
    const button = copyButtonOf(AssistantMessage({ text: source, draft: false }));
    expect(button?.props).toEqual({ text: source, label: "Copy message" });
  });

  test("a message that is still streaming, or empty, has no copy button", () => {
    expect(copyButtonOf(AssistantMessage({ text: source, draft: true }))).toBeUndefined();
    expect(copyButtonOf(AssistantMessage({ text: "  ", draft: false }))).toBeUndefined();
  });

  test("the button is a button with its label, and a status for screen readers", () => {
    const html = renderToStaticMarkup(createElement(CopyButton, { text: source, label: "Copy message" }));
    expect(html).toContain('<button type="button" aria-label="Copy message" title="Copy message"');
    expect(html).toContain('<span class="sr-only" role="status"></span>');
  });

  test("the button is relative and holds the sr-only status, so the absolute span stays in it (no page scroll height)", () => {
    const html = renderToStaticMarkup(createElement(CopyButton, { text: source, label: "Copy message" }));
    const button = /^<button [^>]*class="([^"]*)"[^>]*>(.*)<\/button>$/s.exec(html);
    expect(button).not.toBeNull();
    expect(button![1]!.split(" ")).toContain("relative");
    expect(button![2]).toContain('<span class="sr-only" role="status"></span>');
  });

  test("copyWithFeedback: Copied, then back after COPIED_MS", async () => {
    const m = manualSchedule();
    const states: boolean[] = [];
    const copied: string[] = [];
    await copyWithFeedback(source, (c) => states.push(c), async (t) => { copied.push(t); return true; }, m.schedule);
    expect(copied).toEqual([source]);
    expect(states).toEqual([true]);
    expect([...m.pending.values()].map((t) => t.ms)).toEqual([COPIED_MS]);
    m.runAll();
    expect(states).toEqual([true, false]);
    expect(await copyWithFeedback(source, (c) => states.push(c), async () => false, m.schedule)).toBeUndefined();
    expect(states).toEqual([true, false]);
  });
});
