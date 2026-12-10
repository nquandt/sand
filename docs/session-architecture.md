# Session architecture: research and recommendation

Status: historical research and recommendation from November 2026, not a current architecture description. Sand now stores separate session records, events/items and transcripts in the control-plane session store; a sandbox is the runtime. See [UI architecture](ui-architecture.md) and [control plane](control-plane.md).

The question: how must `sand` keep, stop, resume, and move agent sessions in the long term,
if we start from how engineers use the agents?

Each fact has a mark: **[V]** read in a primary source, **[S]** from secondary sources, **[I]** our inference.
The source list is at the end.

## Summary

1. The early Sand model coupled a session to its sandbox; current code stores separate session records and transcript items in the control plane.
2. No product moves a live agent process between a laptop and a cloud. They move a transcript and a Git reference. [V]
3. On a phone, each product shows messages and diffs, not a terminal copy. [V]
4. Engineers prefer a new session with a written handoff to a very long session. [S]
5. We do not own the agent loop (OMP, Claude Code). Thus only two of the four known patterns are open to us.
6. Recommendation: keep the agent in the sandbox, but put the session record, the transcript, and a workspace
   checkpoint outside the sandbox. Use the resume option of the agent to start it again in a new sandbox.
   Keep the memory suspend of the cloud provider as a fast path on the same host.

## How engineers use the agents

- Supervised use is still the larger part: 63% of engineers seldom or never let an agent work alone. [S]
- Background use grows most where a company owns the sandbox (Stripe, Ramp). The verification loop (tests) makes it work. The review speed of the person is the limit. [S]
- On a phone, the actions are: get a notification, read the progress, answer a question or a permission request, send a short message, look at a diff, start a task. [V]
- Hand-off between local and cloud has a branch and the conversation as the transfer unit. It is not symmetrical in any product. [V]
- Most engineers run one to four agents. The limit is the number that one person can review. [S]
- A stopped cloud machine gives back the conversation, but not the shell commands and the subagents that ran. [V]

### The journeys and what each one needs

| Journey | What the session model must give |
|---|---|
| Start on the laptop, look from the phone | A transcript outside the client, structured events, a notification when the agent waits, an answer from each device |
| The laptop sleeps, the agent continues | The agent runs apart from the client. `sand` has this. |
| Send the work to the cloud before you go | A workspace checkpoint and the transcript, then a start in a new sandbox |
| The sandbox is gone, continue tomorrow | The transcript and the checkpoint outside the sandbox, and a recipe to make the sandbox again |
| Some tasks at the same time, go to the one that waits | A list with the status (works, waits, ready for review, failed) |
| Review and complete locally | A diff, a pull request, a checkout of the branch |
| A colleague looks or takes over | A link for the team. Take-over as a new session from the branch and a summary |

### Used much, and used little

- **Necessary:** a session that continues without the client; the list with the status; the "waits for me" signal; an answer from each device; the diff and the pull request as the result; the transcript outside the sandbox; idle stop with a resume that gives back the conversation.
- **Of value:** a handoff into a new session; a move by branch; a team link; audit and retention; cost limits; fast start from a snapshot.
- **Seldom used:** resume of very old sessions; live process migration (no product has it); more than one TUI on one session; ten or more agents for one person.

## How the agents keep a session

| Agent | Where the session is | Resume in a new process on a different machine | Structured interface |
|---|---|---|---|
| pi | One JSONL file for each session, in a folder named from the work folder. The entries make a tree. [V] | Copy the file. The work folder path must be the same for headless use. [V] | `--mode rpc` (JSON lines), SDK. One client for each process. [V] |
| OMP | As pi, plus a blob folder for large data. [V] | Copy the file and the blobs. [V] | `--mode rpc`, `omp acp`, SDK. `/collab` shares a live session through a relay. [V] |
| Claude Code | One JSONL file for each session under `~/.claude/projects`. [V] | Copy the file, then `--resume <id>`. `--resume` takes a session ID or a name, not a path (spike 0.3). The Agent SDK has a `SessionStore` that mirrors the transcript to object storage. [V] | `-p --output-format stream-json`, the Agent SDK. Remote Control needs a claude.ai login. [V] |
| OpenCode | SQLite behind a server. [S] | No resume by file copy. The model is: keep the server, attach clients. [I] | HTTP API and an event stream. Many routes are experimental. [V] |
| Codex | One JSONL file for each session. [S] | Works by file copy, but not documented. [S] | `codex exec --json` (stable), `codex app-server` (experimental). [V] |

