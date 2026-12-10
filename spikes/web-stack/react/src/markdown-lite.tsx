// The "react-lite" build: the same Markdown method as the Solid view (remend + marked + DOMPurify, one memo for each block).
// It isolates the cost of the framework from the cost of Streamdown.
import { memo, useMemo } from "react";
import { Lexer, Parser } from "marked";
import remend from "remend";
import DOMPurify from "dompurify";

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
  const blocks = useMemo(() => Lexer.lex(streaming ? remend(text) : text, { gfm: true }).filter((t) => t.type !== "space").map((t) => t.raw), [text, streaming]);
  return <>{blocks.map((raw, i) => <Block key={i} raw={raw} />)}</>;
});
