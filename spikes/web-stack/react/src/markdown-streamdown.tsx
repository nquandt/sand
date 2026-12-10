// The default React view: Streamdown (it needs Tailwind for its styles).
import { memo } from "react";
import { Streamdown } from "streamdown";
import "./index.css";

export const Markdown = memo(function Markdown({ text, streaming }: { text: string; streaming: boolean }) {
  return <Streamdown mode={streaming ? "streaming" : "static"} parseIncompleteMarkdown={streaming} isAnimating={streaming}>{text}</Streamdown>;
});
