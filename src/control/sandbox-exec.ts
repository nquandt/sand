/**
 * Run one short command in a sandbox through the connection program (sand-link), as the web terminal does,
 * and collect its output. The control plane uses it to start the chat bridge of a session
 * (images/base/sand-bridge-start). Preview.
 */
import type { Link } from "./link.ts";
import { exitCode, FrameReader, startFrame } from "../link/frames.ts";

export interface ExecResult {
  exitCode: number;
  /** The terminal output, with no control sequences removed. */
  output: string;
}

/** The largest output that the function keeps. */
const OUTPUT_LIMIT = 64 * 1024;

export function execInSandbox(link: Link, endpoint: string, argv: string[], timeoutMs = 30_000): Promise<ExecResult> {
  return new Promise<ExecResult>((resolve, reject) => {
    const reader = new FrameReader();
    const decoder = new TextDecoder();
    let output = "";
    let done = false;
    let stream: Awaited<ReturnType<Link["open"]>> | undefined;
    const finish = (error: Error | null, result?: ExecResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stream?.close();
      if (error) reject(error);
      else resolve(result!);
    };
    const timer = setTimeout(() => finish(new Error(`the command did not stop in ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
    link
      .open(endpoint, {
        data: (chunk) => {
          for (const { kind, data } of reader.push(chunk)) {
            if (kind === "d") {
              if (output.length < OUTPUT_LIMIT) output += decoder.decode(data, { stream: true });
            } else if (kind === "x") finish(null, { exitCode: exitCode(data), output });
            else if (kind === "e") finish(new Error(decoder.decode(data)));
          }
        },
        close: () => finish(new Error("the sandbox closed the connection. Make sure that the sandbox runs.")),
      })
      .then((opened) => {
        stream = opened;
        if (done) return opened.close();
        opened.write(startFrame({ argv, cwd: "/tmp", cols: 200, rows: 24 }));
      })
      .catch((error: unknown) => finish(error instanceof Error ? error : new Error(String(error))));
  });
}

/** The last line of the output with text, with no control sequences. */
export function lastLine(output: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r/g, "");
  return clean.split("\n").map((line) => line.trim()).filter(Boolean).pop() ?? "";
}
