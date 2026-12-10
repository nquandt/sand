// Write docs/cli.md from the help text of the CLI (src/cli/usage.ts).
// Run `bun scripts/cli-docs.ts` after a change to the help text. test/cli-docs.test.ts finds an old docs/cli.md.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_IMAGE } from "../src/contract/types.ts";
import { harnessNames } from "../src/harness/registry.ts";
import { usage } from "../src/cli/usage.ts";

export function cliDocs(): string {
  const text = usage({ version: "<version>", defaultImage: DEFAULT_IMAGE, harnesses: harnessNames() });
  return [
    "# CLI reference",
    "",
    "This page shows the help text of the `sand` CLI. The command `sand --help` shows the same text for your version.",
    "For the tasks of each day, read the [user guide](guide.md) and [Agents and sessions](agents.md).",
    "",
    "The script `scripts/cli-docs.ts` makes this page from `src/cli/usage.ts`. Do not edit this page. Edit `src/cli/usage.ts`, then run `bun scripts/cli-docs.ts`.",
    "",
    "```text",
    text.trimEnd(),
    "```",
    "",
  ].join("\n");
}

if (import.meta.main) writeFileSync(join(import.meta.dir, "..", "docs", "cli.md"), cliDocs());
