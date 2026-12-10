// Spike 0.2 claude-interface: shared parts of the three drivers.
// Throwaway code. The team deletes it after phase 0.
import { appendFileSync, writeFileSync } from "node:fs";

export const MODEL = process.env.SPIKE_MODEL ?? "claude-haiku-4-5";

export const PROMPT_1 = [
  "This is a test of your tools. Do these steps in order, with one tool call for each step:",
  "1. Make a to-do list with three items: 'stamp', 'edit', 'count'. Use your to-do tool (TodoWrite, or TaskCreate if TodoWrite is not available; TaskCreate can be a deferred tool: load it with ToolSearch query 'select:TaskCreate').",
  "2. Run this Bash command: date > stamp.txt && cat notes.txt",
  "3. Read notes.txt, then use the Edit tool to change the word 'hello' to 'hello world' in notes.txt.",
  "4. Use AskUserQuestion to ask me one question: 'Which color?' with the options 'Red' and 'Blue'.",
  "5. Use the Agent tool (subagent_type general-purpose) with this prompt: 'Run the Bash command wc -l notes.txt in the current folder and report the number.'",
  "6. Mark all to-do items completed with your to-do tool.",
  "Then answer in one short line that names the color that I picked.",
].join("\n");

export const STEER = "Also: end your final line with the word BANANA.";
export const PROMPT_2 =
  "Run this Bash command in the foreground (do not set run_in_background): sleep 20 && date > late.txt. Then say done.";
export const PROMPT_3 = "Reply with only the word OK.";
export const PROMPT_4 =
  "Which color did I pick, and which word did I ask you to put at the end of your line? Answer in one line.";

/** Writes one JSON line for each message, with the direction and a timestamp. */
export class Recorder {
  constructor(readonly path: string, readonly iface: string, append = false) {
    if (!append) writeFileSync(path, "");
  }
  write(dir: "in" | "out" | "note", msg: unknown, extra: Record<string, unknown> = {}) {
    const line = { ts: new Date().toISOString(), iface: this.iface, dir, ...extra, msg };
    appendFileSync(this.path, JSON.stringify(line) + "\n");
  }
  note(text: string, data?: unknown) {
    this.write("note", data === undefined ? { text } : { text, data });
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The answer that the drivers give to AskUserQuestion. */
export function answerQuestions(input: any): Record<string, string> {
  const answers: Record<string, string> = {};
  for (const q of input?.questions ?? []) {
    const blue = (q.options ?? []).find((o: any) => /blue/i.test(o.label));
    answers[q.question] = blue?.label ?? q.options?.[0]?.label ?? "Blue";
  }
  return answers;
}

/** Waits until pred() is true, or throws after the timeout. */
export async function until(pred: () => boolean, ms: number, what: string) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(100);
  }
}
