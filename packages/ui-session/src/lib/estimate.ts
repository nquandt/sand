// From spikes/web-stack/shared/estimate.ts, with the kinds of section 8 that the spike did not have.
import type { Item } from "@sand/client-core/types.ts";

/** A first guess of the row height in pixels. The list measures the real height after the render. */
export function estimateHeight(it: Item | undefined, width = 800): number {
  if (!it) return 40;
  switch (it.kind) {
    case "user_message":
    case "assistant_message": {
      const lines = it.text.split("\n").length;
      // An agent message has a row under it with its copy button.
      return 32 + Math.ceil(it.text.length / (width / 7.5)) * 21 + lines * 4 + (it.kind === "assistant_message" ? 30 : 0);
    }
    case "reasoning": return 36;
    case "tool_call": return 36;
    case "todo": return 36; // the compact line; the list is in the panel
    case "subagent": return 36;
    case "background_job": return 36;
    case "compaction": return 36;
    case "notice": return 32;
  }
}
