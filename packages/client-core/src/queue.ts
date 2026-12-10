// The view of the queue. The converter keeps "processing" prompts in the queue list (the failure of a turn needs the
// running prompt), but a "processing" prompt no longer waits: a "queue" prompt is the running turn, and a "steer"
// prompt was delivered to the running turn. Both are in the transcript.
import type { QueuedPrompt } from "./types.ts";

/** The prompts that still wait, thus can be canceled: only the "queued" ones. */
export function waitingPrompts(queue: readonly QueuedPrompt[]): QueuedPrompt[] {
  return queue.filter((p) => p.status === "queued");
}

/** The label of a prompt in a list of the queue: "queued", "running" (the running turn) or "delivered" (a steer). */
export function promptLabel(prompt: QueuedPrompt): "queued" | "running" | "delivered" {
  if (prompt.status === "queued") return "queued";
  return prompt.intent === "steer" ? "delivered" : "running";
}
