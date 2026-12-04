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
