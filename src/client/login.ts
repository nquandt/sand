import { createInterface } from "node:readline/promises";
import { SandError } from "../contract/types.ts";

/**
 * The login flow of one provider, on the computer of the engineer.
 *
 * The flow comes from the OMP library. The result stays in memory: the
 * caller uploads it to the control plane, and no file on this computer
 * gets it.
 */

export interface ProviderLogin {
  /** The provider name under which the control plane stores the login. */
  provider: string;
  login: Record<string, unknown>;
}

export interface LoginTerminal {
  say(text: string): void;
  ask(question: string): Promise<string>;
}

export function consoleTerminal(): LoginTerminal {
  return {
    say: (text) => console.error(text),
    ask: async (question) => {
      const reader = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return await reader.question(`${question} `);
      } finally {
        reader.close();
      }
    },
  };
}

export async function providerLogin(provider: string, terminal: LoginTerminal): Promise<ProviderLogin> {
  // The library is large. Load it only for this command.
  const { AuthStorage } = await import("@oh-my-pi/pi-ai");
  const storage = await AuthStorage.create(":memory:");
  try {
    try {
      await storage.oauth.login(provider as never, {
        onAuth: (info) => {
          terminal.say(`Open this page in a browser:\n\n  ${info.launchUrl ?? info.url}\n`);
          if (info.instructions) terminal.say(info.instructions);
        },
        onProgress: (message) => terminal.say(message),
        onPrompt: (prompt) => terminal.ask(prompt.message),
      });
    } catch (error) {
      throw new SandError(
        "backend",
        `the login for "${provider}" did not complete: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    // A provider can store its login under a different name.
    const found: ProviderLogin[] = [];
    for (const [name, value] of Object.entries(storage.credentials.all() as Record<string, unknown>)) {
      for (const credential of Array.isArray(value) ? value : [value]) {
        const { type, ...login } = credential as Record<string, unknown>;
        if (type === "oauth") found.push({ provider: name, login });
      }
    }
    if (found.length !== 1) {
      throw new SandError(
        "unsupported",
        `the login for "${provider}" gave no OAuth login; the control plane keeps only OAuth logins`,
      );
    }
    return found[0]!;
  } finally {
    storage.close();
  }
}
