// Copy text to the clipboard: the Clipboard API, else (no secure context, or a refusal) a hidden textarea and execCommand("copy").

/** The parts of the browser that a copy uses. The tests give their own. */
export interface ClipboardEnv {
  navigator?: { clipboard?: { writeText(text: string): Promise<void> } };
  document?: {
    activeElement: unknown;
    body: { appendChild(node: unknown): unknown; removeChild(node: unknown): unknown } | null;
    createElement(tag: "textarea"): {
      value: string;
      style: Record<string, string> | CSSStyleDeclaration;
      setAttribute(name: string, value: string): void;
      select(): void;
    };
    execCommand(command: string): boolean;
  };
}

/** How long a copy button shows "Copied". */
export const COPIED_MS = 1500;

/** Copies the text. True when it is on the clipboard. */
export async function copyText(text: string, env: ClipboardEnv = globalThis as unknown as ClipboardEnv): Promise<boolean> {
  const clipboard = env.navigator?.clipboard;
  if (clipboard && typeof clipboard.writeText === "function") {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Refused (no permission, the page is not focused): try the old way.
    }
  }
  return copyWithTextarea(text, env);
}

function copyWithTextarea(text: string, env: ClipboardEnv): boolean {
  const doc = env.document;
  if (!doc?.body || typeof doc.execCommand !== "function") return false;
  const focused = doc.activeElement as { focus?: () => void } | null;
  const area = doc.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.setAttribute("aria-hidden", "true");
  Object.assign(area.style, { position: "fixed", top: "0", left: "-9999px", opacity: "0" });
  doc.body.appendChild(area);
  let ok = false;
  try {
    area.select();
    ok = doc.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    doc.body.removeChild(area);
    focused?.focus?.();
  }
  return ok;
}

/** The copy button of a code block in rendered Markdown (lib/markdown.tsx). Shows "Copied" for COPIED_MS after a copy. */
export interface CodeCopyButton {
  closest?(selector: string): unknown;
  parentElement: { querySelector(selector: string): { textContent: string | null } | null } | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

/** The text of a code block: the text of its code element, without the line end that marked adds. */
export function codeBlockText(button: CodeCopyButton): string | undefined {
  const code = button.parentElement?.querySelector("pre code") ?? button.parentElement?.querySelector("pre");
  if (!code) return undefined;
  const text = code.textContent ?? "";
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

const timers = new WeakMap<object, unknown>();
export type Schedule = { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
export const realSchedule: Schedule = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** Copies the code of the block of the button and shows "Copied" on the button. */
export async function copyCodeBlock(button: CodeCopyButton, copy: (text: string) => Promise<boolean> = copyText, schedule: Schedule = realSchedule): Promise<boolean> {
  const text = codeBlockText(button);
  if (text === undefined) return false;
  const ok = await copy(text);
  if (!ok) return false;
  const old = timers.get(button);
  if (old !== undefined) schedule.clear(old);
  // The status next to the button tells a screen reader; a new label of a focused button is not always read.
  const status = button.parentElement?.querySelector("[data-copy-status]");
  button.setAttribute("data-copied", "");
  button.setAttribute("aria-label", "Copied");
  if (status) status.textContent = "Copied";
  timers.set(button, schedule.set(() => {
    timers.delete(button);
    button.removeAttribute("data-copied");
    button.setAttribute("aria-label", "Copy code");
    if (status) status.textContent = "";
  }, COPIED_MS));
  return true;
}
