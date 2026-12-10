// The mock records: backends, harnesses, sessions, and their transcripts.
import type { Account, AgentRequest, Backend, Capability, Item, SessionConfigState, SessionSummary, Usage } from "@sand/client-core/types.ts";
import { heartbeatTranscript, Ids, normalizeDiff, reconnectTranscript, shortTranscript, TEST_OUTPUT } from "./content.ts";
import { generateLong } from "./generate.ts";
import { previewText } from "@sand/ui-session/lib/utils.ts";

export const BACKENDS: Backend[] = [
  { id: "docker-nq-desktop", kind: "docker", label: "nq-desktop", state: "online", detail: "Docker 28.4, 12 sandboxes max" },
  { id: "docker-nq-laptop", kind: "docker", label: "nq-laptop", state: "offline", detail: "Last seen 2 days ago" },
  { id: "azure-weu", kind: "azure", label: "westeurope", state: "online", detail: "Container Apps, scale to zero" },
];
const B = (id: string) => BACKENDS.find((b) => b.id === id)!;

export const PROJECTS = [
  { id: "p-personal", name: "Personal", kind: "personal" as const },
  { id: "p-sand", name: "sand", kind: "shared" as const },
  { id: "p-planner", name: "planner", kind: "shared" as const },
];
const P = (id: string) => PROJECTS.find((p) => p.id === id)!;

export const REPOSITORIES = ["acme/sand", "acme/planner", "acme/infra-shared", "acme/drover", "jdoe/dotfiles"];
export const ENVIRONMENTS = [
  { id: "default", label: "default", detail: "Bun 1.3, Node 26, Git, ripgrep" },
  { id: "dotnet", label: "dotnet", detail: "default + .NET 10 SDK" },
  { id: "infra", label: "infra", detail: "default + Azure CLI, Bicep" },
];

