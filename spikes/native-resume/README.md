# Spike 0.3: native resume

Tests if OMP and Claude Code resume a session in a new sandbox from only the session files. The result is in `docs/research/spike-native-resume.md`.

Run from the repository root, in Git Bash, with Docker and a signed-in `sand` CLI: `bash spikes/native-resume/omp.sh` and `bash spikes/native-resume/claude.sh` (each takes about 8 minutes; `KEEP=1` keeps the sandboxes `s03-*`).
