# Elicitation: questions, answers, suspend and notifications (design)

Status: E1, E2, E3, E4, E6, E7 and E8a are built; E5 and E8b remain planned. E7's dev-tenant manual check needs an
operator-owned Workflows webhook, and E8a's manual Azure run is not done. The owner approved the features. This page
is the design and the slice plan; section 4.1 lists where the build of E4, E6 and E8a differs from it.

Marks: **[code]** means read in the code of `origin/main` (`7c0ac09`, version 0.31.0), not run. **[omp]** means read
in the bundled JavaScript of omp 18.22.2 (`/usr/local/bin/omp`, the version of the spike recording), not run.
**[not verified]** means a statement that no test or recording shows.

## 1. The problem

A Copilot agent gave work to a sandbox: `sand new --prompt`, then `sand wait`. The omp agent in the sandbox called
its `ask` tool (an HTML form). For two hours no person and no caller saw the question. `sand wait` reported
`running` on each poll, and the keep-alive of the control plane kept the cloud sandbox awake for the whole time.

The owner approved these features (this page designs them):

1. Every question of the agent is a request that a person or a parent caller can see and answer, with the raw form.
2. A "needs input" signal on the session and on the prompt, and events on the event feed.
3. `sand wait` returns at once with the question; `sand requests` and `sand answer`.
4. Routing of questions: `--questions parent|human|off`.
5. A durable suspend while the session only waits for an answer.
6. Notifications to the owner, Teams first.
7. Who may answer, and the audit records.

## 2. Today

### 2.1 How omp asks, and what Sand makes of it

- **The `ask` tool of omp 18.22.2 takes one HTML `<form>`** (parameter `html`) [omp, `packages/coding-agent/src/tools/ask.ts`].
  When the UI has `formDialog`, omp shows the whole form. Else omp asks field by field: a radio group is one `select`,
  a checkbox group is a loop of `select` requests (each reply toggles one row, "Done selecting" ends it), the "Other"
  row is followed by an `input`, and a text field is an `input` or an `editor` [omp]. The omp changelog says:
  "hosts without it (RPC) answer the `ask` tool field by field through `select`/`input`/`editor`".
- **The rpc-ui UI context of omp has no `formDialog`** [omp]. It has `askDialog` (method `ask`) only after the RPC
  command `set_ask_dialog`, and the `ask` tool does not call `askDialog` [omp]. Sand never sends `set_ask_dialog`
  [code: no match in `src/`].
- **Thus an HTML form becomes requests today, but one field at a time.** A `select`, `input` or `editor` while an
  `ask` tool call is open becomes a `question` request with one question, linked to the `ask` call
  (`src/adapters/omp/convert.ts:982-1006`). The form itself (the HTML, the other fields, the labels) is not in the
  request. It is only in the arguments of the `ask` tool call item (`toolDetail`, default branch,
  `src/adapters/omp/convert.ts:213-218`).
- The `method === "ask"` branch (`src/adapters/omp/convert.ts:971-981`, marked [not verified]) never runs with omp
  18.22.2, because it needs `set_ask_dialog`.
- **Tool approvals:** a `select` with the title `Allow tool: …` and an "Approve…" option is a `permission` request
  (`convert.ts:962-966`). A `confirm` is a `permission` request (`convert.ts:967-970`, [not verified]). A `select`,
  `input` or `editor` with no open `ask` call is a `choice` request (`convert.ts:1008`). `notify` is a notice
  (`convert.ts:943-946`). `setWidget`, `setStatus`, `setTitle` and **`cancel`** make nothing (`convert.ts:948`).
- **`cancel` is lost.** omp sends `extension_ui_request` with method `cancel` and `targetId` when it drops a pending
  UI request: an abort, a steer that interrupts the `ask` ("Ask interrupted by message"), or the `ask.timeout` setting
  [omp]. Sand ignores it, thus the Sand request stays open until the turn ends (`convert.ts:519-522`).
- **Answers:** `ompReplyForDecision` (`convert.ts:120-154`) makes the omp reply. For a field that omp asks in more
  than one request, the converter keeps a plan and answers the next requests itself (`replyForDecision`,
  `convert.ts:317-346`; `planStep`, `convert.ts:384-402`).
- **Approval mode:** the bridge starts omp with `--approval-mode always-ask` (`src/bridge/omp.ts:87-93`). With
  `auto`, the bridge answers each `permission` request itself and hides it (`src/bridge/omp.ts:249-258`). A change to
  `auto` approves the open approvals (`src/bridge/omp.ts:141-145`; with no bridge, `src/control/sessions/api.ts:1436-1445`).
  `auto` never answers a question.
- **Other harnesses:** the Claude converter maps `AskUserQuestion` to `question`, `ExitPlanMode` to `plan`, and other
  tools to `permission` (`src/adapters/claude/convert.ts:196-205`, `:567-584`). No bridge uses it: `sand-bridge` has
  only the omp adapter (`src/bridge/main.ts:56-57`), and Claude Code is disabled (`src/harness/registry.ts:115-122`).
  The legacy turn path runs `omp -p --mode json --auto-approve` (`src/harness/registry.ts:59`); omp makes the `ask`
  tool only with a UI or with `advertiseHeadlessAsk` [omp, `Ak.createIf`], thus that path has no `ask` tool
  [not verified].
- **omp settings that matter:** `ask.enabled` (default true) turns the `ask` tool on or off; `ask.timeout` (default 0,
  off) submits the current values after a time [omp]. `--config <file>` loads "an extra config.yml-style overlay for
  this run", and `--append-system-prompt <text>` adds to the system prompt (`omp --help`). omp has no RPC command to
  remove a tool at run time [omp: the `set_*` commands].

### 2.2 The request in the control plane

- `AgentRequest` (`src/contract/session.ts:53-67`): `kind` is `permission`, `question`, `choice` or `plan`, with
  `title`, `options`, `allowOther`, and `questions` (`id`, `header`, `text`, `options`, `multiSelect`, `defaults`,
  `optional`). `RequestDecision` (`session.ts:70-76`): `allow_once`, `allow_session`, `deny`, `answer` with
  `values: string[][]`.
- The adapter events `request.opened` and `request.closed` (`session.ts:120-121`) fill the table `requests`
  (`src/control/sessions/store.ts:1166-1185`). A turn end or `runtime.exited` cancels each open request and ends the
  processing prompt (`store.ts:1186-1201`); the reducer also clears them (`src/control/sessions/reducer.ts:114-117`).
