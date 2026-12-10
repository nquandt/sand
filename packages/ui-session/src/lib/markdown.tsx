// The Markdown method of "react-lite" in spike 0.7: remend + marked + DOMPurify, one cached HTML string for each block.
// A later phase moves the framework-free part (blockHtml, splitBlocks) to `client-runtime`.
import { memo, useMemo, type MouseEvent } from "react";
import { Lexer, Parser, Renderer, type MarkedOptions, type Tokens } from "marked";
import remend from "remend";
import DOMPurify from "dompurify";
import { isExternalHref } from "./links.ts";
import { copyCodeBlock, type CodeCopyButton } from "./clipboard.ts";

export { isExternalHref };

// Without a DOM (the tests of the repository root) DOMPurify has no hooks.
if (typeof DOMPurify.addHook === "function") DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName !== "A") return;
  const href = node.getAttribute("href");
  if (!href || !isExternalHref(href, window.location.origin)) return;
  node.setAttribute("target", "_blank");
  node.setAttribute("rel", "noopener noreferrer");
});

// The Lucide icons Copy and Check (lucide-react draws the same paths), as HTML: a code block is HTML, not React.
const SVG = 'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
const COPY_ICON = `<svg ${SVG} class="md-copy-idle"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"></rect><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"></path></svg>`;
const CHECK_ICON = `<svg ${SVG} class="md-copy-done"><path d="M20 6 9 17l-5-5"></path></svg>`;

/** Each code block gets a copy button (top right, on hover and focus). Markdown's onClick does the copy. */
class CopyCodeRenderer extends Renderer {
  override code(token: Tokens.Code): string {
    return `<div class="md-code">${super.code(token).trimEnd()}<button type="button" class="md-copy" data-copy-code aria-label="Copy code" title="Copy code">${COPY_ICON}${CHECK_ICON}</button><span class="sr-only" role="status" data-copy-status></span></div>`;
  }
}
const parseOptions: MarkedOptions = { gfm: true, renderer: new CopyCodeRenderer() };

/** The HTML of one Markdown block, before DOMPurify (the tests have no DOM). */
export function renderMarkdown(raw: string): string {
  return Parser.parse(Lexer.lex(raw, { gfm: true }), parseOptions);
}

/** A click in rendered Markdown: a click on the copy button of a code block copies its code. */
export function onMarkdownClick(e: MouseEvent<HTMLElement>) {
  const button = (e.target as Element | null)?.closest?.("button[data-copy-code]");
  if (button) void copyCodeBlock(button as unknown as CodeCopyButton);
}

const cache = new Map<string, string>();
function blockHtml(raw: string): string {
  let html = cache.get(raw);
  if (html === undefined) {
    html = DOMPurify.sanitize(renderMarkdown(raw));
    if (cache.size > 5000) cache.clear();
    cache.set(raw, html);
  }
  return html;
}
const Block = memo(function Block({ raw }: { raw: string }) {
  return <div dangerouslySetInnerHTML={{ __html: blockHtml(raw) }} />;
});
export const Markdown = memo(function Markdown({ text, streaming }: { text: string; streaming: boolean }) {
  const blocks = useMemo(
    () => Lexer.lex(streaming ? remend(text) : text, { gfm: true }).filter((t) => t.type !== "space").map((t) => t.raw),
    [text, streaming],
  );
  return <div className="md" onClick={onMarkdownClick}>{blocks.map((raw, i) => <Block key={i} raw={raw} />)}</div>;
});
