// The Markdown method of "react-lite" in spike 0.7: remend + marked + DOMPurify, one cached HTML string for each block.
// A later phase moves the framework-free part (blockHtml, splitBlocks) to `client-runtime`.
import { memo, useMemo } from "react";
import { Lexer, Parser } from "marked";
import remend from "remend";
import DOMPurify from "dompurify";
import { isExternalHref } from "./links.ts";

export { isExternalHref };

// Without a DOM (the tests of the repository root) DOMPurify has no hooks.
if (typeof DOMPurify.addHook === "function") DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName !== "A") return;
  const href = node.getAttribute("href");
  if (!href || !isExternalHref(href, window.location.origin)) return;
  node.setAttribute("target", "_blank");
  node.setAttribute("rel", "noopener noreferrer");
});

const cache = new Map<string, string>();
function blockHtml(raw: string): string {
  let html = cache.get(raw);
  if (html === undefined) {
    html = DOMPurify.sanitize(Parser.parse(Lexer.lex(raw, { gfm: true }), { gfm: true }));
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
  return <div className="md">{blocks.map((raw, i) => <Block key={i} raw={raw} />)}</div>;
});