- **Answer:** `POST /v1/sessions/<id>/requests/<rid>` with `{clientRequestId, resolution}`
  (`src/control/sessions/api.ts:727-740`, `ResolveRequestBody` at `session.ts:746`). Each caller that can load the
  session can answer: the owner (a participant that is not `actor`, `store.ts:458-466`) or the service that made the
  session (`api.ts:624-626`; [service-callers.md](service-callers.md), "The paths a service can use"). The event
  `request.resolved` has the actor and `via` (`store.ts:1562-1567`). The control plane does not check the decision
  against the request.
- **An answer can be lost.** The comment at `api.ts:733` says that a bridge that connects again "gets the open
  requests after `hello`". `afterHello` (`api.ts:2103-2136`) sends no resolution. An answer given while the bridge is
  away is stored as resolved and never reaches omp [code].
- **Read:** the open requests are only in the snapshot `GET /v1/sessions/<id>` (`api.ts:1258`, `store.ts:1384-1389`).
  There is no list route.
- **Status:** `SessionStatus` has no "needs input" value (`session.ts:140`). While a request waits, the status stays
  `running` (`statusAfter`, `reducer.ts:12-29`). `attention` is `approval` for an open permission or plan request and
  `input` for another open request (`attentionOf`, `reducer.ts:31-44`, computed in `settle`, `store.ts:1213-1227`).
  The session stream and the list stream send it (`api.ts:2307-2309`). The web list groups "Waiting" on it
  ([ui-architecture.md](ui-architecture.md), "Status and attention").
- **Precedent:** for the session limits, [control-plane.md](control-plane.md) ("Session deadline and turn limit")
  decided that "a new status value would break older clients that parse the enum". The enum is parsed with zod in
  `session.ts:140` and in `PromptWaitResponse.sessionStatus` (`session.ts:456`), and it is a closed TypeScript union
  in `packages/client-core/src/types.ts:84`.

### 2.3 Wait, result, send

- `GET /v1/sessions/<id>/prompts/<pid>/wait` answers when the prompt is terminal or at the 25-second cap
  (`api.ts:1315-1366`, the check at `:1339`): `{status, prompt, result?, bridge, sessionStatus}`.
- `sand wait` polls until the status is not `running` (`src/client/session-wait.ts:98-103`, `:146-158`). An open
  question is `running` until `--timeout` (exit 124). Exit codes: `sand wait` 0, 1, 124
  (`src/client/session-result.ts:7-9`); `sand result` 0, 3 (running), 1 (`session-result.ts:3-5`); 2 for bad use.
  `sand wait` is `src/cli/main.ts:1264-1279`, its output `main.ts:1166-1176`.
- `sand send --steer` and `--interrupt` (`main.ts:1215-1249`, [turns.md](turns.md)). An interrupt ends the turn and
  cancels its requests. A steer aborts a running `ask` when omp marks the steer with the reason `user`
  [omp, not verified for the RPC `steer` command]; omp then sends `cancel` (lost today, see 2.1).

### 2.4 The event feed

`GET /v1/events` ([service-callers.md](service-callers.md); `api.ts:776-795`) has only sessions with `via`
(`store.ts:1244-1245`). Its types are in `src/contract/service.ts:135-140`: session and prompt events, no request
event. A row has `cursor`, `sessionId`, `type`, `labels`, `at`, `promptId`, `status`, `errorCode`
(`service.ts:143-152`). A `paused` or `failed` session status writes `session.stopped` (`store.ts:1229-1233`).

### 2.5 Suspend, keep-alive and checkpoints

- `sand suspend` exists only for Docker: the Docker backend pauses the container (`src/backends/docker.ts:356`). The
  Azure backend and the control-plane backend have no suspend (`src/backends/azure.ts:107-110`, `:149`, `:419-420`;
  `src/backends/control.ts:27`, `:69-70`). Azure suspends a sandbox by itself after 900 s with no management call, in
  `Memory` mode, and memory is kept only "if Azure can" (`azure.ts:107-110`, `:174`; [control-plane.md](control-plane.md)).
- **Keep-alive:** while a chat session has a queued or processing prompt, the control plane runs `true` in the cloud
  sandbox every 4 to 5 minutes (`api.ts:538-560`, `src/control/keep-alive.ts:2`). A turn that waits for an answer is a
  processing prompt, thus the sandbox stays awake. This was the cost of the two hours.
- **Bridge recovery:** a processing prompt with no bridge for 5 minutes is interrupted with `bridge_lost`, and a new
  harness process also interrupts it (`api.ts:484` and [control-plane.md](control-plane.md), "Waiting for a session prompt").
- **Checkpoints** happen at a turn end, or in a long turn at a point with no running tool
  ([session-state.md](session-state.md), section 3; `src/bridge/bridge.ts:196-205`, `runningTools.size > 0`). The open
  `ask` call is a running tool, thus no checkpoint happens during a question.
- **Retire** is a checkpoint and the removal of the compute; the next prompt restores it, and an automatic retire
  runs after 48 hours with no activity ([session-state.md](session-state.md), section 5). "Sand never runs an
  interrupted tool again by itself" (same section).
- **A pending omp UI request lives only in memory:** in the `pendingRequests` map of the rpc-ui process, with IDs of
  that process [omp]. At a start with `--resume`, omp adds a tool result to each tool call of the last assistant
  message with no result: "Previous OMP process exited before this tool returned; its outcome is unknown."
  (`isError: true`) [omp, not verified on a run]. A restart thus loses the question, and the model sees an error
  result for its `ask`.
- The bridge skips a `prompt.start` whose prompt ID it knows (`bridge.ts:499`), and ignores a command type that it
  does not know (`bridge.ts:530-531`).

### 2.6 Who is the parent

- **No session has a parent link.** A session of a service has `via` (`session.ts:418-419`). A session of an agent
  host has the owner `agent:<identity>`, `via` (the host), and an actor on each change (`api.ts:79-89`, `:628`).
  Labels are opaque to Sand (`session.ts:319`): a label such as `purpose=subagent` means nothing to Sand.
- A sandbox can get a token for a child sandbox; the token tree (`parentHash`) exists only for revocation
  (`src/control/service.ts:4883-4924`, `src/control/store.ts:398-403`). A sandbox cannot use the session API
  (`userOnly`, `service.ts:3028-3033`, used at `:1131-1133`).
- **The CLI caller of `sand new --prompt` is the owner:** the person's Entra token. Sand cannot tell a Copilot agent on
  the laptop from the person.
- Platform ADR 0015 (one identity model): every request carries `owner`, `actor` and `via` (decision 2); grants have a
  scope (decision 3); the audit has `at`, `action`, `owner`, `actor`, `via`, `approver`, `outcome`, `detail` with no
  secret and no prompt content (decision 6). Sand's audit table has only `actor`, `action`, `detail`
  (`src/control/store.ts:410-413`) and `via` (`service.ts:5413-5423`); ADR 0015 gap 10 (slice ID-5) aligns it.