The common base that is real today [I]:
**a session is an append-only transcript file, a work folder at the same absolute path, and credentials that come from a different place. A CLI option resumes it in a new process.**
OpenCode is the exception.

The Agent Client Protocol (ACP) is the only structured protocol that many agents have (OMP directly; Claude Code, Codex, and pi through adapters). [V]
It has `session/load` and `session/resume`. Its only standard transport is stdio, thus one client for each agent process.
A remote transport is in work. Attach of more than one client is an open proposal. [V] [S]

## The four patterns

| | A. The sandbox holds all state | B. The record is outside, the agent runs in a replaceable sandbox | C. The agent loop is outside the sandbox | D. A durable-execution engine owns the loop |
|---|---|---|---|---|
| What moves | A disk or VM snapshot | The transcript, a Git reference, the changes that are not committed | Nothing for the session | The history of the engine |
| What is lost | Disk only: the processes. Memory: only the connections | The processes, the shell state, caches, files that are not in the checkpoint | As B for the sandbox | The step in progress runs again |
| Cost | The full disk for each session. Tied to one provider | Small objects. SQLite and Blob are sufficient | A place to run the loop | An engine or a database |
| Open to us | Yes. This is `sand` today | Yes, with the resume option of the agent | Only if we write a harness | No |
| Examples | E2B, Sprites, Daytona, Codespaces | Claude Code cloud and teleport, Devin handoff, Copilot agent, OpenHands | Anthropic Managed Agents, Cloudflare Agents | Temporal, LangGraph, DBOS |

The product-to-pattern map is our inference.

A memory snapshot (pattern A with memory) keeps the processes, but only on the same provider.
It can never go between Docker on a laptop and Azure. [I]

## Recommendation for `sand`

Use pattern B as the base, and pattern A with memory as a fast path on the same host.

### The objects

The recommendation below treated the sandbox as today's unit and proposed making the session the engineer-facing unit. The implementation now has separate session records; a session may use a sandbox as its runtime.

| Object | Where it is | Contents |
|---|---|---|
| Session record | Control plane (SQLite) | ID, owner, harness and version, model, repository, base commit, branch, state, last summary, the placement at this time |
| Transcript | Blob, mirrored from the sandbox | The files of the agent in their own format (JSONL; for OMP also the blobs). Append only |
| Workspace checkpoint | Git remote, or a Git bundle in Blob | The work-in-progress commit or bundle, and a list of extra files that are not in Git |
| Sandbox recipe | Session record | Image digest and setup steps. Not the cache contents |
| Placement | Docker or Azure | The live sandbox. Replaceable |

Rules that follow:

- The work folder is `/workspace` in each sandbox. `sand` has this. The agents find a session by this path.
- The harness version is in the record, because the transcript formats are private to each agent and change.
- Credentials are references only. `sand` has this through the control plane.
- With no control plane, the same objects are files on the computer of the engineer. Local sandboxes continue to work alone.

### The operations

| Operation | Meaning |
|---|---|
| Stop | Write the checkpoint and the last transcript part, then stop the sandbox |
| Resume (same sandbox) | Start the sandbox. If the provider kept the memory, the agent still runs. If not, start the agent with its resume option |
| Restore (new sandbox) | Make a sandbox from the recipe, get the checkpoint, put the transcript in place, start the agent with its resume option |
| Move | A restore on a different backend. The archive of `/workspace` and `/state` is not necessary then |
| Handoff | A new session from the branch and a summary of the old session |
| Delete | Remove the placement. The record and the transcript stay until the retention time ends |

Tell the agent after a restore which processes stopped. Claude Code does the same. [V]

### The view

- Keep the terminal path for work at a PC. It is good there, and OMP gets us far with it.
- Add a structured path later for the phone and the list: a small program in the sandbox starts the agent in its
  structured mode (`omp acp` or `--mode rpc`; Claude Code stream-JSON or the ACP adapter), keeps the event log,
  and gives the events to more than one client through `sand-link`. ACP is the first candidate for the common form.
- The session record does not depend on this decision. Thus we can do the record first and the view later.

### What we must not build

- Live process migration between hosts.
- A harness of our own, or a durable-execution engine.
- More terminal multiplexer functions. The one-size limit of a terminal is not worth more work.

## A possible sequence

