import { SandError } from "../contract/types.ts";
import type { ExecRequest, ExecResult } from "../contract/types.ts";
import type { HarnessAdapter, TurnOutput } from "../harness/registry.ts";

/**
 * One turn: one prompt that an agent in a sandbox processes with no terminal.
 *
 * A turn runs in the background in the sandbox. It does not need a connection
 * while it runs. Each turn has a folder in the home folder of the sandbox, thus
 * a stop, a start, and a move keep the record of the turn:
 *
 *   prompt        the text of the prompt
 *   harness       the name of the harness
 *   events.jsonl  the standard output of the harness
 *   stderr        the error output of the harness
 *   started       the start time
 *   ended         the end time
 *   exit          the exit code (the file exists only after the end)
 *   pid           the process of the turn
 */
export const TURNS_DIR = "/state/home/.sand/turns";

/** The part of the engine that this module uses. */
export interface TurnHost {
  exec(name: string, request: ExecRequest): Promise<ExecResult>;
  getFile(name: string, path: string): Promise<Uint8Array>;
}

/**
 * running: the agent works. done: the turn ended with the exit code 0.
 * failed: the turn ended with a different exit code.
 * lost: the process is gone and it wrote no exit code (for example, the sandbox stopped).
 */
export type TurnStatus = "running" | "done" | "failed" | "lost";

export interface TurnState {
  turn: number;
  status: TurnStatus;
  exitCode: number | null;
  harness: string | null;
  startedAt: string | null;
  endedAt: string | null;
}

export interface TurnChanges {
  /** The folder of the repository in the sandbox. */
  dir: string;
  /** The lines of `git status --porcelain`. */
  files: string[];
}

export interface TurnResult extends TurnState, TurnOutput {
  /** The changes that are not in a commit, for each repository in /workspace. */
  uncommitted: TurnChanges[];
}

