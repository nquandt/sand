/**
 * The interface between the bridge and one harness in chat mode (docs/ui-architecture.md, section 8).
 * The name is `ChatAdapter`, not `HarnessAdapter`: `src/harness/registry.ts` has a `HarnessAdapter` for terminal sessions.
 */
import type { AdapterEvent, Capability, NativeHandle, RequestDecision } from "../contract/session.ts";
import type { ApprovalMode } from "../contract/session.ts";

/** An adapter event with the prompt ID of the turn that was active when the event came. */
export interface TaggedEvent {
  promptId: string | null;
  event: AdapterEvent;
}

/** The text of an agent message or a reasoning block while it grows. Not durable. */
export interface Draft {
  promptId: string | null;
  itemId: string;
  kind: "assistant" | "reasoning";
  /** The full text until now. */
  text: string;
}

/** Where an adapter sends its output. The bridge gives it. */
export interface AdapterSink {
  /** Durable events. The bridge gives each one a `bridgeSeq` and writes it to the spool. */
  events(events: TaggedEvent[]): void;
  draft(draft: Draft): void;
}

export interface ChatAdapter {
  readonly harness: string;
  readonly capabilities: Capability[];
  /** The version of the harness program, when the adapter knows it. */
  readonly harnessVersion: string | undefined;
  /** The native session now, or undefined before the harness told it. */
  native(): NativeHandle | undefined;
  /** The number of the harness process now. The bridge keeps it over its own restarts. */
  readonly processNumber: number;
  /** Start the harness process. `resume` continues a native session. */
  start(options: { resume?: NativeHandle }): Promise<void>;
  /** True while the harness process runs. */
  running(): boolean;
  prompt(command: { commandId: string; promptId: string; text: string; delivery: "queue" | "steer" }): Promise<void>;
  interrupt(commandId: string): Promise<void>;
  answer(requestId: string, decision: RequestDecision): Promise<void>;
  configure(change: { model?: string; mode?: string; thinking?: string; approvalMode?: ApprovalMode }): Promise<void>;
  /**
   * Stop the harness process. The native session stays. `reason`: why the bridge stops, when a turn can still run; a
   * turn that the stop ends fails with this message in place of the exit code of the process.
   */
  stop(reason?: string): Promise<void>;
  /** The files and folders of the native session now, as absolute paths. The native mirror copies them. */
  nativeFiles?(): string[];
  /**
   * E8a (docs/elicitation.md, section 3.5): park the turn that waits for these requests. Check that the turn waits for
   * them, run `save` (the checkpoint), then stop the harness: the adapter sends `turn.parked`, and the requests stay
   * open. A failure before the stop leaves the harness as it was. An adapter without it cannot park.
   */
  park?(requestIds: string[], save: () => Promise<void>): Promise<void>;
}
