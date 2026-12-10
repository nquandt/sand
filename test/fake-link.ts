import type { Link, LinkHandlers } from "../src/control/link.ts";
import { frame, FrameReader } from "../src/link/frames.ts";

/** An endpoint that the fake link cannot reach. */
export const NO_LINK = "ef".repeat(32);

/** A sandbox that runs sand-bridge-start: "started" the first time, then "running". The answer `fail` gives exit code 1. */
export class FakeLink implements Link {
  readonly endpoint = "cd".repeat(32);
  runs: string[][] = [];
  started = new Set<string>();
  answer: "ok" | "fail" | "drop" = "ok";

  async open(endpoint: string, handlers: LinkHandlers) {
    if (endpoint === NO_LINK) throw new Error("no route to the endpoint");
    const reader = new FrameReader();
    const out = (text: string) => handlers.data(frame("d", new TextEncoder().encode(text)));
    const exit = (code: number) => handlers.data(frame("x", new Uint8Array([0, 0, 0, code])));
    return {
      write: (bytes: Uint8Array) => {
        for (const { kind, data } of reader.push(bytes)) {
          if (kind !== "s") continue;
          const { argv } = JSON.parse(new TextDecoder().decode(data)) as { argv: string[] };
          this.runs.push(argv);
          if (this.answer === "drop") return handlers.close();
          if (this.answer === "fail") {
            out("sand-bridge-start: the token file does not exist\r\n");
            return exit(1);
          }
          // The control plane puts the script in "bash -c" (bridgeStartArgv); the script arguments come after it.
          const args = argv[0] === "bash" ? argv.slice(3) : argv;
          const known = this.started.has(args[1]!);
          this.started.add(args[1]!);
          out(`\x1b[0m${known ? "running" : "started"}\r\n`);
          exit(0);
        }
      },
      close: () => {},
    };
  }
}