export interface SendOptions {
  model?: string | null;
  /** A limit for the turn, in the form that the harness accepts (for example "10m"). */
  maxTime?: string | null;
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const STAMP = "date -u +%Y-%m-%dT%H:%M:%SZ";

/** Print "<turn> <state> <exit> <started> <ended> <harness>" for the turn `$n`, or "none". */
const PRINT_STATE = `
t="$d/$n"
if [ -z "$n" ] || [ ! -d "$t" ]; then echo none; exit 0; fi
alive() { p=$(cat "$t/pid" 2>/dev/null || true); [ -n "$p" ] && kill -0 "$p" 2>/dev/null; }
state() { if [ -e "$t/exit" ]; then echo exited; elif alive; then echo running; else echo lost; fi; }
`;
const PRINT_LINE = `
field() { cat "$t/$1" 2>/dev/null || echo -; }
echo "$n $(state) $(field exit) $(field started) $(field ended) $(field harness)"
`;

const START = `
set -eu
d="$HOME/.sand/turns"; mkdir -p "$d"
n=$(ls "$d" | sort -n | tail -n 1)
if [ -n "$n" ]; then
  t="$d/$n"
  p=$(cat "$t/pid" 2>/dev/null || true)
  if [ ! -e "$t/exit" ] && [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then echo "busy $n"; exit 0; fi
fi
n=$(( \${n:-0} + 1 )); t="$d/$n"; mkdir "$t"
cat >"$t/prompt"
printf '%s\\n' "$SAND_HARNESS" >"$t/harness"
${STAMP} >"$t/started"
SAND_PROMPT_FILE="$t/prompt" setsid nohup bash -c 'bash -c "$SAND_TURN_SCRIPT" >"$0/events.jsonl" 2>"$0/stderr"; c=$?; ${STAMP} >"$0/ended"; echo $c >"$0/exit.tmp"; mv "$0/exit.tmp" "$0/exit"' "$t" </dev/null >/dev/null 2>&1 &
echo $! >"$t/pid"
echo "started $n"
`;

/** $1: the turn number, or empty for the last turn. $2: the seconds to wait while the turn runs. */
const STATE = `
d="$HOME/.sand/turns"; n="\${1:-}"; w="\${2:-0}"
[ -n "$n" ] || n=$(ls "$d" 2>/dev/null | sort -n | tail -n 1)
${PRINT_STATE}
i=0
while [ "$i" -lt "$w" ] && [ "$(state)" = running ]; do sleep 1; i=$((i+1)); done
${PRINT_LINE}
`;

const CHANGES = `
cd /workspace 2>/dev/null || exit 0
for g in . */; do
  g="\${g%/}"
  [ -e "$g/.git" ] || continue
  git -C "$g" status --porcelain 2>/dev/null | while IFS= read -r line; do printf '%s\\t%s\\n' "$g" "$line"; done
done
`;

function parseState(line: string): TurnState | null {
  const [turn, state, exit, started, ended, harness] = line.trim().split(" ");
  if (!turn || turn === "none") return null;
  const exitCode = exit && exit !== "-" ? Number(exit) : null;
  const status: TurnStatus =
    state === "running" ? "running" : state === "exited" ? (exitCode === 0 ? "done" : "failed") : "lost";
  const text = (value: string | undefined) => (value && value !== "-" ? value : null);
  return { turn: Number(turn), status, exitCode, harness: text(harness), startedAt: text(started), endedAt: text(ended) };
}

async function script(host: TurnHost, name: string, text: string, args: string[], more: Partial<ExecRequest> = {}): Promise<string> {
  const result = await host.exec(name, { argv: ["bash", "-c", text, "sand-turn", ...args], cwd: "/tmp", ...more });
  if (result.exitCode !== 0) {
    throw new SandError("backend", `the turn command failed in the sandbox: ${decoder.decode(result.stderr).trim()}`);
  }
  return decoder.decode(result.stdout);
}

/** Start one turn in the background. The sandbox can have only one turn that runs. */
export async function sendTurn(
  host: TurnHost,
  name: string,
  harness: HarnessAdapter,
  prompt: string,
  options: SendOptions = {},
): Promise<TurnState> {
  if (!harness.turn) {
    throw new SandError("unsupported", `the harness "${harness.name}" has no command for a turn with no terminal`);
  }
  if (prompt.trim() === "") throw new SandError("invalid", "the prompt is empty");
  const output = await script(host, name, START, [], {
    stdin: encoder.encode(prompt),
    env: {
      SAND_HARNESS: harness.name,
      SAND_TURN_SCRIPT: harness.turn.script,
      SAND_MODEL: options.model ?? "",
      SAND_MAX_TIME: options.maxTime ?? "",
    },
  });
  const [word, turn] = output.trim().split(" ");
  if (word === "busy") {
    throw new SandError("conflict", `the turn ${turn} of "${name}" runs now. Run "sand wait ${name}" first.`);
  }
  if (word !== "started") throw new SandError("backend", `the sandbox gave an answer that sand does not know: ${output.trim()}`);
  return { turn: Number(turn), status: "running", exitCode: null, harness: harness.name, startedAt: null, endedAt: null };
}

/** The state of one turn. No number: the last turn. Null: the sandbox has no such turn. */
export async function turnState(host: TurnHost, name: string, turn?: number): Promise<TurnState | null> {
  return parseState(await script(host, name, STATE, [turn ? String(turn) : "", "0"]));
}

/**
 * Wait until the turn does not run. Null timeout: no limit.
 * The answer has the status "running" if the time is over first.
 */
export async function waitTurn(
  host: TurnHost,
  name: string,
  options: { turn?: number; timeoutSeconds?: number | null; stepSeconds?: number } = {},
): Promise<TurnState | null> {
  const step = options.stepSeconds ?? 30;
  let left = options.timeoutSeconds ?? null;
  for (;;) {
    const seconds = left === null ? step : Math.min(step, left);
    const state = parseState(
      await script(host, name, STATE, [options.turn ? String(options.turn) : "", String(seconds)], {
        timeoutMs: (seconds + 60) * 1000,
      }),
    );
    if (!state || state.status !== "running") return state;
    if (left !== null) {
      left -= seconds;
      if (left <= 0) return state;
    }
  }
}


/** Read `git status --porcelain` for each repository under `/workspace`. */
export async function workspaceChanges(host: TurnHost, name: string): Promise<TurnChanges[]> {
  const changes: TurnChanges[] = [];
  for (const line of (await script(host, name, CHANGES, [])).split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const dir = line.slice(0, tab) === "." ? "/workspace" : `/workspace/${line.slice(0, tab)}`;
    let repository = changes.find((entry) => entry.dir === dir);
    if (!repository) changes.push((repository = { dir, files: [] }));
    repository.files.push(line.slice(tab + 1));
  }
  return changes;
}

/** The state of the turn, the answer of the agent, and the changes in the repositories. */
export async function turnResult(
  host: TurnHost,
  name: string,
  getHarness: (name: string) => HarnessAdapter,
  turn?: number,
): Promise<TurnResult | null> {
  const state = await turnState(host, name, turn);
  if (!state) return null;
  let output: TurnOutput = { text: null, model: null, usage: null, error: null };
  const read = async (file: string): Promise<string> => {
    try {
      return decoder.decode(await host.getFile(name, `${TURNS_DIR}/${state.turn}/${file}`));
    } catch (error) {
      if (error instanceof SandError && error.code === "not_found") return "";
      throw error;
    }
  };
  const adapter = state.harness ? getHarness(state.harness) : null;
  if (adapter?.turn) output = adapter.turn.parse(await read("events.jsonl"));
  if (state.status !== "running" && state.status !== "done" && !output.error) {
    const lines = (await read("stderr")).trim().split("\n");
    output.error = lines.slice(-5).join("\n") || (state.status === "lost" ? "the process of the turn is gone" : null);
  }
  const uncommitted = await workspaceChanges(host, name);
  return { ...state, ...output, uncommitted };
}
