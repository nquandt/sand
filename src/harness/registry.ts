import { SandError } from "../contract/types.ts";
import { OMP_SETUP_DONE } from "./omp-setup.ts";

/**
 * A harness is an agent program that runs in a sandbox.
 * The adapter tells sand how to start it. The base image has the start scripts.
 */
export interface HarnessAdapter {
  name: string;
  title: string;
  /** The command that starts or continues the agent session in the sandbox. */
  sessionArgv: string[];
  /** How the user logs in to the model provider in the session. */
  loginHint: string;
  /** One turn with no terminal (see src/client/turn.ts). Not each harness has it. */
  turn?: HarnessTurn;
  /**
   * sand-bridge has a chat adapter for the harness. Then the agent of a sandbox is its chat session,
   * and the control plane tracks it. Else the agent is the terminal UI of `sessionArgv`, which the control plane does not track.
   */
  chat?: boolean;
  /**
   * True: sand does not accept the harness for a new sandbox or a new agent, and the help and the docs do not
   * show it. A sandbox that already has the harness keeps it (`getHarness(name, { existing: true })`).
   */
  disabled?: boolean;
}

export interface HarnessTurn {
  /**
   * A bash script that processes one prompt and then stops. It continues the
   * conversation of the sandbox, if there is one. The variables:
   * SAND_PROMPT_FILE (the file with the prompt), SAND_MODEL and SAND_MAX_TIME (can be empty).
   */
  script: string;
  /** Read the standard output of the script. */
  parse(events: string): TurnOutput;
}

export interface TurnUsage {
  input: number;
  output: number;
  /** In USD, as the harness calculates it. Null: not known. */
  cost: number | null;
}

export interface TurnOutput {
  /** The last answer of the agent. Null: there is none (yet). */
  text: string | null;
  /** "provider/model" of the last answer. */
  model: string | null;
  usage: TurnUsage | null;
  error: string | null;
}

const OMP_TURN = `
. /usr/local/bin/sand-workdir
${OMP_SETUP_DONE}
args=(omp -p --mode json --auto-approve)
if compgen -G "$HOME/.omp/agent/sessions/*" >/dev/null; then args+=(--continue); fi
[ -z "\${SAND_MODEL:-}" ] || args+=(--model "$SAND_MODEL")
[ -z "\${SAND_MAX_TIME:-}" ] || args+=(--max-time "$SAND_MAX_TIME")
exec "\${args[@]}" "$(cat "$SAND_PROMPT_FILE")"
`;

interface OmpMessage {
  role?: string;
  content?: { type?: string; text?: string }[];
  provider?: string;
  model?: string;
  stopReason?: string;
  errorMessage?: string;
  usage?: { input?: number; output?: number; cost?: { total?: number } };
}

/** OMP writes one JSON event on each line. The event "agent_end" has all messages of the turn. */
export function parseOmpEvents(events: string): TurnOutput {
  const lines = events.split("\n");
  let messages: OmpMessage[] | null = null;
  for (let index = lines.length - 1; index >= 0 && !messages; index--) {
    if (!lines[index]!.startsWith('{"type":"agent_end"')) continue;
    try {
      messages = (JSON.parse(lines[index]!) as { messages?: OmpMessage[] }).messages ?? [];
    } catch {
      // The line is not complete.
    }
  }
  if (!messages) return { text: null, model: null, usage: null, error: null };
  const answers = messages.filter((message) => message.role === "assistant");
  const last = answers.at(-1);
  const usage: TurnUsage = { input: 0, output: 0, cost: 0 };
  for (const answer of answers) {
    usage.input += answer.usage?.input ?? 0;
    usage.output += answer.usage?.output ?? 0;
    if (usage.cost !== null) usage.cost = typeof answer.usage?.cost?.total === "number" ? usage.cost + answer.usage.cost.total : null;
  }
  const text = (last?.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("");
  return {
    text: last ? text : null,
    model: last?.provider && last.model ? `${last.provider}/${last.model}` : null,
    usage: answers.length > 0 ? usage : null,
    error: last?.stopReason === "error" ? (last.errorMessage ?? "the model request failed") : null,
  };
}

const ADAPTERS: HarnessAdapter[] = [
  {
    name: "omp",
    title: "OMP (oh-my-pi)",
    sessionArgv: ["sand-harness-omp"],
    loginHint: "Type /login in the session to log in to a model provider.",
    turn: { script: OMP_TURN, parse: parseOmpEvents },
    chat: true,
  },
  {
    name: "claude",
    title: "Claude Code",
    sessionArgv: ["sand-harness-claude"],
    loginHint: "Claude Code shows a login link at the first start.",
    // Disabled for now (owner decision 2026-11-30): not supported, not in the docs. The adapter stays for a later return.
    disabled: true,
  },
];

/** The names of the harnesses that a person can select. A disabled harness is not in the list. */
export function harnessNames(): string[] {
  return ADAPTERS.filter((adapter) => !adapter.disabled).map((adapter) => adapter.name);
}

/**
 * The adapter of a harness that a person can select. A disabled harness is an error, as an unknown one.
 * `existing: true` is for a sandbox or a turn that already has the harness: then a disabled harness is found.
 */
export function getHarness(name: string, options: { existing?: boolean } = {}): HarnessAdapter {
  const adapter = ADAPTERS.find((candidate) => candidate.name === name && (options.existing || !candidate.disabled));
  if (!adapter) {
    throw new SandError(
      "invalid",
      `unknown harness "${name}"; available: ${harnessNames().join(", ")}`,
    );
  }
  return adapter;
}

/** The command for an interactive session that stays alive after a disconnect. */
export function sessionCommand(adapter: HarnessAdapter): string[] {
  return ["sand-session", adapter.name, ...adapter.sessionArgv];
}
