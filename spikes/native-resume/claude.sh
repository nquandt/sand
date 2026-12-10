#!/usr/bin/env bash
# Spike 0.3: resume a Claude Code session in a new sandbox from only the session files.
# Usage (repository root, Git Bash): bash spikes/native-resume/claude.sh   (KEEP=1 keeps the sandboxes)
source "$(dirname "$0")/lib.sh"

A=s03-cc-a; B=s03-cc-b
M="${MODEL:-claude-haiku-4-5}"
P=/state/home/.claude/projects/-workspace-demo
T=/state/home/.claude/tasks

# Run one Claude Code turn in print mode. $1 sandbox, $2 work folder, $3 resume flags, $4 prompt.
# The gateway settings come from ~/.sand/claude.env, which sand writes for each sandbox.
cc_run() { cx "$1" "cd $2 && source ~/.sand/claude.env && timeout 300 claude -p --model $M --dangerously-skip-permissions $3 '$4' 2>&1; echo exit=\$?"; }
step() { echo; echo "=== $*"; }

rm_sbx "$A" "$B"
step "1. Sandbox A: two turns"
mk "$A" claude; seed_repo "$A"
cc_run "$A" /workspace/demo "" 'Read calc.py. Fix the bug in add() so that it returns a + b. Then run the shell command: wc -c calc.py README.md and give the output. Be short.' | tail -5
cc_run "$A" /workspace/demo --continue "Create a file notes.txt with the line: resume spike. Use the TodoWrite or TaskCreate tool to record two to-do items: write tests (pending) and fix add (completed). The code word is $CODE_WORD. Remember it. Be short." | tail -3
ID="$(cx "$A" "basename \$(ls $P/*.jsonl) .jsonl")"
echo "session id: $ID"

step "2. The files of Claude Code in A (bytes)"
sizes "$A" /state/home/.claude; sizes "$A" /state/home/.claude.json

step "3. Sandbox B: workspace and the .jsonl file only (no ~/.claude.json)"
mk "$B" claude
copy_paths "$A" "$B" /workspace/demo "$P/$ID.jsonl"
ans="$(cc_run "$B" /workspace/demo --continue "$Q_MEMORY")"; echo "$ans" | tail -5; expect "$ans" "$CODE_WORD"

step "4. The to-do list: without and with ~/.claude/tasks/<id>"
TQ='Use your task list tool (TaskList or TodoRead) to list the current to-do items with their status. Do not create new items. Be short.'
cc_run "$B" /workspace/demo "--resume $ID" "$TQ" | tail -3
copy_paths "$A" "$B" "$T/$ID"
ans="$(cc_run "$B" /workspace/demo "--resume $ID" "$TQ")"; echo "$ans" | tail -3; expect "$ans" "write tests"

step "5. Smaller: remove the api-request* records and the prompt_snapshot attachments"
cx "$B" "rm -rf ~/.claude"; copy_paths "$A" "$B" "$P/$ID.jsonl"
cx "$B" "cd $P && wc -c $ID.jsonl && bun -e '
const fs=require(\"fs\"), f=process.argv[1];
const keep=fs.readFileSync(f,\"utf8\").split(\"\\n\").filter(Boolean).filter(l=>{const j=JSON.parse(l);
  return !String(j.type).startsWith(\"api-request\") && !(j.attachment && j.attachment.type===\"prompt_snapshot\");});
fs.writeFileSync(f, keep.join(\"\\n\")+\"\\n\");' $ID.jsonl && wc -c $ID.jsonl"
ans="$(cc_run "$B" /workspace/demo "--resume $ID" "$Q_MEMORY")"; echo "$ans" | tail -5; expect "$ans" "$CODE_WORD"

step "6(b). A different work folder path: /workspace/demo2, and no /workspace/demo"
cx "$B" "rm -rf ~/.claude /workspace/demo"; copy_ws_as "$A" "$B" demo2; copy_paths "$A" "$B" "$P/$ID.jsonl"
echo "--- --continue in /workspace/demo2"
cc_run "$B" /workspace/demo2 --continue "$Q_MEMORY" | tail -4
echo "--- --resume <id> in /workspace/demo2"
ans="$(cc_run "$B" /workspace/demo2 "--resume $ID" 'First run the shell command pwd. Then give, in one final message, the code word and the output of pwd. Be short.')"
echo "$ans" | tail -6; expect "$ans" "$CODE_WORD"; expect "$ans" /workspace/demo2
cx "$B" "ls -la /state/home/.claude/projects/*"

step "6(a). A different user ID (1001) and a different host name"
docker exec -u root "$(ctr "$B")" chown -R 1001:1001 /state/home /workspace/demo2
ans="$(docker exec -u 1001:1001 -e HOME=/state/home -w /workspace/demo2 "$(ctr "$B")" bash -lc \
  "hostname; source ~/.sand/claude.env && timeout 300 claude -p --model $M --dangerously-skip-permissions --resume $ID 'First run the shell command id -u. Then give, in one final message, the code word and the output of id -u. Be short.' 2>&1")"
echo "$ans" | tail -6; expect "$ans" "$CODE_WORD"; expect "$ans" 1001
docker exec -u root "$(ctr "$B")" chown -R 1000:1000 /state/home /workspace/demo2

step "6(c). The session file only; the workspace changes are not copied"
cx "$B" "rm -rf ~/.claude /workspace/demo2"; copy_paths "$A" "$B" /workspace/demo "$P/$ID.jsonl"; reset_ws "$B"
cc_run "$B" /workspace/demo --continue 'What is the code word, and which files did you change? Look at the files now and tell me if your changes are there. Be short.' | tail -6

step "6(d). The same sandbox: kill in the middle of a turn, then --continue"
cx "$A" "cd /workspace/demo && (source ~/.sand/claude.env && timeout 300 claude -p --model $M --dangerously-skip-permissions --continue 'Run the shell command: sleep 45 && echo SLEEP-DONE > done.txt . Wait for it in the foreground. Then create the file after.txt with the text AFTER. Be short.' >/tmp/turn.log 2>&1 &); sleep 20"
docker exec -u sand "$(ctr "$A")" bash -c 'pkill -9 -f "^claude -p" || true; pkill -9 -x sleep || true'
cx "$A" "ls /workspace/demo"
cc_run "$A" /workspace/demo --continue 'Your last process was stopped. What was the state of your last task? Check the files done.txt and after.txt, and finish the task if it is not finished. Be short.' | tail -4
cx "$A" "ls /workspace/demo"

[ "${KEEP:-0}" = 1 ] || { rm_sbx "$A" "$B"; echo; echo "deleted $A and $B"; }
