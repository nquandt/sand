// Markdown for streamed text, written for the spike (no Streamdown for Solid).
// The same method as Streamdown: repair incomplete Markdown (remend), split the text into blocks
// (the marked lexer), and render each block only when its source changes. DOMPurify cleans the HTML.
import { createMemo, For } from "solid-js";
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

export function Markdown(props: { text: string; streaming: boolean }) {
  const blocks = createMemo(() => {
    const src = props.streaming ? remend(props.text) : props.text;
    return Lexer.lex(src, { gfm: true }).filter((t) => t.type !== "space").map((t) => t.raw);
  });
  return <For each={blocks()} keyed={false}>{(raw) => <div innerHTML={blockHtml(raw())} />}</For>;
}
