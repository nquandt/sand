# Recording: omp with no `ask` tool (question route `off`)

Slice E6 of [elicitation.md](../elicitation.md), section 3.4. Recorded on 2026-12-12 with omp 18.22.2
(`/usr/local/bin/omp`), in `--mode rpc-ui`, with a dummy `ANTHROPIC_API_KEY` (no model call), and one `get_state`
command on the standard input.

The overlay file (`questions-off.yml`, as the bridge writes it):

```yaml
ask:
  enabled: false
```

The two runs:

```sh
omp --mode rpc-ui --no-title --approval-mode always-ask
omp --mode rpc-ui --no-title --config questions-off.yml --append-system-prompt "No person can answer." --approval-mode always-ask
```

| | Without the overlay | With the overlay |
| --- | --- | --- |
| Tools in `get_state` (`data.dumpTools`) | 12, with `ask` | 11, no `ask`; no other tool changed |
| The end of `data.systemPrompt` | the project context | the appended text, after the project context |

Thus `ask.enabled: false` (the setting `ask.enabled` of omp, default `true`) removes only the `ask` tool, and
`--append-system-prompt` adds the text at the end of the system prompt. The run did not send a prompt to a model: that
the model follows the text (decides, or reports) is [not verified].
