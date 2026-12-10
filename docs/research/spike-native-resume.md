# Spike 0.3: native resume of OMP and Claude Code

Status: done on 2026-11-25. The scripts are in `spikes/native-resume/`.
Versions: OMP 18.22.2, Claude Code 2.1.331, image `sand-base:latest` (recipe 4), Docker Desktop 28.5.1 on Windows 11.
Model: `claude-haiku-4-5` through the gateway of the control plane (`<control-host>`).

This file uses one mark: **[not verified]** is a statement that we did not run and see.
All other statements come from a run of the scripts or of the same commands by hand.

## The answer

Yes. OMP and Claude Code resume a session in a new sandbox (a different container, a different host name, a different user ID) from only the session files of the harness and the workspace.
The conversation file of the session is sufficient for the conversation. Each harness has one more small set of files that is necessary for one feature: the artifacts of OMP (full output of a long tool result) and the to-do list of Claude Code.
A different path of the work folder needs one extra step: `omp session unpack --cwd` for OMP, and `--resume <id>` (not `--continue`) for Claude Code.

## The question

Can OMP and Claude Code resume a session from session files that were copied to a new sandbox?
Which files are necessary (the minimum set), and how large are they?
Today `sand move` copies all of `/workspace` and `/state` as one archive. This spike tests the smaller form: only the session files of the harness, plus the workspace.

## The method

For each harness:

1. Make sandbox A (`sand new s03-…-a`). Make a small Git repository in `/workspace/demo` (`calc.py` with a bug, `README.md`, one commit).
2. Do a session of two or three turns in print mode. The agent reads `calc.py`, corrects the bug, runs a shell command, and makes `notes.txt`. We tell it the code word `PELICAN-42`.
   For OMP, a third turn runs `seq 100000 199999`. OMP cuts this output and keeps the full output as an artifact (`artifact://0`).
   For Claude Code, the second turn also makes two to-do items.
3. Record all files that the harness wrote, with their sizes.
4. Make sandbox B (a new container). Copy `/workspace/demo` and only the session files from A to B with `tar` (owner and mode stay). Do not copy the home folder. Do not copy the gateway files: sand writes them for each sandbox.
5. In B, resume and ask: "What is the code word, and which files did you change? Answer from this conversation only. Do not use tools."
6. Remove files from the copied set and do the test again, to find the minimum set.
7. Do the extra tests (a) to (d).

## The commands

Run from the repository root in Git Bash:

```
bash spikes/native-resume/omp.sh      # sandboxes s03-omp-a, s03-omp-b
bash spikes/native-resume/claude.sh   # sandboxes s03-cc-a, s03-cc-b
```

Each script makes its two sandboxes, does all steps, and deletes the sandboxes (`KEEP=1` keeps them).
The important harness commands:

| Step | OMP | Claude Code |
|---|---|---|
| A turn | `omp -p --model anthropic/claude-haiku-4-5 --auto-approve '<prompt>'` | `source ~/.sand/claude.env; claude -p --model claude-haiku-4-5 --dangerously-skip-permissions '<prompt>'` |
| The next turn | add `--continue` | add `--continue` |
| Resume a known session | `--resume <id prefix>` | `--resume <full id>` |
| Continue an interrupted turn | `--restore <id>` (needs a terminal) | none; send a new prompt with `--continue` |
| Pack for a different machine | `omp session pack <file>.jsonl <out>.tar` | none |
| Unpack at a different path | `omp session unpack <tar> --cwd <new folder>` | none |

## The output

Short extracts of the real answers in sandbox B.

OMP, B has the full session folder:

```
Code word: **PELICAN-42**
Files changed:
1. **calc.py** – fixed `add()` to return `a + b`
2. **notes.txt** – created with "resume spike"
```

OMP, B has only the `.jsonl` file. The conversation is correct. The read of the artifact fails; the tool result in the session file is:

```
"text":"No artifacts directory found"
```

OMP, work folder at `/workspace/demo2`, `--resume <id>`:

