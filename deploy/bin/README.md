### Launchers

The Codex and Gemini systemd templates expect the launchers named `ticket-codex` and
`ticket-gemini` on their `ExecStart` paths under `%h/.local/bin`. The tracked sources are
`deploy/bin/ticket-codex` and `deploy/bin/ticket-gemini`. Keep the executable bit when copying
them as part of the operator's cutover.

Each launcher takes its project directory from argument 1, with `TICKET_CWD` as the fallback.
The project directory must exist, and `TICKET_TOKEN_FILE` must name a readable file. Required
values also include `TICKET_ACTOR` and `TICKET_BROKER`. Missing or invalid launch paths exit
with status 2 before Bun starts. Relative paths resolve from the launcher's starting directory,
so absolute paths are appropriate in the systemd environment file.

| Environment variable | Applies to | Meaning |
| --- | --- | --- |
| `TICKET_ACTOR` | Both | Required actor ID |
| `TICKET_BROKER` | Both | Required broker URL |
| `TICKET_TOKEN_FILE` | Both | Required path to the bearer's token file |
| `TICKET_CWD` | Both | Project directory when argument 1 is absent or empty |
| `TICKET_COORDINATOR` | Both | Defaults to `master` |
| `TICKET_RUNTIME` | Both | Checkout containing the Bun scripts. Defaults to `$HOME/ctc-runtime` |
| `TICKET_TIMEOUT` | Both | Optional ticket timeout in seconds, passed as `--timeout` |
| `TICKET_CODEX_SANDBOX` | Codex | Optional sandbox choice consumed by `codex-worker` |
| `TICKET_AGENT_PROFILE` | Gemini | Agent profile, `agy` by default or `gemini` |
| `TICKET_AGENT_CMD` | Gemini | Optional adapter command override. Passed through as one environment value |
| `TICKET_AGENT_USAGE_SECONDS` | Gemini | Optional interval in seconds for the profile's usage command |

The launchers change into `TICKET_RUNTIME` and replace themselves with Bun, keeping the PID
that systemd signals. The launchers pass the token path to the worker through the environment.
