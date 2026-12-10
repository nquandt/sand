// Spike 0.1 helpers: start an omp process, read JSON lines, record both directions.
// Throw-away code. The team deletes it after phase 0.
import { appendFileSync, writeFileSync } from "node:fs";

type Json = Record<string, unknown>;

/** Remove values that must not go into a recording. */
export function redact(text: string): string {
  return text
    .replace(/https?:\/\/[a-z0-9.-]*azurecontainerapps\.io/gi, "https://<control-host>")
    .replace(/sbt_[A-Za-z0-9._-]+/g, "<sandbox-token>")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, "Bearer <redacted>")
    .replace(/("(?:apiKey|authorization|token)"\s*:\s*)"[^"]*"/gi, '$1"<redacted>"')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>");
}

export class Recorder {
  constructor(private readonly file: string) {
    writeFileSync(file, "");
  }
  write(dir: "send" | "recv" | "note" | "stderr", proc: number, msg: unknown) {
    const line = JSON.stringify({ ts: new Date().toISOString(), dir, proc, msg });
    appendFileSync(this.file, `${redact(line)}\n`);
  }
}

export interface Waiter {
  pred: (m: Json) => boolean;
  resolve: (m: Json) => void;
}

/** One omp child process that speaks JSON lines on stdin and stdout. */
export class JsonlProc {
  readonly proc: ReturnType<typeof Bun.spawn>;
  readonly seen: Json[] = [];
  private waiters: Waiter[] = [];
  private handlers: ((m: Json) => void)[] = [];
  exited: Promise<number | null>;

  constructor(
    readonly n: number,
    argv: string[],
    cwd: string,
    private readonly rec: Recorder,
  ) {
    rec.write("note", n, { spawn: argv, cwd });
    this.proc = Bun.spawn(argv, { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    this.exited = this.proc.exited.then((code) => {
      rec.write("note", n, { exited: code });
      return code;
    });
    this.readLines(this.proc.stdout as ReadableStream<Uint8Array>, (line) => {
      let msg: Json;
      try {
        msg = JSON.parse(line);
      } catch {
        rec.write("note", n, { nonJsonStdout: line.slice(0, 500) });
        return;
      }
      this.seen.push(msg);
      rec.write("recv", n, msg);
      for (const h of this.handlers) h(msg);
      for (const w of [...this.waiters]) {
        if (w.pred(msg)) {
          this.waiters = this.waiters.filter((x) => x !== w);
          w.resolve(msg);
        }
      }
    });
    this.readLines(this.proc.stderr as ReadableStream<Uint8Array>, (line) => {
      if (line.trim()) rec.write("stderr", n, line.slice(0, 2000));
    });
  }

  private async readLines(stream: ReadableStream<Uint8Array>, onLine: (l: string) => void) {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of stream) {
      buf += dec.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) onLine(line);
      }
    }
    if (buf.trim()) onLine(buf);
  }

  onMessage(h: (m: Json) => void) {
    this.handlers.push(h);
  }

  send(msg: Json) {
    this.rec.write("send", this.n, msg);
    const sink = this.proc.stdin as import("bun").FileSink;
    sink.write(`${JSON.stringify(msg)}\n`);
    sink.flush();
  }

  /** Wait for a message that matches. Also looks at messages that came before. */
  waitFor(pred: (m: Json) => boolean, timeoutMs = 120_000, label = "message", includeSeen = false): Promise<Json> {
    if (includeSeen) {
      const hit = this.seen.find(pred);
      if (hit) return Promise.resolve(hit);
    }
    return new Promise((resolve, reject) => {
      const w: Waiter = { pred, resolve };
      this.waiters.push(w);
      setTimeout(() => {
        if (this.waiters.includes(w)) {
          this.waiters = this.waiters.filter((x) => x !== w);
          reject(new Error(`timeout waiting for ${label}`));
        }
      }, timeoutMs);
    });
  }

  kill(signal: NodeJS.Signals = "SIGKILL") {
    this.rec.write("note", this.n, { kill: signal });
    this.proc.kill(signal);
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function log(...a: unknown[]) {
  console.error(`[driver ${new Date().toISOString().slice(11, 19)}]`, ...a);
}