```
Error: Session "01a21110" belongs to a directory that no longer exists (/workspace/demo); run interactively to move it into the current project.
```

OMP, after `omp session unpack /tmp/s.tar --cwd /workspace/demo2`:

```
Code word: **PELICAN-42**
Output: `/workspace/demo2`
```

Claude Code, B has only the `.jsonl` file (no `~/.claude.json`):

```
Code word: **PELICAN-42**
Files changed:
- calc.py (fixed add() bug)
- notes.txt (created with "resume spike")
```

Claude Code, to-do list without and with `~/.claude/tasks/<id>/`:

```
No tasks found. The tasks created earlier are no longer in the system.
---
#1 [pending] write tests
#2 [completed] fix add
```

## The files

### OMP

Session of three turns. Sizes from the script run.

| Path (under `~/.omp/agent/sessions/`) | Size (bytes) | Necessary | What it is |
|---|---|---|---|
| `--workspace-demo--/<time>_<id>.jsonl` | 888,309 | Yes | The transcript: a tree of entries. The first lines have the session ID and the `cwd`. The third turn (the long `seq` output) added about 840 KB to this file, although the tool result that the model saw was cut. We did not examine which field holds these bytes. |
| `--workspace-demo--/<time>_<id>/0.bash.log` (and other `<n>.*.log`) | 700,000 | Yes, for `artifact://<n>` | The full output of a long tool result. Without it, the conversation resumes, but a read of `artifact://0` fails with "No artifacts directory found" (seen in two runs; in a third run the model used a wrong artifact ID, and that run is not valid for this item). With the file, the read gives the lines (`149998\n149999\n150000…`). |
| `--workspace-demo--/<time>_<id>/blobs/*` | 156 (3 files) | No, for the tests here | Compressed contents of files before and after each edit. `changes.jsonl` refers to them. |
| `--workspace-demo--/<time>_<id>/changes.jsonl` | 629 | No, for the tests here | A log of file changes and shell calls. Probably for `/rewind` and the changes view [not verified]. |

`omp session pack` puts exactly these files in one tar (with a `manifest.json` of 115 bytes: ID, `cwd`, OMP version). Thus the pack is the correct unit to carry.

Other files that OMP wrote, and that are not necessary for the resume:

| Path | Size (bytes) | Necessary | Note |
|---|---|---|---|
| `~/.omp/agent/agent.db` | 180,224 | No | SQLite. Model speed data, empty tables for usage, settings, and credentials. No session data in this test. |
| `~/.omp/agent/models.db` | 8,572,928 | No | The model catalog. |
| `~/.omp/natives/18.22.2/*.node` | 136,586,344 | No | Native code; OMP writes it again at the first start. |
| `~/.omp/logs/*.log`, `~/.omp/install-id`, `~/.omp/run/` | small | No | Logs, an ID, sockets. |
| `~/.omp/agent/models.yml` | 473 | Do not copy | Gateway settings. Sand writes them for each sandbox. |

### Claude Code

Session of two turns. Sizes from the script run.

| Path | Size (bytes) | Necessary | What it is |
|---|---|---|---|
| `~/.claude/projects/-workspace-demo/<id>.jsonl` | 698,017 | Yes | The transcript. Each entry has `cwd` and `sessionId`. |
| `~/.claude/tasks/<id>/1.json`, `2.json`, `.lock` | 306 | Yes, for the to-do list | One JSON file for each to-do item. Without it, the conversation resumes, but the to-do list is empty. |
| `~/.claude.json` | 811 | No | A machine ID, a user ID, migration flags, plugin use. Not copied to B; the resume worked. |
| `~/.claude/backups/`, `plugins/`, `.last-cleanup` | 200 | No | Local state. |
| `~/.claude/session-env/<id>/`, `sessions/`, `shell-snapshots/`, `projects/-workspace-demo/memory/` | 0 | No | Empty in this test. |
| `/tmp/claude-1000/-workspace-demo/<id>/tasks/<job>.output` | small | No | The output of a background shell job. Lost with the process (see (d)). |
| `~/.sand/claude.env` | 300 | Do not copy | Gateway settings. Sand writes them for each sandbox. |