// The harness ID is opaque to the UI. Capabilities decide which controls show.
const CONFIG_A: SessionConfigState = {
  model: "claude-sonnet-5-5", thinking: "medium",
  models: [
    { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
    { id: "claude-opus-5-5", label: "Opus 5.5" },
    { id: "claude-haiku-5-5", label: "Haiku 5.5" },
  ],
  thinkingLevels: ["off", "low", "medium", "high"],
};
const CONFIG_B: SessionConfigState = {
  model: "sonnet", mode: "default",
  models: [
    { id: "sonnet", label: "Sonnet", resolved: "claude-sonnet-5-5", effortLevels: ["low", "medium", "high"] },
    { id: "opus", label: "Opus", resolved: "claude-opus-5-5" },
    { id: "haiku", label: "Haiku", resolved: "claude-haiku-5-5" },
  ],
  modes: ["default", "acceptEdits", "plan"],
};
const CONFIG_C: SessionConfigState = { model: "gpt-5", models: [{ id: "gpt-5", label: "GPT-5" }] };

export const HARNESSES: { id: string; label: string; capabilities: Capability[]; config: SessionConfigState }[] = [
  { id: "omp", label: "OMP", config: CONFIG_A, capabilities: ["prompt.steer", "prompt.queue", "session.resume", "session.configure", "permission", "question", "todo", "subagent", "subagent.events", "usage.tokens", "usage.context", "compaction", "config.thinking"] },
  { id: "claude", label: "Claude Code", config: CONFIG_B, capabilities: ["prompt.image", "prompt.steer", "session.resume", "session.configure", "permission", "question", "plan.approval", "todo", "subagent", "usage.tokens", "usage.context", "compaction", "background_jobs"] },
  { id: "copilot", label: "Copilot CLI", config: CONFIG_C, capabilities: ["session.resume", "permission"] },
];
const H = (id: string) => HARNESSES.find((h) => h.id === id)!;

export const ACCOUNT: Account = {
  name: "Sand Owner",
  email: "owner@example.com",
  tenant: "Contoso (personal tenant)",
  agentIdentity: "sand-agent-7f3c (Entra Agent ID)",
  harnesses: [
    { id: "omp", label: "OMP", signedIn: true },
    { id: "copilot", label: "Copilot CLI", signedIn: false },
  ],
  admin: true,
};

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

export interface MockSession {
  summary: SessionSummary;
  items: Item[];
  requests: AgentRequest[];
  usage: Usage;
  /** A mock script that the API starts when a client subscribes. */
  live?: "turn";
}

function make(o: {
  id: string; title: string; project: string; repos: string[]; branch?: string; harness: string; backend: string;
  status: SessionSummary["status"]; attention: SessionSummary["attention"]; unread?: boolean; ago: number; age?: number;
  archivedAgo?: number; mode?: "chat" | "terminal"; items?: Item[]; requests?: AgentRequest[]; live?: "turn";
}, now: number): MockSession {
  const h = H(o.harness);
  const items = o.items ?? [];
  const last = [...items].reverse().find((i) => i.kind === "assistant_message" || i.kind === "user_message");
  return {
    summary: {
      id: o.id, title: o.title, project: P(o.project), repos: o.repos, ...(o.branch ? { branch: o.branch } : {}),
      harness: h.id, harnessLabel: h.label, backend: B(o.backend), mode: o.mode ?? "chat",
      status: o.status, attention: o.attention, unread: o.unread ?? false,
      ...(last && "text" in last ? { lastText: previewText(last.text) } : {}),
      createdAt: now - (o.age ?? o.ago + 2 * HOUR), updatedAt: now - o.ago,
      ...(o.archivedAgo !== undefined ? { archivedAt: now - o.archivedAgo } : {}),
      // A session with a sandbox now: the Activity pane shows the mock start of the sandbox.
      ...(o.status === "paused" || o.status === "archived" ? {} : { sandboxId: `sbx_${o.id}` }),
      capabilities: o.mode === "terminal" ? [] : h.capabilities,
      config: { ...h.config, approvalMode: "auto", approvalStatus: "applied" },
    },
    items, requests: o.requests ?? [],
    usage: { source: "requests", requests: 3 + items.length, subscriptionRequests: 0, unpricedRequests: 0, inputTokens: 18_400 + items.length * 900, cachedInputTokens: 15_000 + items.length * 700, outputTokens: 2_100 + items.length * 140, costUsd: 0.04 + items.length * 0.006, contextUsed: Math.min(190_000, 21_000 + items.length * 1800), contextSize: 200_000 },
    ...(o.live ? { live: o.live } : {}),
  };
}

export function buildSessions(now = Date.now()): MockSession[] {
  // The approval session: the last item is a tool call that waits for the owner.
  const hb = heartbeatTranscript("s1");
  const waitId = "s1_tool_wait";
  hb.push({ kind: "tool_call", id: waitId, name: "bash", status: "running", detail: { type: "shell", command: "bun test test/control && bun run typecheck", cwd: "/workspace/sand" } });

  const q = shortTranscript("s2", "The `items` table needs a new column `parent_item_id`. Plan the migration for SQLite and Postgres.",
    "There are two ways to add the column. I need your choice before I write the migration.");
  const qTool = "s2_tool_ask";
  q.push({ kind: "tool_call", id: qTool, name: "AskUserQuestion", status: "running", detail: { type: "other", title: "Ask the owner", input: { questions: 2 } } });

  const err = new Ids("s3");
  const failedItems: Item[] = [
    { kind: "user_message", id: err.next("user"), text: "Deploy the control plane to the test tenant with `infra/main.bicep`." },
    { kind: "tool_call", id: err.next("tool"), name: "bash", status: "failed", error: "exit code 1", detail: { type: "shell", command: "az deployment group create -g sand-test -f infra/main.bicep", cwd: "/workspace/sand", output: "ERROR: (AuthorizationFailed) The client 'sand-agent-7f3c' with object id '…' does not have authorization to perform action 'Microsoft.Resources/deployments/write' over scope '/subscriptions/…/resourceGroups/sand-test'.", exitCode: 1 } },
    { kind: "assistant_message", id: err.next("asst"), text: "The deploy failed: the agent identity has no role on the resource group `sand-test`. A person with the Owner role must give it **Contributor** on that group. I stopped here." },
  ];

  const sessions: MockSession[] = [
    make({ id: "s1", title: "Add an SSE heartbeat to the session stream", project: "p-sand", repos: ["sand"], branch: "sse-heartbeat", harness: "omp", backend: "azure-weu", status: "running", attention: "approval", unread: true, ago: 2 * MIN, items: hb,
      requests: [{ id: "r1", kind: "permission", toolCallItemId: waitId, title: "Run a shell command", preview: "bun test test/control && bun run typecheck" }] }, now),
    make({ id: "s2", title: "Plan the migration for parent_item_id", project: "p-sand", repos: ["sand"], branch: "items-parent", harness: "claude", backend: "docker-nq-desktop", status: "running", attention: "input", unread: true, ago: 9 * MIN, items: q,
      requests: [{ id: "r2", kind: "question", toolCallItemId: qTool, title: "Two questions about the migration", questions: [
        { id: "q1", header: "Method", text: "How do I add the column?", options: ["ALTER TABLE with a default (fast, no copy)", "New table and copy (full control of the order)"], multiSelect: false },
        { id: "q2", header: "Scope", text: "Which stores must the migration support?", options: ["SQLite", "Postgres"], multiSelect: true },
      ] }] }, now),
    make({ id: "s3", title: "Deploy the control plane to the test tenant", project: "p-sand", repos: ["sand", "infra-shared"], harness: "claude", backend: "azure-weu", status: "failed", attention: "error", unread: true, ago: 31 * MIN, items: failedItems }, now),
    make({ id: "s4", title: "Make the bridge reconnect with its cursor", project: "p-sand", repos: ["sand"], branch: "bridge-reconnect", harness: "claude", backend: "docker-nq-desktop", status: "running", attention: "none", ago: 0, items: reconnectTranscript("s4"), live: "turn" }, now),
    make({ id: "s5", title: "Port the terminal view to xterm 6", project: "p-sand", repos: ["sand"], branch: "xterm6", harness: "omp", backend: "azure-weu", status: "running", attention: "none", ago: 1 * MIN,
      items: shortTranscript("s5", "Port `src/web/index.html` to `@xterm/xterm` 6. Keep the WebSocket ticket flow.", "I am in the middle of the change. The fit addon has a new import path.") }, now),
    make({ id: "s6", title: "Fix the flaky checkpoint test", project: "p-personal", repos: ["sand"], harness: "omp", backend: "docker-nq-desktop", status: "moving", attention: "none", ago: 4 * MIN,
      items: shortTranscript("s6", "`test/checkpoint.test.ts` fails one time in ten on Windows. Find out why.", "The test uses the real clock. I will move this session to Azure to compare with Linux.") }, now),
    make({ id: "s7", title: "Write the release notes for 0.7", project: "p-sand", repos: ["sand"], harness: "claude", backend: "azure-weu", status: "idle", attention: "review", unread: true, ago: 48 * MIN,
      items: shortTranscript("s7", "Write the CHANGELOG entry for 0.7 from the commits since 0.6.0.", "The entry is in `CHANGELOG.md`. It has 4 additions, 2 changes, and 1 fix. I did not commit it. Please read it first.", [
        { kind: "tool_call", id: "s7_tool_x", name: "Edit", status: "completed", detail: { type: "edit", path: "CHANGELOG.md", diff: "--- a/CHANGELOG.md\n+++ b/CHANGELOG.md\n@@ -1,3 +1,14 @@\n # Changelog\n \n+## 0.7.0\n+\n+### Added\n+- `sand session list` shows the backend of each session.\n+- The control plane sends a heartbeat on the session stream.\n+- Pause and resume for Azure sandboxes.\n+- Agent identity through Entra Agent ID.\n+\n+### Fixed\n+- `sand attach` keeps the terminal size after a resize.\n+\n ## 0.6.0\n" } },
      ]) }, now),
    make({ id: "s8", title: "Spike: Solid 2 virtual list", project: "p-personal", repos: ["sand"], harness: "omp", backend: "docker-nq-desktop", status: "idle", attention: "review", unread: false, ago: 3 * HOUR,
      items: shortTranscript("s8", "Measure the Solid 2 view of spike 0.7 at 6x CPU throttle.", "At 6x the scroll p95 is 29 ms (target 33 ms). The React view is 44 ms. Details are in `results/summary-final.md`.") }, now),
    make({ id: "s9", title: "Refactor the harness registry", project: "p-sand", repos: ["sand", "planner", "infra-shared"], harness: "copilot", backend: "docker-nq-desktop", status: "idle", attention: "none", ago: 5 * HOUR,
      items: shortTranscript("s9", "Rename `HarnessAdapter` in `src/harness/registry.ts` to `TerminalHarness`.", "Done. 7 files changed. The tests pass.") }, now),
    make({ id: "s10", title: "Explore Turso for per-agent databases", project: "p-personal", repos: ["sand"], harness: "claude", backend: "azure-weu", status: "paused", attention: "none", ago: 26 * HOUR,
      items: shortTranscript("s10", "Read about Turso and AgentFS. What would a database for each agent give sand?", "A summary is in `docs/research/notes-turso.md`. The session is paused; a new prompt starts a sandbox again.") }, now),
    make({ id: "s11", title: "nq-dev shell", project: "p-personal", repos: ["dotfiles"], harness: "claude", backend: "docker-nq-desktop", status: "idle", attention: "none", ago: 2 * DAY, mode: "terminal" }, now),
    make({ id: "s12", title: "Long session: 3,000 items", project: "p-planner", repos: ["planner"], harness: "omp", backend: "azure-weu", status: "idle", attention: "none", ago: 6 * HOUR, age: 9 * DAY, items: generateLong("s12") }, now),
    make({ id: "s16", title: "Scratch chat without a repository", project: "p-personal", repos: [], harness: "claude", backend: "azure-weu", status: "idle", attention: "none", ago: 7 * HOUR }, now),
    // Ended sessions: read-only.
    make({ id: "s13", title: "Sign in with Entra Agent ID", project: "p-sand", repos: ["sand"], branch: "agent-identity", harness: "claude", backend: "azure-weu", status: "archived", attention: "none", ago: 3 * DAY, archivedAgo: 3 * DAY,
      items: shortTranscript("s13", "Make the bridge get a token for the agent identity through the control plane.", "The flow works in the personal tenant: the control plane gets the agent token and gives the bridge a token for one generation. The branch is `agent-identity`.", [
        { kind: "tool_call", id: "s13_t", name: "Bash", status: "completed", detail: { type: "shell", command: "bun test test/control/identity.test.ts", output: TEST_OUTPUT.replace(/stream/g, "identity"), exitCode: 0 } },
      ]) }, now),
    make({ id: "s14", title: "Spike 0.3: native resume", project: "p-sand", repos: ["sand"], harness: "omp", backend: "docker-nq-desktop", status: "archived", attention: "none", ago: 6 * DAY, archivedAgo: 6 * DAY,
      items: shortTranscript("s14", "Resume an OMP session from a copied session file in a new sandbox.", "`omp session pack` and `unpack` work. A session with three turns is 0.7 MB to 1.6 MB.") }, now),
    make({ id: "s15", title: "Remove the old web page", project: "p-planner", repos: ["planner"], harness: "copilot", backend: "docker-nq-laptop", status: "archived", attention: "none", ago: 12 * DAY, archivedAgo: 12 * DAY,
      items: shortTranscript("s15", "Delete `web/legacy/` and its routes.", "Deleted. The router has 3 fewer routes.") }, now),
  ];
  for (const s of sessions) {
    s.items = s.items.map((it) => it.kind === "tool_call" && it.detail.type === "edit" && it.detail.diff
      ? { ...it, detail: { ...it.detail, diff: normalizeDiff(it.detail.diff) } } : it);
  }
  return sessions;
}
