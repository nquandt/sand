import type { Item } from "./types.ts";

/** A first guess of the row height in pixels. The list measures the real height after the render. */
export function estimateHeight(it: Item | undefined, width = 800): number {
  if (!it) return 40;
  switch (it.kind) {
    case "user_message":
    case "assistant_message": {
      const lines = it.text.split("\n").length;
      return 24 + Math.ceil(it.text.length / (width / 7.5)) * 21 + lines * 4;
    }
    case "reasoning": return 44;
    case "tool_call": return 38;
    case "todo": return 30 + it.entries.length * 21;
    case "subagent": return 38;
    case "compaction": return 30;
  }
}
