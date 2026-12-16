/**
 * `sand docs` and `sand help <command>`: the user docs in the program, so a person or an agent can learn sand from
 * the CLI alone. The pages are the user sections of docs/site.json ("Get started", "Use sand", "Configure").
 * Bun embeds each imported page in the compiled program. test/cli-docs.test.ts checks that the list follows site.json.
 */
import index from "../../docs/index.md" with { type: "text" };
import forAgents from "../../docs/for-agents.md" with { type: "text" };
import guide from "../../docs/guide.md" with { type: "text" };
import agents from "../../docs/agents.md" with { type: "text" };
import turns from "../../docs/turns.md" with { type: "text" };
import web from "../../docs/web.md" with { type: "text" };
import host from "../../docs/host-agent.md" with { type: "text" };
import git from "../../docs/git.md" with { type: "text" };
import configuration from "../../docs/configuration.md" with { type: "text" };
import mcp from "../../docs/mcp.md" with { type: "text" };
import stableSurface from "../../docs/stable-surface.md" with { type: "text" };

export interface DocTopic {
  /** The name for `sand docs <name>`. */
  name: string;
  /** The file in docs/. */
  file: string;
  /** The first heading of the page. */
  title: string;
  text: string;
}

/** "cli": the help text of this program, not the embedded docs/cli.md, thus it always matches the version. */
export const CLI_TOPIC = "cli";

const PAGES: { name: string; file: string; text: string }[] = [
  { name: "overview", file: "index.md", text: index },
  { name: "for-agents", file: "for-agents.md", text: forAgents },
  { name: "guide", file: "guide.md", text: guide },
  { name: CLI_TOPIC, file: "cli.md", text: "" },
  { name: "agents", file: "agents.md", text: agents },
  { name: "turns", file: "turns.md", text: turns },
  { name: "web", file: "web.md", text: web },
  { name: "host", file: "host-agent.md", text: host },
  { name: "git", file: "git.md", text: git },
  { name: "configuration", file: "configuration.md", text: configuration },
  { name: "mcp", file: "mcp.md", text: mcp },
  { name: "stable-surface", file: "stable-surface.md", text: stableSurface },
];

function titleOf(text: string, fallback: string): string {
  const line = text.split(/\r?\n/).find((l) => l.startsWith("# "));
  return line ? line.slice(2).trim() : fallback;
}

/** The topics. `usageText` is the text of the "cli" topic. */
export function docTopics(usageText: string): DocTopic[] {
  return PAGES.map((page) => {
    const text = page.name === CLI_TOPIC ? `# CLI reference\n\n${usageText}` : page.text;
    return { name: page.name, file: page.file, title: titleOf(text, page.name), text };
  });
}

/** A link to a page that is a topic becomes "text (sand docs <topic>)". Other links stay. */
export function terminalText(text: string, topics: DocTopic[]): string {
  const byFile = new Map(topics.map((t) => [t.file, t.name]));
  return text.replace(/\[([^\]]+)\]\(([^)#\s]+\.md)(#[^)\s]*)?\)/g, (all, label: string, file: string) => {
    const topic = byFile.get(file.replace(/^\.\//, ""));
    return topic ? `${label} (sand docs ${topic})` : all;
  });
}

export function docsList(topics: DocTopic[]): string {
  const width = Math.max(...topics.map((t) => t.name.length));
  return [
    "The docs in this program. Run: sand docs <topic>",
    "",
    ...topics.map((t) => `  ${t.name.padEnd(width)}  ${t.title}`),
    "",
    "Find a word in all topics: sand docs --search <text>",
    "The help of one command: sand help <command>",
    "",
  ].join("\n");
}

export function docsPage(name: string, topics: DocTopic[]): string | null {
  const topic = topics.find((t) => t.name === name || t.file === name || t.file === `${name}.md`);
  return topic ? terminalText(topic.text, topics).trimEnd() + "\n" : null;
}

/** Each line that contains the text (no case), as "<topic>:<line>: <text>". */
export function docsSearch(query: string, topics: DocTopic[]): string[] {
  const needle = query.toLowerCase();
  const hits: string[] = [];
  for (const topic of topics) {
    topic.text.split(/\r?\n/).forEach((line, i) => {
      if (line.toLowerCase().includes(needle)) hits.push(`${topic.name}:${i + 1}: ${line.trim()}`);
    });
  }
  return hits;
}

/** The topic that explains a command best. */
const COMMAND_TOPIC: Record<string, string> = {
  new: "agents", agent: "agents", detach: "agents", chat: "agents", sessions: "agents", session: "agents",
  send: "turns", wait: "turns", result: "turns",
  attach: "web", exec: "web", code: "web", cp: "web",
  pull: "git", "git-failures": "git",
  signin: "guide", signout: "guide", login: "guide", logout: "guide", install: "guide", update: "guide",
  version: "guide", list: "guide", show: "guide", stop: "guide", start: "guide", suspend: "guide", retire: "guide", keep: "guide", roll: "guide", delete: "guide",
  move: "guide", usage: "guide",
  mcp: "mcp", profile: "mcp", gateway: "mcp", host: "host",
  config: "configuration", identities: "configuration", services: "configuration", image: "configuration",
};

/**
 * The lines of the help text for one command: each entry in "Usage:" that starts with "sand <command>", with its
 * more lines. Null: no entry has the command.
 */
export function commandHelp(usageText: string, command: string): string | null {
  const lines = usageText.split("\n");
  const start = lines.findIndex((l) => l === "Usage:");
  const end = lines.findIndex((l, i) => i > start && l === "Options:");
  if (start < 0) return null;
  const body = lines.slice(start + 1, end < 0 ? undefined : end);
  const out: string[] = [];
  let take = false;
  for (const line of body) {
    if (line.startsWith("  sand ")) take = line.startsWith(`  sand ${command} `) || line === `  sand ${command}`;
    if (take && line.trim() !== "") out.push(line);
  }
  if (out.length === 0) return null;
  const topic = COMMAND_TOPIC[command] ?? CLI_TOPIC;
  return ["Usage:", ...out, "", `See: sand docs ${topic}. All options: sand help.`, ""].join("\n");
}
