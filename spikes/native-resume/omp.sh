#!/usr/bin/env bash
# Spike 0.3: resume an OMP session in a new sandbox from only the session files.
# Usage (repository root, Git Bash): bash spikes/native-resume/omp.sh   (KEEP=1 keeps the sandboxes)
source "$(dirname "$0")/lib.sh"

A=s03-omp-a; B=s03-omp-b
M="${MODEL:-anthropic/claude-haiku-4-5}"
SD=/state/home/.omp/agent/sessions
SDIR="$SD/--workspace-demo--"

# Run one OMP turn in print mode. $1 sandbox, $2 work folder, $3 resume flags, $4 prompt.
omp_run() { cx "$1" "cd $2 && timeout 300 omp -p --model $M --auto-approve $3 '$4' 2>&1; echo exit=\$?"; }
step() { echo; echo "=== $*"; }
# The text of the last result of the read tool in the session file of B (proof, not the words of the model).
last_read() { cx "$B" "rg '\"toolName\":\"read\"' $SDIR/*.jsonl | rg toolResult | tail -1 | rg -o '\"text\":\"[^\"]{0,100}'"; }
AQ='Use the read tool on artifact://0 and tell me what is on line 50000 of it. Be short.'

rm_sbx "$A" "$B"
step "1. Sandbox A: three turns"
mk "$A" omp; seed_repo "$A"
omp_run "$A" /workspace/demo "" 'Read calc.py. Fix the bug in add() so that it returns a + b. Then run the shell command: wc -c calc.py README.md and give the output. Be short.' | tail -5
omp_run "$A" /workspace/demo --continue "Create a file notes.txt with the line: resume spike. The code word is $CODE_WORD. Remember it. Be short." | tail -3
omp_run "$A" /workspace/demo --continue 'Run exactly this shell command with no pipe and no change: seq 100000 199999. Then tell me the first number of the output. Be short.' | tail -2
ID="$(cx "$A" "ls $SDIR/*.jsonl" | sed -E 's/.*_([0-9a-f-]+)\.jsonl$/\1/')"
echo "session id: $ID"

step "2. The session files in A (bytes)"
sizes "$A" "$SD"

step "3. Sandbox B: workspace and the full session folder only"
mk "$B" omp
copy_paths "$A" "$B" /workspace/demo "$SD"
ans="$(omp_run "$B" /workspace/demo --continue "$Q_MEMORY")"; echo "$ans" | tail -6; expect "$ans" "$CODE_WORD"

step "4. Minimum: the .jsonl file only (no session folder)"
cx "$B" "rm -rf $SD"; copy_paths "$A" "$B" "$SD"; cx "$B" "rm -rf $SDIR/*/"
ans="$(omp_run "$B" /workspace/demo --continue "$Q_MEMORY")"; echo "$ans" | tail -4; expect "$ans" "$CODE_WORD"
omp_run "$B" /workspace/demo --continue "$AQ" | tail -2; echo "read tool result: $(last_read)"

step "5. Minimum: the .jsonl file and the artifact files (no blobs/, no changes.jsonl)"
cx "$B" "rm -rf $SD"; copy_paths "$A" "$B" "$SD"; cx "$B" "rm -rf $SDIR/*/blobs $SDIR/*/changes.jsonl; ls $SDIR/*/"
ans="$(omp_run "$B" /workspace/demo --continue "$Q_MEMORY")"; echo "$ans" | tail -4; expect "$ans" "$CODE_WORD"
omp_run "$B" /workspace/demo --continue "$AQ" | tail -2; echo "read tool result: $(last_read)"

step "6(b). A different work folder path: /workspace/demo2, and no /workspace/demo"
cx "$B" "rm -rf $SD /workspace/demo"; copy_ws_as "$A" "$B" demo2; copy_paths "$A" "$B" "$SD"
omp_run "$B" /workspace/demo2 "--resume ${ID:0:8}" "$Q_MEMORY" | tail -3
echo "--- the same with omp session pack (in A) and omp session unpack --cwd (in B)"
cx "$B" "rm -rf $SD"
cx "$A" "omp session pack $SDIR/*_$ID.jsonl /tmp/s.tar >/dev/null && tar -tvf /tmp/s.tar && tar -xOf /tmp/s.tar manifest.json"
docker exec -u sand "$(ctr "$A")" cat /tmp/s.tar | docker exec -i -u sand "$(ctr "$B")" bash -c 'cat > /tmp/s.tar'
cx "$B" "omp session unpack /tmp/s.tar --cwd /workspace/demo2"
ans="$(omp_run "$B" /workspace/demo2 --continue 'First run the shell command pwd. Then give, in one final message, the code word and the output of pwd. Be short.')"
echo "$ans" | tail -5; expect "$ans" "$CODE_WORD"; expect "$ans" /workspace/demo2

step "6(a). A different user ID (1001) and a different host name"
docker exec -u root "$(ctr "$B")" chown -R 1001:1001 /state/home /workspace/demo2
ans="$(docker exec -u 1001:1001 -e HOME=/state/home -w /workspace/demo2 "$(ctr "$B")" bash -lc \
  "hostname; timeout 300 omp -p --model $M --auto-approve --continue 'First run the shell command id -u. Then give, in one final message, the code word and the output of id -u. Be short.' 2>&1")"
echo "$ans" | tail -5; expect "$ans" "$CODE_WORD"; expect "$ans" 1001
docker exec -u root "$(ctr "$B")" chown -R 1000:1000 /state/home /workspace/demo2

step "6(c). The session files only; the workspace changes are not copied"
cx "$B" "rm -rf $SD /workspace/demo2"; copy_paths "$A" "$B" /workspace/demo "$SD"; reset_ws "$B"
omp_run "$B" /workspace/demo --continue 'What is the code word, and which files did you change? Look at the files now and tell me if your changes are there. Be short.' | tail -6

step "6(d). The same sandbox: kill in the middle of a turn, then --restore"
cx "$A" "cd /workspace/demo && (timeout 300 omp -p --model $M --auto-approve --continue 'Run the shell command: sleep 45 && echo SLEEP-DONE > done.txt. Wait until it is finished (if it goes to the background, use the wait tool). Only after that, create the file after.txt with the text AFTER. Be short.' >/tmp/turn.log 2>&1 &); sleep 20"
docker exec -u sand "$(ctr "$A")" bash -c 'pkill -9 -f "^(/usr/local/bin/)?omp" || true; pkill -9 -x sleep || true'
cx "$A" "cd /workspace/demo; ls; omp -p --restore ${ID:0:8} 2>&1 | head -1"
echo "--- --restore needs a terminal: run it in a pseudo-terminal for 120 s"
cx "$A" "cd /workspace/demo && timeout 120 script -qfc 'omp --model $M --auto-approve --restore ${ID:0:8}' /dev/null >/dev/null 2>&1; ls"
cx "$A" "tail -n 12 $SDIR/*_$ID.jsonl | rg -o '\"(text|thinking)\":\"[^\"]{0,160}' | tail -n 8 || true"

[ "${KEEP:-0}" = 1 ] || { rm_sbx "$A" "$B"; echo; echo "deleted $A and $B"; }
