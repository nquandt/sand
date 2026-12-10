/**
 * The settings that sand gives OMP in a sandbox (`~/.omp/agent/config.yml`), before each start of OMP.
 *
 * - `setupVersion: 3`: OMP shows a setup of six steps in a home folder with no settings file. With this line a new
 *   sandbox goes directly to the prompt.
 * - `mcp.startupTimeoutMs`: OMP waits this long for the MCP servers at the start of a session (its default is 250 ms).
 *   The gateway can need more time when it wakes up; with 250 ms the agent has no gateway tools in that session.
 *   30 s covers a cold start of a gateway that scales to zero, plus the resume of an MCP host behind it.
 *
 * The script changes nothing that a person set. It only raises the old default of sand (10000) to the new one.
 */
export const OMP_MCP_STARTUP_TIMEOUT_MS = 30_000;
/** The default of sand before 0.19.2: a file with exactly this value gets the new default. */
export const OMP_MCP_STARTUP_TIMEOUT_MS_OLD = 10_000;

export const OMP_SETUP_DONE =
  'f="$HOME/.omp/agent/config.yml"; mkdir -p "$HOME/.omp/agent"; ' +
  '[ -s "$f" ] || printf "setupVersion: 3\n" >"$f"; ' +
  `sed -i "s/^  startupTimeoutMs: ${OMP_MCP_STARTUP_TIMEOUT_MS_OLD}$/  startupTimeoutMs: ${OMP_MCP_STARTUP_TIMEOUT_MS}/" "$f"; ` +
  'grep -q "startupTimeoutMs" "$f" || { ' +
  `if grep -q "^mcp:" "$f"; then sed -i "/^mcp:/a\\  startupTimeoutMs: ${OMP_MCP_STARTUP_TIMEOUT_MS}" "$f"; ` +
  `else printf "\nmcp:\n  startupTimeoutMs: ${OMP_MCP_STARTUP_TIMEOUT_MS}\n" >>"$f"; fi; }`;
