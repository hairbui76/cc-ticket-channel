# Run Ticket Channel workers with systemd

Run the cutover on each worker VM as its existing `ubuntu` account. Use the integrated Goal 7 broker and adapters for automatic pin release on clean stop. Keep the existing credentials and logins.

## Prepare the services

The instance name is the actor ID. For `ticket-codex@worker1-codex.service`, systemd reads `~/.config/ticket-channel/worker1-codex.env`. Set `TICKET_ACTOR` to the same ID as the instance. Use one service per actor.

The templates call the matching launcher in `~/.local/bin` with `TICKET_CWD` as its first argument. The launcher must preserve the actor, broker, token and profile from the environment, pass the project directory to its adapter, and use `exec` so the adapter receives SIGTERM. Update any existing launcher assignments that hard-code an actor, broker or token path before the cutover. The templates set a PATH for the usual per-user Bun, Node and CLI locations.

```bash
sudo loginctl enable-linger ubuntu
install -d -m 700 ~/.config/systemd/user ~/.config/ticket-channel
install -m 644 deploy/systemd/ticket-{codex,claude-worker,gemini}@.service ~/.config/systemd/user/
file=~/.config/ticket-channel/worker1-codex.env
test -e "$file" || install -m 600 deploy/env.example "$file"
```

Fill in the env file with the registered actor ID, broker URL, existing bearer token file and absolute project directory. Use literal paths because systemd does not perform shell expansion inside an environment file. For an ACP worker, set `TICKET_AGENT_PROFILE=agy` or `gemini` to match the existing setup. For a Claude worker, put the existing `CLAUDE_CODE_OAUTH_TOKEN` in that actor's private env file. Keep the env file and token file at mode 0600.

The templates set `NoNewPrivileges=yes` for unprivileged launches. If a VM's CLI needs a privileged sandbox helper, verify that dependency and use a local instance drop-in with `NoNewPrivileges=no` for that instance before cutover.

## Launchers

The systemd templates expect the launchers named `ticket-codex`, `ticket-gemini` and
`ticket-claude-worker` on their `ExecStart` paths under `%h/.local/bin`. The tracked sources are
`deploy/bin/ticket-codex`, `deploy/bin/ticket-gemini` and `deploy/bin/ticket-claude-worker`. Keep the executable bit when copying
them as part of the operator's cutover. Linux Codex workers require `setpriv` from util-linux
on PATH so the App Server dies if its adapter is killed.

Each launcher takes its project directory from argument 1, with `TICKET_CWD` as the fallback.
The project directory must exist, and `TICKET_TOKEN_FILE` must name a readable file. Required
values also include `TICKET_ACTOR` and `TICKET_BROKER`. Missing or invalid launch paths exit
with status 2 before Bun starts. Relative paths resolve from the launcher's starting directory,
so absolute paths are appropriate in the systemd environment file.

| Environment variable | Applies to | Meaning |
| --- | --- | --- |
| `TICKET_ACTOR` | All | Required actor ID |
| `TICKET_BROKER` | All | Required broker URL |
| `TICKET_TOKEN_FILE` | All | Required path to the bearer's token file |
| `TICKET_CWD` | All | Project directory when argument 1 is absent or empty |
| `TICKET_COORDINATOR` | All | Defaults to `master` |
| `TICKET_RUNTIME` | All | Checkout containing the Bun scripts. Defaults to `$HOME/ctc-runtime` |
| `TICKET_TIMEOUT` | All | Optional ticket timeout in seconds, passed as `--timeout` |
| `CLAUDE_CODE_OAUTH_TOKEN` | Claude | Required: the existing login's OAuth token (or `ANTHROPIC_API_KEY` for an API key) |
| `TICKET_CODEX_SANDBOX` | Codex | Optional sandbox choice consumed by `codex-worker` |
| `TICKET_AGENT_PROFILE` | Gemini | Agent profile, `agy` by default or `gemini` |
| `TICKET_AGENT_CMD` | Gemini | Optional adapter command override. Passed through as one environment value |
| `TICKET_AGENT_USAGE_SECONDS` | Gemini | Optional interval in seconds for the profile's usage command |

The launchers change into `TICKET_RUNTIME` and replace themselves with Bun, keeping the PID
that systemd signals. The launchers pass the token path to the worker through the environment.

The Claude worker's `CLAUDE_CODE_OAUTH_TOKEN` comes only from the private environment file (mode
0600) that systemd reads; the launcher exits 2 without it. The launcher and the worker never read
`~/.bashrc`, never print the token and never run `claude login` or `claude logout`. The worker
passes the token to each headless session in its environment and runs the sessions with their own
`CLAUDE_CONFIG_DIR` (`~/.ticket-channel/claude-worker-home` by default), so the interactive
`~/.claude`, its plugins and its stored login are not used.

## Cut over one VM at a time

1. Confirm the worker is idle and stop its tmux launcher. Wait for it to exit before starting the unit. Repeat for each worker being moved on that VM.
2. Reset the dashboard pin for a worker stopped on old code that cannot release it. With Goal 7 deployed, a clean stop releases the pin and a normal restart can obtain a new one.
3. Reload the user manager and enable the appropriate instance. For example:

   ```sh
   systemctl --user daemon-reload
   systemctl --user enable --now ticket-codex@worker1-codex.service
   journalctl --user -u ticket-codex@worker1-codex.service -f
   ```

4. Check that the intended actor is online in the dashboard and that its expected client and account appear. Check the journal for any startup errors before moving on to the next worker or VM.

Each service retries failures after ten seconds. Exit 3 or 4 stops retries after a session reset or pin rejection. Resolve the pin in the dashboard before starting the instance again. On a regular stop, systemd gives the adapter up to 30 seconds to stop its child, report the outcome and release its pin.

## Roll back to tmux

Disable and stop the corresponding unit, for example `systemctl --user disable --now ticket-codex@worker1-codex.service`. Wait for the service to stop. If the old session still holds a pin because it could not release it, reset the pin in the dashboard. Start the previous launcher in tmux with the same login and verify that the actor comes online.