### 2.7 Notifications

Sand sends no notification. The owner sees `attention` in the web list. omp has a desktop notification for `ask`
(`ask.notify`), but rpc-ui sets `PI_NOTIFICATIONS=off` [omp].

## 3. Design

### 3.1 Every question is a request

**Contract (additive, all optional):**

```ts
// AgentRequest
form?: {
  html: string;            // the raw <form> of the ask call, at most 64 KiB (a longer form: no html, fields only)
  fields: FormField[];     // in the order that omp asks them
};
interface FormField {
  name: string;            // the name attribute: the key of the answer
  label: string;           // the text that omp shows (label, legend or name)
  kind: "choice" | "text";
  multi: boolean;          // checkbox group or <select multiple>
  required: boolean;
  options?: { value: string; label: string }[];
  other: boolean;          // the field takes free text ("Other (type your own)")
  multiline: boolean;      // <textarea>
  defaults: string[];      // checked options or the prefilled text
}

// RequestDecision, type "answer"
fields?: Record<string, string | string[]>;  // by field name; for a form request
```

**The converter makes one request for the whole form.** At the first field request of an open `ask` call, it parses
the `html` argument of that call with Bun's `HTMLRewriter` (no new dependency), in the order of the named controls,
as omp does. It opens one `question` request with the ID `<ask tool call ID>/form`, `form` as above, and one entry in
`questions` for each field. Thus the web card of today (`packages/ui-session/src/components/requests.tsx`) shows the
form with no change, and `values` stays valid.

