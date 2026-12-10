import { SandError } from "../contract/types.ts";

/**
 * An interactive terminal in an Azure sandbox, through the WebSocket of the API.
 *
 * The protocol: each frame is a JSON document.
 * - To the sandbox: {type:"start", start:{command, tty, width, height}},
 *   {type:"stdin", data:<base64>}, {type:"resize", resize:{width, height}}.
 * - From the sandbox: {type:"stdout"|"stderr", data:<base64>},
 *   {type:"exit_code", exitCode}, {type:"error", data:<text>}.
 */

export interface TerminalOptions {
  url: string;
  token: string;
  /** The path of one program in the sandbox. */
  command: string;
  environment?: Record<string, string>;
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
  stderr?: NodeJS.WriteStream;
}

interface Frame {
  type: string;
  data?: string | null;
  exitCode?: number | null;
}

/** Connect the local terminal to the program. The result is the exit code of the program. */
export function runTerminal(options: TerminalOptions): Promise<number> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const tty = Boolean(stdin.isTTY && stdout.isTTY);

  return new Promise<number>((resolve, reject) => {
    // Bun accepts headers in the second argument. The browser type does not know this.
    const socket = new WebSocket(options.url, { headers: { authorization: `Bearer ${options.token}` } } as never);
    let exitCode: number | null = null;
    let failure: string | null = null;
    let open = false;

    const send = (frame: object) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
    };
    const onInput = (chunk: Buffer) => send({ type: "stdin", data: chunk.toString("base64") });
    const onResize = () => send({ type: "resize", resize: { width: stdout.columns, height: stdout.rows } });
    const onEnd = () => {
      // The input is complete (a pipe, not a terminal): send the end-of-file character.
      if (!tty) send({ type: "stdin", data: Buffer.from([4]).toString("base64") });
    };

    const restore = () => {
      stdin.off("data", onInput);
      stdin.off("end", onEnd);
      stdout.off("resize", onResize);
      if (tty) stdin.setRawMode(false);
      stdin.pause();
    };

    socket.onopen = () => {
      open = true;
      send({
        type: "start",
        start: {
          command: options.command,
          environment: options.environment ?? {},
          tty: true,
          width: stdout.columns ?? 80,
          height: stdout.rows ?? 24,
        },
      });
      // Raw mode: each key goes to the sandbox, also Ctrl+C.
      if (tty) stdin.setRawMode(true);
      stdin.on("data", onInput);
      stdin.on("end", onEnd);
      stdout.on("resize", onResize);
      stdin.resume();
    };

    socket.onmessage = (event) => {
      let frame: Frame;
      try {
        frame = JSON.parse(String(event.data)) as Frame;
      } catch {
        return;
      }
      if (frame.type === "stdout" && frame.data) stdout.write(Buffer.from(frame.data, "base64"));
      else if (frame.type === "stderr" && frame.data) stderr.write(Buffer.from(frame.data, "base64"));
      else if (frame.type === "exit_code") exitCode = frame.exitCode ?? 0;
      else if (frame.type === "error") failure = frame.data ?? "unknown error";
    };

    socket.onclose = (event) => {
      restore();
      if (exitCode !== null) resolve(exitCode);
      else if (failure) reject(new SandError("backend", `azure: the terminal failed: ${failure}`));
      else if (!open) reject(new SandError("backend", `azure: cannot open the terminal: ${event.reason || event.code}`));
      else reject(new SandError("backend", `azure: the terminal connection stopped: ${event.reason || event.code}`));
    };
  });
}