The transcript of Claude Code is large for its content. Of 698,017 bytes, about 625,000 are the records `api-request-shape`, `api-request-blob`, `api-request`, and the `prompt_snapshot` attachments.
We removed these records in B. The file became 72,987 bytes (10 %), and the resume still gave the code word and the changed files.
Do not use this removal in the product before more tests: Claude Code can use these records for a feature that we did not test [not verified].

Claude Code wrote no `file-history/` folder in print mode. An interactive session writes one for checkpoints and `/rewind` [not verified].
A session with subagents writes more transcripts under `~/.claude/projects/<folder>/<id>/` [not verified].

## The extra tests

| Test | OMP | Claude Code |
|---|---|---|
| (a) A different host name and user ID | Pass. B has the host name `s03-omp-b` and runs OMP as user ID 1001 (all files changed to owner 1001). The answer has the code word and `1001`. No host name is in the session file. | Pass. Host name `s03-cc-b`, user ID 1001. The answer has the code word and `1001`. |
| (b) The work folder at `/workspace/demo2` (and no `/workspace/demo`) | `--continue` in `demo2` starts a new empty session ("This is the start of our conversation"). `--resume <id>` fails: "belongs to a directory that no longer exists … run interactively to move it". `omp session unpack <tar> --cwd /workspace/demo2` writes the session with the new `cwd`. Then `--continue` in `demo2` works, and `pwd` gives `/workspace/demo2`. | `--continue` in `demo2` starts a new session (it looks only in `projects/-workspace-demo2/`). `--resume <id>` works from `demo2`: the answer has the code word, and `pwd` gives `/workspace/demo2`. Claude Code adds the new entries to the old file under `projects/-workspace-demo/`, with `cwd` `/workspace/demo2`. |
| (c) Only the session files; the workspace changes are not copied | The agent says the code word and the changed files from memory. When we ask it to look, it says: "Changes are NOT there. calc.py still has `a - b`, and notes.txt doesn't exist." With no request to look, it answers from memory and does not see the problem. | The same: "Changes are NOT there. calc.py still has the bug (`a - b`), and notes.txt doesn't exist." In the second run, the answer was only "Working tree is clean—changes were reset/not saved." |
| (d) A new process in the same sandbox after a kill in a turn | The turn ran `sleep 45` as a background job and then waited. We killed OMP after 20 s. The job stopped too (no `done.txt`). `omp -p --restore` fails: "--restore requires an interactive terminal". `omp --restore` in a pseudo-terminal continues the turn: the tool call that was open gets the result "Previous OMP process exited before this tool returned; its outcome is unknown." We did this test two times. Run 1 (by hand): the model checked the files and ended the turn; it thought that the sleep still ran, which was wrong. Run 2 (script): the model ran the sleep again (45 s) and then made `after.txt`; the turn ended correctly. Thus the result after a restore depends on the model. | Claude Code put the `sleep 45` in a background job. We killed Claude Code after 20 s. The job stopped too (no `done.txt`). Claude Code has no `--restore`. A new prompt with `--continue` ("Your last process was stopped … finish the task") worked in both runs: the agent ran the sleep again and made `done.txt` and `after.txt`. |

## What is lost after the resume

