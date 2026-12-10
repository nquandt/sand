import { SandError } from "../contract/types.ts";

/**
 * How `sand send` delivers a prompt to the chat session.
 * - "queue" (default): the prompt waits for the turns before it.
 * - "steer": the prompt goes into the running turn at the next tool boundary. With no running turn, it is a normal prompt.
 * - "interrupt": the running turn stops, then the prompt is sent as the next turn.
 */
export type SendDelivery = "queue" | "steer" | "interrupt";

/** The delivery of `sand send` from its options. --steer and --interrupt exclude each other. */
export function sendDelivery(values: { steer?: boolean; interrupt?: boolean }): SendDelivery {
  if (values.steer && values.interrupt) throw new SandError("invalid", "--steer and --interrupt exclude each other; give one of them");
  return values.steer ? "steer" : values.interrupt ? "interrupt" : "queue";
}