1. **Session record and transcript mirror.** A session gets a record. A small step in the sandbox sends new transcript data to the control plane. A lost sandbox then loses no conversation.
2. **Workspace checkpoint by Git.** A push of a work-in-progress reference, or a bundle to Blob for a workspace that came from a local copy.
3. **Restore.** Make a new sandbox from the record and resume the agent. This is also the new `move`, for Docker to Azure and back.
4. **Status and the "waits" signal.** The list shows which session waits for the engineer.
5. **Structured view.** The program in the sandbox and the message view in the page.
6. **Handoff.** A summary and a new session.

Steps 1 to 3 need no change of harness and no new service.

## What `sand move` does today (test of 2026-11-22)

The owner agreed with the direction. The owner's requirement is the result: the work must go from one backend to a different one. A pause on one side and a resume on the other side is sufficient.

`sand move` gives this result today, with the archive of `/workspace` and `/state`:

- A Docker sandbox with an OMP session and changes that were not committed went to Azure in 16 seconds. The cloud sandbox came from the control plane.
- The session file and the workspace changes were the same after the move.
- OMP on Azure opened the same conversation with the same model, through the gateway of the control plane.
- The move from Azure back to Docker, and to Azure again, gave the same files.

Limits of this test:

- The test sent no new prompt to the model after the move.
- The gateway settings of the agent come from `sand agent`, not from the move. Before `sand agent` ran, OMP could not restore its model.
- The processes in the sandbox do not move. This agrees with all products in this document.
- The test did not include Claude Code.

Thus the steps in "A possible sequence" are not necessary for a move. They are necessary for a sandbox that is lost, for a small and fast move of a large workspace, and for the session as the unit that the engineer sees.

## Not known, and tests before a decision

- OMP: resume in a new sandbox from only the session files. Tested in spike 0.3: it works (`docs/research/spike-native-resume.md`).
- Claude Code: resume in a new sandbox from a copied JSONL file. Tested in spike 0.3: it works.
- OMP: does `omp acp` support `session/load`? Tested in spike 0.1: yes, it replays the history (`docs/research/spike-omp-interface.md`).
- OMP `/collab`: where is the relay, and can a company host it? Not known. Do not use it before this is clear.
- OpenCode: the behaviour with two clients that write at the same time. Not tested.
- How often engineers use hand-off and phone check-in: no measured data was found.
- A transcript after compaction: the original messages are not in a teleport copy. [V] The effect on our mirror is not known.

## Sources

Usage:
- https://stackoverflow.blog/2026/05/27/agents-on-a-leash-agentic-ai-remains-mostly-monitored-at-work
- https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents
- https://www.infoq.com/news/2026/01/ramp-coding-agent-platform
- https://simonwillison.net/2025/oct/5/parallel-coding-agents/
- https://ampcode.com/news/handoff
- https://techbytes.app/posts/ai-coding-agent-setups-from-663-hacker-news-comments/
- https://upstash.com/blog/how-background-coding-agents-keep-working

Platforms:
- https://www.anthropic.com/engineering/managed-agents
- https://code.claude.com/docs/en/claude-code-on-the-web
- https://code.claude.com/docs/en/remote-control
- https://code.claude.com/docs/en/agent-sdk/session-storage
- https://docs.openhands.dev/sdk/arch/conversation
- https://developers.cloudflare.com/agents/concepts/long-running-agents/
- https://docs.e2b.dev/sandbox/persistence.md
- https://docs.fly.io/sprites/concepts/lifecycle
- https://modal.com/docs/guide/sandbox-snapshots.md
- https://learn.microsoft.com/en-us/azure/container-apps/sandboxes-overview
- https://docs.devin.ai/work-with-devin/devin-handoff.md
- https://docs.temporal.io/develop/python/integrations/openai-agents-sdk

Agents:
- https://raw.githubusercontent.com/earendil-works/pi/main/packages/coding-agent/docs/session-format.md
- https://raw.githubusercontent.com/earendil-works/pi/main/packages/coding-agent/docs/sdk.md
- https://raw.githubusercontent.com/can1357/oh-my-pi/main/docs/session.md
- https://code.claude.com/docs/en/agent-sdk/sessions
- https://code.claude.com/docs/en/headless
- https://opencode.ai/docs/server/
- https://learn.chatgpt.com/docs/app-server
- https://agentclientprotocol.com/protocol/session-setup
- https://agentclientprotocol.com/rfds/streamable-http-websocket-transport.md