| Item | OMP | Claude Code |
|---|---|---|
| The conversation | Kept (`.jsonl`). | Kept (`.jsonl`). |
| The model | Kept: a resume with no `--model` used `claude-haiku-4-5` from the session. Needs the gateway settings in B. | Kept: a resume with no `--model` used `claude-haiku-4-5`. |
| Full output of long tool results | Lost if the artifact files are not copied. | Not tested. Claude Code keeps large results in the transcript or in `/tmp` [not verified]. |
| The to-do list | Not tested [not verified]. | Lost if `~/.claude/tasks/<id>/` is not copied. |
| Running processes, background jobs, shells | Lost (seen in (d)). | Lost (seen in (d)). The job output in `/tmp/claude-1000/` is lost too. |
| The state of the `eval` tool (OMP) | Lost. The session file says: "Eval runtime state is host-retained, not reconstructed from transcript". | Not applicable. |
| A turn in progress | OMP can continue it with `--restore` (terminal only). The result of the open tool call is "unknown". | Lost. A new prompt is necessary. |
| The permission mode | Not kept by OMP in our test: we gave `--auto-approve` at each start [not verified]. | The transcript records `permissionMode` for each prompt. We gave the flag at each start; we did not test a resume without it [not verified]. |
| Subagents | Not tested [not verified]. `--restore` says it also continues the subagents that were running. | Not tested [not verified]. |
| Edit history for undo | `blobs/` and `changes.jsonl` are in the pack; their use was not tested [not verified]. | `file-history/` is not written in print mode [not verified]. |
| The work folder | Must be at the same path, or use `omp session unpack --cwd`. | Must be at the same path for `--continue`; `--resume <id>` works at a different path. |
| Ignored files of the workspace | Not in the test. A Git checkpoint does not carry them (section 10 of `docs/ui-architecture.md`). | The same. |

## The effect on the design

### `exportNative` and `importNative` (section 8 of `docs/ui-architecture.md`)

The `NativeHandle` and `NativeExport` must carry:

- **OMP**: the output of `omp session pack <session file>`: the `.jsonl` file, the artifacts (`<n>.*.log`), `blobs/`, and `changes.jsonl`, with `manifest.json`. Size here: 1.59 MB for three turns, of which about 1.39 MB is one long command output (in the `.jsonl` file and in `0.bash.log`). `importNative` runs `omp session unpack <tar> --cwd <work folder>`, and the adapter then starts with `--resume <id>` or `--continue`.
- **Claude Code**: the `.jsonl` file under `~/.claude/projects/<folder>/`, the folder `~/.claude/tasks/<id>/`, and (not tested) `<id>/subagents/` and `file-history/<id>/` when they exist. Size here: 698 KB for two turns (73 KB without the request records, see above). `importNative` writes the files to the folder of the new work folder path. The adapter then starts with `--resume <id>`, not `--continue`.
- **Both**: the session ID. Not the gateway files, not `~/.claude.json`, not the OMP databases, not the native code.

### The checkpoint (section 10)

- The checkpoint must carry the workspace changes. The session files alone are not sufficient: in test (c) the agent remembered changes that were not in the files, and it saw the problem only when we asked it to look.
- The checkpoint must carry the session files and the commit of the same turn, as one unit. If they are from different turns, the agent and the files do not agree.
- A resume after a checkpoint loses running processes and background jobs. The first prompt after a resume can tell the agent this (for example: "The sandbox was restored. Processes and background jobs from before are stopped.") [proposal].
- The session files grow with each turn, and the export is the full file each time. For a long session, send only the new bytes of the `.jsonl` file (it is append-only) [not verified for OMP and Claude Code; the OMP unpack rewrites the header line].

## Open items

1. What `blobs/` and `changes.jsonl` of OMP do (probably `/rewind` and the changes view). Test with an interactive session [not verified].
2. The to-do list and the subagents of OMP after a resume in a new sandbox [not verified].
3. Claude Code: subagent transcripts, `file-history/`, and the permission mode after a resume [not verified].
4. Claude Code: is it safe to remove the `api-request*` and `prompt_snapshot` records to make the export smaller? A resume worked without them; other features were not tested [not verified].
5. OMP `omp session moved <file> --to <place>` marks the old copy as stale, so that a later resume forks it. Use it in sandbox A after a move, if A stays [not verified].
6. A session that was compacted: not tested [not verified].
7. An incremental export (only the new bytes of the `.jsonl` file): not tested [not verified].
8. The `--restore` of OMP needs a terminal. The bridge uses `--mode rpc` or `omp acp`. Spike 0.1 must find if these interfaces can continue an interrupted turn [not verified].
