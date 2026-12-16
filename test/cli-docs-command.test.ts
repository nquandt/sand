import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { commandHelp, docsList, docsPage, docsSearch, docTopics, terminalText } from "../src/cli/docs.ts";
import { usage } from "../src/cli/usage.ts";
import { main } from "../src/cli/main.ts";
import { harnessNames } from "../src/harness/registry.ts";

const USAGE = usage({ version: "0.0.0", defaultImage: "sand-base:latest", harnesses: harnessNames() });
const topics = docTopics(USAGE);

test("the topics are the pages of the user sections of docs/site.json", () => {
  const site = JSON.parse(readFileSync(join(import.meta.dir, "..", "docs", "site.json"), "utf8")) as { sections: { title: string; pages: string[] }[] };
  const user = site.sections.filter((s) => ["Get started", "Use sand", "Configure"].includes(s.title)).flatMap((s) => s.pages);
  expect([...topics.map((t) => t.file)].sort()).toEqual([...user].sort());
  for (const topic of topics) {
    expect(topic.text.length).toBeGreaterThan(100);
    if (topic.name !== "cli") expect(topic.text).toBe(readFileSync(join(import.meta.dir, "..", "docs", topic.file), "utf8"));
  }
});

test("the list names each topic, and the cli topic is the help text of this version", () => {
  const list = docsList(topics);
  for (const t of topics) expect(list).toContain(`  ${t.name}`);
  expect(docsPage("cli", topics)).toContain("sand docs [<topic>]");
  expect(docsPage("guide.md", topics)).toBe(docsPage("guide", topics));
  expect(docsPage("nope", topics)).toBeNull();
});

test("a link to a topic becomes a sand docs pointer; other links stay", () => {
  expect(terminalText("Read the [User guide](guide.md#2-sign-in) and [x](deploy-new-tenant.md).", topics))
    .toBe("Read the User guide (sand docs guide) and [x](deploy-new-tenant.md).");
});

test("search gives the topic and the line, with no case", () => {
  const hits = docsSearch("REFS/SAND/", topics);
  expect(hits.some((h) => h.startsWith("guide:"))).toBe(true);
  expect(docsSearch("no such text 1f3a", topics)).toEqual([]);
});

test("each command in the help text has its own help with a docs pointer", () => {
  const commands = new Set([...USAGE.matchAll(/^  sand ([a-z][a-z-]*)/gm)].map((m) => m[1]!));
  expect(commands.has("docs")).toBe(true);
  for (const command of commands) {
    const text = commandHelp(USAGE, command)!;
    expect(text).toContain(`  sand ${command}`);
    const topic = /See: sand docs ([a-z-]+)\./.exec(text)![1]!;
    expect(topics.map((t) => t.name)).toContain(topic);
  }
  expect(commandHelp(USAGE, "send")).not.toContain("sand wait");
  expect(commandHelp(USAGE, "nope")).toBeNull();
});

test("sand docs, sand help <command>, and sand <command> --help through main", async () => {
  const out: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const log = console.log;
  process.stdout.write = ((chunk: string) => (out.push(String(chunk)), true)) as typeof process.stdout.write;
  console.log = (...args: unknown[]) => void out.push(args.join(" ") + "\n");
  try {
    expect(await main(["docs"])).toBe(0);
    expect(await main(["docs", "for-agents"])).toBe(0);
    expect(await main(["help", "pull"])).toBe(0);
    expect(await main(["pull", "--help"])).toBe(0);
    expect(await main(["docs", "--search", "sand pull"])).toBe(0);
  } finally {
    process.stdout.write = write;
    console.log = log;
  }
  const text = out.join("");
  expect(text).toContain("for-agents");
  expect(text).toContain("# For agents: learn sand from the CLI");
  expect(text).toContain("See: sand docs git.");
  expect(text).toContain("guide:");
});