When the answer comes, the converter makes a plan for all fields (it extends `AnswerPlan`) and answers the current
omp request and each next one from the plan. Two guards keep it safe, as the rule of `toolForApproval` ("a wrong link
is worse than no link"):

- **Mismatch:** each omp request must match the expected field (the same text and the same option labels). Else the
  plan ends, and that omp request opens a request of its own, as today.
- **Invalid text:** omp asks a field again with its error in the title (`<question> (<error>)`) [omp]. The converter
  does not answer a field twice; the second ask opens a request of its own with the error.

**`cancel`** with `targetId` closes the Sand request of that omp request (`request.closed`, outcome `canceled`).

**Approvals** stay as they are: they are requests already. `auto` keeps answering them in the bridge.

**How to answer an HTML form.** Give the values by field name:

| Field | Value |
| --- | --- |
| Radio group, `<select>` | one option value or label (case is ignored) |
| Checkbox group, `<select multiple>` | a list of option values or labels |
| "Other" text (`other: true`) | a value that is not an option |
| Text, `<textarea>` | the text |
| An optional field | leave it out; omp keeps it empty |

```json
{ "type": "answer", "values": [], "fields": { "db": "postgres", "envs": ["dev", "test"], "notes": "Keep v1 tables." } }
```

The control plane fills `values` from `fields` (and `fields` from `values`) before it stores the answer. omp checks
patterns and lengths itself; the control plane checks the rest.

**Validation of every answer (all kinds):** the decision type fits the kind (`answer` for `question` and `choice`;
`allow_once`, `allow_session`, `deny` for `permission` and `plan`); one value list for each question; each value is an
option unless `allowOther` or `other`; a required field has a value. A bad answer is `400 invalid_answer` with the
reason. Today any decision is stored (2.2).

### 3.2 "Needs input" is a flag, not a status

**Decision:** no new `SessionStatus` value. The evidence is in 2.2: the enum is parsed with zod in the contract and
in the prompt wait answer, closed in the client package, and the session-limit design already refused a new value
for the same reason. The signal is:

- **On the session:** the existing `attention` (`approval` or `input`). It already reaches the streams and the list.
  A new field `parked: { at, promptId } | null` tells a suspended session (3.5); its status is the existing `paused`
  ("The session has no sandbox. A prompt starts one.").
- **On the prompt wait:** `PromptWaitResponse` gets `needsInput: boolean`, `parked: boolean`, and `requests:
  OpenRequest[]` (the open requests of this prompt, with `form`). `status` stays `running`. The new query
  `until=input` makes the long poll also answer at once while the prompt has an open request. Without the query the
  route works as today, thus an old CLI does not poll in a tight loop.
- **In the session log:** `request.opened`, `request.closed` and `request.resolved` exist. New control events:
  `request.escalated` and `session.parked`.
- **On the event feed:** new types `request.opened`, `request.answered`, `request.canceled`, `request.escalated` and
  `session.parked`, with two new optional fields `requestId` and `requestKind`. No question text, as for the other
  rows. A caller gets them only with `GET /v1/events?include=requests` in the first release, and by default one minor
  release later (the window rule of ADR 0015), because a consumer that parses `type` as a closed enum would refuse a
  page. The doc of the feed adds: ignore an unknown type. A park writes `session.parked`, not `session.stopped`.

### 3.3 The CLI

`sand wait` (and `sand send --wait`) asks with `until=input`. When the prompt has an open request it prints each
request and how to answer it, then exits with 4:

```text
session ses_… prompt prm_…: needs_input
The agent asks (request toolu_01X/form, question, route parent):
  db      Which database should the migration target?  [postgres, sqlite]   required
  envs    Which environments?  [dev, test, prod]  (more than one)
  notes   Anything else?  (text, optional)
Answer:    sand answer task1 toolu_01X/form db=postgres envs=dev envs=test notes="Keep v1 tables."
Escalate:  sand escalate task1 toolu_01X/form --note "<why you need the owner>"
```

| Command | Exit code |
| --- | --- |
| `sand wait <name> [--timeout <time>] [--through-input] [--json]` | 0 done, 1 failed or lost, 2 bad use, **4 needs input**, 124 timeout |
| `sand send <name> … --wait` | as `sand wait` |
| `sand result <name> [--json]` | 0 done, 1 failed, 3 running, **4 needs input** |
| `sand requests <name> [--all] [--json]` | 0; lists the open requests of the chat session of the sandbox (`--all`: also the answered ones of the last prompt) |
| `sand answer <name> <request ID> <answer>… \| --json <file\|->` | 0 answered, 1 not open or refused, 2 bad answer |
| `sand escalate <name> <request ID> [--note <text>]` | 0 escalated, 1 refused |

- `--through-input` keeps the old behavior: wait until the prompt ends, and print each new question one time on
  standard error. A script that lets a person answer uses it.
- `sand answer` forms: `allow`, `allow-session`, `deny [--message <text>]` for an approval; one positional value for a
  request with one question; `<key>=<value>` pairs for a form (the key is the field name) or for several questions
  (the key is the question ID or its number from 1); a key again adds a value to a multi field; `--json` takes a
  `RequestDecision` or `{"fields": {...}}`.
- JSON output of `sand wait`: `{sessionId, promptId, status: "needs_input", promptStatus, parked, requests: [{id,
  kind, title, questions, form, route, escalated, answer}]}`; `answer` is the command line to answer.
- `needs_input` is a word of the CLI output, not of the API. [turns.md](turns.md) is a preview page, thus the new
  status and exit code need no window; the upgrade note names them.
- The words stay apart from `sand approvals`, `sand approve` and `sand deny`, which are Git access requests.

### 3.4 Routing: `--questions parent|human|off`

A session has the setting `questions: { route, escalateAfterSeconds, parkAfterSeconds }` and records
`questionsParent`, the principal that created the session (`user:<oid>`, `service:<appId>`, or the host with the
actor). It is in the create body (`POST /v1/sessions`), in `PATCH /v1/sessions/<id>`, and in the snapshot. The CLI
takes `--questions <route>` and `--escalate-after <time>` on `sand new`, `sand agent`, `sand chat`, and on `sand send`
when it makes the session.

| Route | Who learns of a request first | Who may answer | Notification to the owner |
| --- | --- | --- | --- |
| `parent` | The creator: `sand wait` returns with 4; a service or host gets the feed event | The owner and the parent | At `escalate`, or when the request is still open after `escalateAfterSeconds` |
| `human` | The owner (web, list stream); `sand wait` also returns with 4 | The owner only | When the request is still open after the notify delay (3.6) |
| `off` | Nobody: the agent has no `ask` tool | — | None for questions; turn failed and done as configured |

**Defaults for each kind of caller:**

| Caller | How Sand knows | Route | Escalate after |
| --- | --- | --- | --- |
| A person in the web app, `sand chat`, `sand agent` | a person token, no `questions` in the body | `human` | — |
| A person's CLI with no terminal session: `sand new --prompt`, `sand send` that makes the session | the CLI sends `questions.route: "parent"` | `parent` | 30 minutes |
| A service (`delegated` or `app`) | `via` | `parent` | none; the service sets it |
| An agent host (owner `agent:<identity>`) | host path | `parent` | none; `human` is `400 invalid` (no person owner) |

A session from before this change has no setting and works as `human`.

**`off`.** The bridge asks for the harness settings of the session before it starts omp (new route
`GET /bridge/v1/sessions/<id>/harness`; an old control plane answers 404 and the bridge starts omp as today). With
`off`, the bridge writes an overlay file in its state folder and starts omp with:

- `--config <state>/questions-off.yml` with `ask:\n  enabled: false` (the `ask` tool is gone; omp has no tool switch
  at run time, 2.1);
- `--append-system-prompt "No person and no caller can answer questions in this session. Do not ask. Make a
  reasonable choice, say it in your final answer, and continue. If you cannot continue safely, stop and write a report
  of what you need."`

A change to or from `off` applies at the next start of the harness. `off` with `approvalMode: "ask"` is
`400 invalid` (nobody would answer the approvals). A UI request that still comes (for example a `select` of an
extension) is canceled by the bridge at once, with a notice in the transcript.

**A hard question for the parent.** A parent that cannot answer leaves the request open and escalates it:
`POST /v1/sessions/<id>/requests/<rid>/escalate` with `{clientRequestId, note?}` (at most 1000 characters, redacted),
or `sand escalate`. The control plane writes `request.escalated` (actor, `via`, note), notifies the owner (3.6), and
writes the audit row `request.escalate`. Both the owner and the parent can still answer; the first answer wins, the
second gets `409` (as today). `sand escalate` prints one line for the parent to put in its own thread, for example
`Escalated "Which database…" of sandbox task1 to the owner; the answer resumes the task.` A parent that never comes
back is covered by `escalateAfterSeconds`: a durable timer (one row, as `session_limits`) escalates with the note
"the caller did not answer".

### 3.5 Suspend while waiting: park

**When.** The control plane parks a session when all of these hold for `parkAfterSeconds` (session setting; default
`SAND_PARK_AFTER_SECONDS`, 600 s, under the 900 s Azure auto suspend; 0 turns it off):

- the session has at least one open `question` request, and no open `permission` or `plan` request (see limits);
- each running item is a tool call that an open request links to (`toolCallItemId`); no running subagent and no
  running background job;
- the sandbox is a cloud sandbox of the control plane, with no open terminal keep-alive, and its bridge reported the
  feature `park` in `hello` (a new field `features`; an old bridge is never parked).

**Why not keep the omp process.** The pending UI request lives only in the omp process (2.5). Docker pause keeps it,
but the control plane cannot pause a sandbox on a person's computer. Azure keeps memory only "if Azure can", and a
stop with no memory starts a new omp process, which today ends in `bridge_lost`. Thus the park is designed to be
correct with no memory: a checkpoint, a stopped harness, and a continuation prompt. A kept memory would only make the
resume faster; the design does not depend on it.

**Steps:**

1. The control plane sends `park {commandId, requestIds}` to the bridge.
2. The bridge takes a checkpoint although the linked tool calls run (the one exception to "no running tool"), syncs
   the native mirror, then stops omp. The converter sends `turn.parked {turnId, requestIds}` (a new adapter event)
   in place of `turn.failed`, and keeps the requests open.
3. The bridge answers `command.result` with the checkpoint. The control plane writes `session.parked {promptId,
   requestIds, checkpointId, process}`. The prompt stays `processing`; the requests stay open; the status is `paused`;
   `attention` stays `input`. The keep-alive (`activeCloudSandboxes`) and the bridge recovery
   (`processingSessionIds`) skip a parked session. The feed gets `session.parked`. The audit row is `session.park`
   (actor `system:sand`).
4. The control plane sends `shutdown` (reason `park`) and stops the cloud sandbox (the disk stays). The 48-hour
   automatic retire can later remove the compute; the checkpoint makes that safe.

**The answer resumes it.** The answer is stored as today (`request.resolved`), with `delivered_at` empty. The control
plane then wakes the sandbox through the existing prompt paths (`api.ts:1300-1309`: `wake` for a stopped sandbox,
`revive` for a retired or lost one). After `hello` (always a new omp process), it sends a new bridge command
`prompt.resume {commandId, promptId, content}`. The bridge runs it as a prompt with that prompt ID, without the check
of known prompt IDs, and remembers the command ID (thus a second delivery does nothing). After a restore, the bridge
puts its restore note first, as for `prompt.start` (`bridge.ts:502-503`). The text:

```text
[sand] This sandbox was suspended while your question waited, and omp started again. Your `ask` call <tool call ID>
shows "outcome unknown": that is the restart, not a failure. The answer of <the owner | the caller> is:
{"db": "postgres", "envs": ["dev", "test"], "notes": "Keep v1 tables."}
Continue the task with this answer. Do not ask the same question again.
```

The JSON has the shape of the result of the `ask` tool (the form data by field name) [omp: the `ask-result` prompt].
The continuation turn ends the original prompt: `sand wait` and `sand result` report its final answer.

**Limits (honest):**

- The agent does not get the native return of its `ask`: it gets an error tool result and then a user message. A model
  can still ask again; the text tells it not to.
- State that omp keeps only in memory is lost at the park [not verified which parts; the session file keeps the
  transcript]. Images pasted into an `ask` answer are not supported in the continuation.
- A permission request is not parked in the first version: an approved tool call would be "outcome unknown", and an
  allow after the restart would need a one-time approval that matches the next call of the same tool and arguments.
  Such a session waits in memory, as today, but its keep-alive still runs. A later slice can add the match.
- A Docker sandbox on a person's computer is not parked; it waits in memory.
- The time to resume is the start of the sandbox (or new compute and a restore): minutes, not seconds.
- An omp version that does not add the "outcome unknown" results still works: the continuation text gives the answer.

### 3.6 Notifications, Teams first

**Inside Sand.** The control plane sends the notifications itself (`src/control/notify.ts`). There is no shared
notification service; each product notifies for its own work.

```ts
interface Notice {
  kind: "needs_input" | "permission" | "escalated" | "turn_failed" | "turn_done";
  owner: string;            // user:<oid>
  sandboxName: string; sessionTitle: string; sessionId: string; requestId?: string;
  text?: string;            // redacted, cut; absent when the channel takes no text
  note?: string;            // the escalation note, redacted
  link: string;             // <SAND_PUBLIC_URL>/s/<sessionId>
  at: string;
}
interface NotifyChannel {
  kind: "teams";            // later: "slack" | "discord" | "ntfy"
  render(notice: Notice): { body: string; contentType: string };
  check(url: URL): string | null;   // why the URL is refused, or null
}
```

Only the Teams channel is built (`TeamsNotifications` in `src/control/notify.ts`; the code has no `NotifyChannel` interface yet). Slack, Discord and ntfy later add an implementation of `NotifyChannel`.

**Configuration.**

- **For each owner:** `PUT /v1/notify/teams` with `{url, events?, text?}`, `GET /v1/notify` (configured, host, events,
  text and URL presence as `set`/`not set`; never the URL), `DELETE /v1/notify/teams`, `POST /v1/notify/teams/test`.
  A person only: a service, a host and a sandbox get 403. The webhook signature is in the query, so the URL is sealed
  in `credentials` with provider `notify:teams` and a user-bound context. CLI: `sand notify`, `sand notify teams set`
  (reads the URL from standard input), `sand notify teams test`, `sand notify teams off`. Web: Settings → Notifications.
- **Deployment default:** Set profile `notifyTeams: true` or pass `--notify-teams`, and create the Key Vault secret
  `notify-teams-url` before deploying. Sand references it as `SAND_NOTIFY_TEAMS_URL`; the URL stays in Key Vault. This
  shared channel receives no question text. A person's own URL wins. Personal routes include question text by default;
  `text: false` disables it.
- **The URL check:** `https://`, no user or password, at most 2048 characters, and a host equal to or below an entry of
  `SAND_NOTIFY_HOSTS` (default `.logic.azure.com` and `.powerplatform.com`; the hosts of Workflows URLs in this tenant
  remain to be verified). Office 365 connector webhooks were retired in May 2026 (Microsoft Learn, [Create an Incoming
  Webhook](https://learn.microsoft.com/en-us/microsoftteams/platform/webhooks-and-connectors/how-to/add-incoming-webhook)); only Workflows URLs are expected.

**Set up and verify a Workflows webhook.** In Microsoft Teams, open the target team's channel menu (`...`) → **Workflows**.
Choose the **Send webhook alerts to a channel** template, select the channel, save it, and copy the generated webhook
URL. Microsoft documents this workflow at [Create an Incoming Webhook](https://learn.microsoft.com/en-us/microsoftteams/platform/webhooks-and-connectors/how-to/add-incoming-webhook).
Keep the URL private; the signature in its query is a credential. On a trusted terminal, read it without echo and pipe
it to Sand (the command does not print it):

```sh
read -rsp 'Teams Workflows webhook URL: ' webhook; printf '\n'
printf '%s\n' "$webhook" | sand notify teams set
unset webhook
sand notify
sand notify teams test
```

The test card should appear in that channel. To test the delayed trigger too, leave a question open in a session routed
to `human` for `SAND_NOTIFY_DELAY_SECONDS` (default 120 seconds); confirm the card has an **Answer in Sand** link and
that it opens the session. `sand notify` reports only `set`/`not set`, the hostname and preferences. `sand notify teams
off` removes the personal route; the deployment-wide route, if configured, remains available.

**When it fires** (`events`, default all but `turn_done`):

| Event | Condition |
| --- | --- |
| `needs_input` | A `question` or `choice` request of a `human` session is still open after `SAND_NOTIFY_DELAY_SECONDS` (default 120 s; a person who looks at the chat answers first) |
| `permission` | The same for a `permission` or `plan` request |
| `escalated` | At once, on an escalation (by the parent or by the timer) of a `parent` session |
| `turn_failed` | The prompt failed, and the owner did not read it after the delay (`attention` is still `error`) |
| `turn_done` | Opt-in; the prompt ended, and the owner did not read it after the delay (`attention` is still `review`) |

No notification for a session of an agent owner: Agent Plane notifies for its agents.

**Delivery.** A durable outbox table `notifications` stores one deduplicated row per request/trigger (or prompt/trigger),
with `due_at`, attempts, sent time, last status and completion time, but no URL or rendered message. The writer sweeps
every 15 seconds and once on startup; pending work and retry times survive a restart. One POST with a 10-second
timeout and no redirect. 429 and 5xx: retry after 30 s, 2 min, then 10 min, with at most 5 retries; honor
`Retry-After`. Network errors retry with the same backoff. Other 4xx: no retry; `GET /v1/notify` shows the last status.
The sweep sends at most four requests total per cycle and at most 30 attempts per owner in an hour. A request that
closes before its delay is due creates no outbox row. A crash after Teams accepts a POST but before Sand records its
result can cause that POST to be repeated: the outbox is deduplicated, but HTTP delivery cannot be exactly-once.

**The message** is an Adaptive Card in the Workflows format, at most 28 KB:

```json
{
  "type": "message",
  "attachments": [{
    "contentType": "application/vnd.microsoft.card.adaptive",
    "content": {
      "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
      "type": "AdaptiveCard", "version": "1.4",
      "body": [
        { "type": "TextBlock", "text": "Sandbox task1 needs your answer", "weight": "Bolder", "wrap": true },
        { "type": "FactSet", "facts": [
          { "title": "Session", "value": "Fix the failing test" },
          { "title": "Kind", "value": "Question, 3 fields" },
          { "title": "Waiting since", "value": "2026-12-11 14:02 UTC" } ] },
        { "type": "TextBlock", "text": "Which database should the migration target?", "wrap": true }
      ],
      "actions": [{ "type": "Action.OpenUrl", "title": "Answer in Sand", "url": "https://<control plane>/s/ses_…" }]
    }
  }]
}
```

The link opens the session in Sand web (`apps/sand-web/src/router.tsx:26-27`), where the request card is. The card
has no answer buttons: an answer needs a Sand sign-in.

**Content rules:** each text goes through `redactSecrets` (`src/control/redact.ts:20`) and is cut (title 200, text
500, note 1000 characters). A permission notice names the tool only, never its arguments (a command line can hold a
secret that the redaction misses). No prompt, no transcript, no tool output, no token. `text: false` (per owner) and
the default channel send no question text.

**Later (not in these slices):** a notify tool that the agent can call (through the relay, so that a sandbox gets no
webhook URL), and proactive messages of the Agent Plane Teams bot for sessions of agent owners.

### 3.7 Security

**Who may answer** (and escalate):

| Caller | `parent` route | `human` route |
| --- | --- | --- |
| The owner (a person, participant role `owner`) | answer, escalate | answer |
| The parent service: `via` of the session, may still act for the person (`allowed`; for mode `app` a grant that holds; scope `sessions` after ADR 0015 ID-3) | answer, escalate | read only; answer is `403 not_parent_route` |
| The agent host of an agent owner, with `x-sand-actor` | answer, escalate | — (refused at create) |
| The owner's CLI as the parent | it is the owner | it is the owner |
| Another participant, a sandbox token, another service | no | no |

A service answers approvals today (2.2); it keeps that right in the `parent` route only. An answer is data for the
agent, with the trust of a prompt from the same caller; it gives no new privilege. An approval by a service records
the service as the actor and no approver (ADR 0006 and 0015: an approver is a person).

**Audit** (ADR 0015 decision 6). Actions: `request.answer`, `request.escalate`, `session.park`, `notify.config`,
`notify.send`. Until ID-5 changes the audit table, `owner`, `approver`, `outcome` and `requestId` go into `detail`:

```json
{ "at": "2026-12-11T14:09:12Z", "action": "request.answer", "actor": "service:<appId>", "via": "<appId>",
  "detail": { "owner": "user:<oid>", "approver": null, "sessionId": "ses_…", "requestId": "toolu_01X/form",
              "kind": "question", "decision": "answer", "outcome": "ok" } }
```

No answer value, question text, note, or webhook URL is in an audit row. The session log keeps the answer (it is part
of the transcript, as today). A failed send logs the host and the status code, never the URL.

## 4. Slices

Each slice ships alone, in this order. Each runs the tests of its files, then the full suite once.

| # | Slice | Change | Tests | Status |
| --- | --- | --- | --- | --- |
| E1 | `cancel` closes the request | `convert.ts`: method `cancel` with `targetId` → `request.closed` (`canceled`) | Converter: a `select` of an open `ask` then `cancel` closes it; an unknown `targetId` makes nothing | built — `src/adapters/omp/convert.ts:943`; `test/convert-omp.test.ts:191` |
| E2 | The answer path | `GET /v1/sessions/<id>/requests[?status=open]`; validation (`400 invalid_answer`); `requests.delivered_at` and the delivery of undelivered answers after `hello` of the same harness process | API: the validation table; an answer with no bridge reaches the same process after `hello` once; a new process does not get it (the request was canceled) | built — `src/control/sessions/api.ts:70,800`; `src/control/sessions/store.ts:1393,1418`; `src/control/sessions/schema.ts:102,184`; `test/session-api.test.ts:312,366,410` |
| E3 | Wait returns (the fix of the incident) | `needsInput`, `parked`, `requests` and `until=input` on the prompt wait; `sand wait`, `sand send --wait`, `sand result` exit 4 and print the questions; `--through-input`; `sand requests`, `sand answer`; docs/turns.md, cli.md | `session-wait` with a fake API: a request opens → needs input; an old server (no field) → as today; CLI parse of each `sand answer` form; the long poll answers on `request.opened` | built — `src/control/sessions/api.ts:1403,1426,1455`; `src/contract/session.ts:474`; `src/client/session-wait.ts:110`; `src/cli/main.ts:1121,1201,1255,2555`; `test/session-wait.test.ts:243`; `test/cli-wait.test.ts:270`; `test/cli-requests.test.ts:21`; `docs/turns.md:13` |
| E4 | Feed events | `request.opened`, `request.answered`, `request.canceled`, `request.escalated`, `session.parked`, fields `requestId`, `requestKind`, opt-in `include=requests` | Store: rows for a `via` session only; no text in a row; without `include` the page is as today | built — `src/contract/service.ts:168,180`; `src/control/sessions/store.ts:1158,1449`; `src/control/sessions/api.ts:994`; `src/control/sessions/schema.ts:203`; `test/service-callers.test.ts:1221`. E8a writes `session.parked` (`src/control/sessions/store.ts:1246`) |
| E5 | The HTML form as one request | `AgentRequest.form`, `fields` on the answer; the converter parse (`HTMLRewriter`), the plan for all fields, the mismatch and invalid-text guards | A new rpc-ui recording of omp 18.22.2 (radio, checkbox with "Other", text, textarea, cancel) in `docs/research`; converter tests on it; a mismatch opens a field request | planned — the form contract is present; converter parsing and replay are not |
| E6 | Routing | `questions` setting and defaults; who may answer; escalate route, event, audit; the durable escalate timer; `off` (bridge harness route, overlay, appended prompt, the `ask` approval conflict); `--questions`, `sand escalate` | API: the answer matrix of 3.7; the timer survives a restart; bridge argv with `off`; a recording shows no `ask` tool with the overlay | built — `src/contract/session.ts:95,104,813`; `src/control/sessions/api.ts:192,214,537,576,589,1608,2038`; `src/control/sessions/store.ts:150,589,1542,1559,1568`; `src/control/sessions/schema.ts:158,194`; `src/bridge/omp.ts:26,158,310`; `src/bridge/bridge.ts:295`; `src/cli/main.ts:979,1282`; `test/session-limits.test.ts:401,437,472`; `test/service-callers.test.ts:1254`; `test/bridge.test.ts:262`; `docs/research/recording-omp-questions-off.md` |
| E7 | Teams notifications | Config routes, CLI and web setting; sealed URL; outbox and sweep; Teams renderer; triggers; audit | Renderer: at most 28 KB, no webhook URL, a permission notice has no arguments; fake HTTP server: 429 retry honoring `Retry-After`, no retry on 400, dedupe and restart resume; manual: one real Workflows webhook in the dev tenant | built; dev-tenant manual check pending |
| E8a | Park on demand | Bridge feature `park.2` (`park` in 0.33.0), the checkpoint with linked running tools, `turn.parked`, the parked state, keep-alive and recovery skip, stop of the sandbox, the answer wakes it, `prompt.resume`; an owner route `POST /v1/sessions/<id>/park` to test it | Converter and bridge: `park` keeps the requests, also against what omp sends as it stops; store: the prompt stays `processing`; API with a fake backend: answer → wake → continuation text; a canceled request ends the prompt; an old bridge is never parked; manual on Azure: ask → park → answer → result | built — `src/contract/session.ts:160,493,584,616`; `src/contract/types.ts:230`; `src/adapters/omp/convert.ts:449,473,486`; `src/bridge/omp.ts:224`; `src/bridge/bridge.ts:447,504,554`; `src/control/sessions/schema.ts:164`; `src/control/sessions/store.ts:195,1231,1254,2045,2083`; `src/control/sessions/reducer.ts:23`; `src/control/sessions/api.ts:969,1671,1716,1745,1756,1777,1799,2600,2792`; `src/control/service.ts:4415`; `test/park.test.ts`. Manual Azure run of 0.33.0 (recipe 39): the park resumed at once with no answer (see 4.1, "The stop of omp"); fixed, not run again on Azure |
| E8b | Automatic park | The `parkAfterSeconds` timer with the conditions of 3.5 | API with a fake clock: a running subagent, a background job, an open approval or a terminal blocks the park | planned |

E3 can ship before E2's redelivery part if the incident needs it first: it reads the snapshot `requests` field, which
exists.

### 4.1 As built: E4, E6 and E8a

Deviations from section 3, decided while building E4 and E6:

- **The parent.** There is no separate `questionsParent`: the setting is `questions: { route, escalateAfterSeconds,
  parent }` (table `session_questions`, one row for each chat session). `parent` is `user:<oid>`, `agent:<identity>`,
  or `service:<app ID>`; an agent host is recorded as `service:<host app ID>`, not with its actor (the actor is in
  each event and audit row). `parkAfterSeconds` is not in the setting; E8b adds it.
- **The timer.** Not one row as `session_limits`, but a due time on each request (`requests.escalate_at`, set when the
  request opens and again when the setting changes), swept by the same durable timer as the session deadlines
  (`enforceLimits`, the next due time of the two, at most one hour ahead). A request escalates once
  (`requests.escalated_at`); the second `escalate` is `409`.
- **A session from before E6** has no row: `parent` when it has a `via` (a service keeps the answers that it gave
  before), else `human` (section 3.4 said "works as `human`" for all).
- **Who may change what.** A service also changes the approval mode only in the route `parent` (`auto` answers open
  approvals), and may change the setting only while it is `parent`. `escalate` in the route `human` or `off` is
  `409 not_parent_route` for the owner and `403 not_parent_route` for a service.
- **The CLI.** An explicit `--questions` (or `--escalate-after`) on `sand send`, `sand chat` or `sand agent` also
  changes the route of a session that exists (a `PATCH`); without it, only a session that `sand send` or
  `sand new --prompt` makes gets `parent`. `sand escalate` checks that the request is open before the call.
- **The prompt wait** also returns `route` (not there from an older control plane).
- **The answer audit.** `request.answer` is written for each answer (also by the owner), with `approver` set only for
  an approval by a person (`permission`, `plan`).

The `file:line` claims of sections 2 and 3 were checked against `7c0ac09` (`git show`) and against the code of E4 and
E6. At `7c0ac09` they hold, with one inaccuracy: the audit table (2.6, `src/control/store.ts:410-413`) also has `seq`
and `at`, not only `actor`, `action`, `detail`. Since then E1-E3 moved most lines and made these statements of
section 2 history: `cancel` closes the request (E1, `convert.ts:943`); the decision is checked against the request
(E2, `api.ts:73`); an answer made with no bridge reaches the same omp process after `hello` (E2); a list route exists
(E2); the prompt wait has `needsInput`, `parked` and `requests` (E3). The claims that E4 and E6 build on still hold at
new lines: the feed has rows only for a session with `via` (`store.ts`, `writeServiceEvent`), the answer check of a
service is `user.via && session.via !== user.via` (`api.ts:800`), and omp starts with `--approval-mode always-ask`
after the bridge arguments (`src/bridge/omp.ts:132`).

Deviations from section 3.5, decided while building E8a (park on demand; no `parkAfterSeconds` timer, that is E8b):

- **Who parks.** Only the owner, with `POST /v1/sessions/<id>/park` and `{clientRequestId}` (`403` for a service, as
  the route is a test aid). The audit row `session.park` has the owner as actor and `automatic: false`; E8b writes
  `system:sand`. The answer: `{parked: true, promptId, requestIds, checkpointId}`; when every request got its answer
  during the park, `{parked: false, resumed: true, …}` and the sandbox does not stop; when a request of the park was
  canceled, `{parked: false, canceled: true, …}` (see "A canceled request").
- **The refusals** (`409`): `parked` (already), `park_unsupported` (no session files, not a cloud sandbox of the
  control plane, or a bridge without the feature `park.2`), `no_bridge`, `not_waiting` (no running prompt with open
  requests, or an open approval or choice), `busy` (a running item that no open question links to: another tool
  call, a subagent, a background job), `park_failed` (the bridge did not send `turn.parked`; the turn goes on, and
  an answer stored while the park ran is sent to the running harness then). The terminal keep-alive is not checked:
  the owner decides; E8b must check it.
- **The feature.** `hello.features: ["park.2"]` comes from a bridge whose adapter can park and that has a checkpointer
  (`bridge.ts:447`). The constant is in `src/contract/types.ts`, not `session.ts`: the bridge of the image is built
  with no `zod` (`test/base-recipe.test.ts`, `importClosure`). The bridge of 0.33.0 reported `park`; it lets omp close
  the requests as it stops (see "The stop of omp"), thus the control plane does not park it (`park_unsupported`).
- **The checkpoint and the stop.** The bridge does not change its checkpoint timer: `park` calls the checkpointer
  directly (it syncs the mirror first, `checkpoint.ts:164`). The omp adapter checks the turn twice (before and after
  the checkpoint) and stops omp; a failed checkpoint leaves omp running and the turn goes on. The converter, not the
  bridge, refuses a running tool call that no parked request links to. A `cancel` of omp during the checkpoint (its
  own reason) still closes the request, and the second check then refuses the park.
- **The stop of omp** (a fix after 0.33.0; the Azure run of 0.33.0 resumed the park at once, with no answer). 0.33.0
  stopped omp with the end of its standard input, as for any stop. omp 18.22.2 (rpc mode, recorded with a fake
  model: `omp --mode rpc-ui`, a prompt, an `ask` call with one radio field) then sends, in this order: a `setWidget`
  request; `tool_execution_end` of the `ask` call with `isError: true` and "RPC client disconnected before extension
  UI response completed" (`RpcPendingExtensionRequests.rejectAll` at the end of the input); the `toolResult` message;
  `extension_ui_request` `cancel` with the `targetId` of the dialog (the abort signal of the dialog); `turn_end`,
  `turn_start`, an assistant message with `stopReason: "aborted"` ("Request was aborted"), `turn_end`; then it exits
  with 0, with no `agent_end` and no `prompt_result`. The failure and the aborted message are also in its session
  file, after the checkpoint. The converter closed the request as `canceled` before `turn.parked`, and the park took
  a request that was not open as answered. Now the adapter stops omp for a park with SIGTERM: omp 18.22.2 then exits
  with 143 and writes nothing more to the standard output or to the session file, and `--resume` gives the call the
  result "Previous OMP process exited before this tool returned; its outcome is unknown." (the text of 3.5). The
  converter also drops each message of the omp process from the start of the stop until the next process
  (`stopForPark`), whatever omp sends. A SIGTERM that does not stop omp in 5 s is followed by SIGKILL.
- **A canceled request.** The park resumes only when each request of the park has its answer (`resolved`); a
  `canceled` request is not an answer. A request of the park that is `canceled` (no path of this bridge cancels it
  after the stop: an interrupt and the end of the prompt end the park first) never gets an answer, and the harness
  that asked is gone: the control plane ends the prompt (`canceled`, reason `parked`, an error notice, the park
  ends) and does not send a continuation, since a continuation with no answer lets the agent guess. The park then
  answers `{parked: false, canceled: true, promptId, requestIds, checkpointId}` and the sandbox does not stop; a
  queued prompt runs next.
- **The result has no checkpoint ID** (the `command.result` message has no data). The store takes the newest
  checkpoint of the session when it applies `turn.parked` (the bridge commits it before), and the harness process
  from the last `bridge.connected`. It writes the row `session_parks` and the event `session.parked` in the same
  transaction as `turn.parked`, not after the result.
- **Status `paused`.** `turn.parked` sets `paused` (`reducer.ts:23`); the attention stays `input` (open requests).
  The store ignores `runtime.exited` while parked, and a new harness process does not interrupt the parked prompt
  (`api.ts`, `bridgeUp` and `afterHello`). The store `settle` writes no feed row `session.stopped` for the status
  `paused` of a park: the feed row is `session.parked` (`store.ts:1246`).
- **The end of the park.** `session_parks` loses its row at the `turn.started` of the continuation or at the end of
  the prompt; then the `ask` tool calls that still show `running` end as `canceled` with the reason "parked". The
  bridge remembers the command ID of `prompt.resume` (`resume:<commandId>` in the spool) and the prompt ID, thus a
  later `prompt.start` of the same prompt does not run the first text again.
- **The answer while parked** is stored, never delivered (`delivered: false`, `parked: true` in the answer). When the
  last request of the park has its answer, the control plane sends `prompt.resume` to a connected bridge, else
  wakes the sandbox (`wakeSandbox`, the `wake`/`revive` of the prompt path); the `hello` of the new bridge then sends
  `prompt.resume` (`api.ts:2600`). With no cloud start possible, a notice says `sand start`. A new prompt for a parked
  session waits in the queue and does not wake the sandbox.
- **Interrupt** of a parked prompt cancels the prompt (reason `parked`) and its requests, and ends the park; it does
  not wake the sandbox. A move (`releaseSandbox`) keeps a parked session parked: its checkpoint is the park's.
- **The continuation text** names the question by its header or text for a `select` or `questions` request (a list
  when it has more than one choice) and uses the field names for a form; "the caller" when a service answered.
- **A bridge fix.** The control plane sends `shutdown` while the POST with the result of `park` still runs. Before,
  `shutdown` called `pump`, which returns at once while a POST runs, then stopped the bridge: the result of
  `shutdown` was lost and the control plane waited 30 s. `shutdown` now drains the outbox (`bridge.ts:504`).

The `file:line` claims of sections 2.5 and 3.5 hold at `7c0ac09` and moved since. At `de6fb06` (before E8a): the
Docker suspend is `src/backends/docker.ts:579`; the keep-alive sweep `api.ts:719` (`activeCloudSandboxes`,
`store.ts:1951`); the bridge recovery `api.ts:662` (`processingSessionIds`, `store.ts:1945`); the checkpoint timer
`bridge.ts:199` (`runningTools.size > 0`); the known prompt check `bridge.ts:511` and the restore note `:514`; the
unknown command `bridge.ts:542` (`default`); `wake` and `revive` of the prompt path `api.ts:1534-1535`. The
`keep-alive.ts:2` interval (4 minutes) and the Azure auto suspend (`azure.ts:174`, 900 s, `Memory`) hold.

## 5. Open questions

1. **The default channel of the deployment: question text or not?** It is shared. Recommendation: no text (name,
   kind, time, link); the person's own URL gets text unless `text: false`.
2. **Escalation times.** Recommendation: 30 minutes for the CLI parent, none for a service (it chooses), and the
   notify delay of the `human` route at 120 seconds.
3. **Park: stop or retire at once?** Recommendation: stop (the disk stays, and a kept memory can make it faster), and
   let the 48-hour automatic retire remove the compute.
4. **Approvals by a parent service.** Today a service may answer approvals of its sessions. Recommendation: keep it in
   the `parent` route only, and park approvals in a later slice with a one-time approval that matches the next call.
5. **An omp change upstream.** Replaying a form field by field is fragile (3.1 guards). Recommendation: ask omp for an
   rpc-ui `form` request (one request with the HTML, one reply with the data, as `formDialog` in the TUI and ACP), and
   keep the replay of E5 as the fallback for omp 18.22.x.
