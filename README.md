# Ticket Channel

English · [Tiếng Việt](README.vi.md)

Ticket Channel is a self-hosted way to run a team of AI coding agents. You, or an AI that coordinates for you, hand out *tickets* (written tasks). *Workers* (Claude Code, Codex or Google Antigravity) on one or more machines do them. The *broker* in the middle keeps the queue, the history and the rules, and a web dashboard shows and controls everything.

```mermaid
flowchart LR
  P["You<br/>(admin)"] -- dashboard --> B
  C["Coordinators<br/>claude.ai, Claude Code, Codex"] -- assign, read results --> B
  B["Broker<br/>queue, history, rules<br/>PostgreSQL"] -- tickets --> W["Workers<br/>Claude, Codex, Antigravity"]
  W -- results, questions --> B
```

## Who does what

| Role | What it does | How it signs in |
|---|---|---|
| **Admin** | Sees every ticket, assigns and stops work, manages workers, people and settings | Dashboard, with ID and password |
| **Coordinator** | Assigns tickets and reads their results; sees only its own tickets | claude.ai connector with ID and password, or a token for Claude Code and Codex |
| **Worker** | Takes tickets (one at a time, or [several at once](docs/guide/workers.md#several-tickets-at-once)), runs an AI agent in a project folder, reports the result | A token |

A *token* is a long secret stored in a file. Give each person and each program its own ID.

## Quick start

You need Docker with Compose, `git` and `openssl`. For the worker in step 5 you also need Linux with `bubblewrap`, [Bun](https://bun.sh), Claude Code and a Claude account. Everything runs on one machine here.

**1. Get the code and create the settings.** Your main coordinator is called `master`; the last lines create the database password.

```bash
git clone https://github.com/hairbui76/cc-ticket-channel.git
cd cc-ticket-channel
printf 'TICKET_COORDINATOR=master\nTICKET_UID=%s\nTICKET_GID=%s\n' "$(id -u)" "$(id -g)" > .env
mkdir -p data && chmod 700 data
(umask 077
 openssl rand -hex 24 > data/postgres-password
 printf 'postgres://ticket:%s@db:5432/tickets\n' "$(cat data/postgres-password)" > data/database-url)
```

**2. Start the broker.** `init` creates one token file for `master` and one for a worker called `w1`, in `data/keys/`. Run it once.

```bash
docker compose build
docker compose run --rm broker init --keys /data/keys --worker w1
docker compose up -d
```

**3. Create the admin.** Type a password twice (8 characters or more). You can ignore the token it prints: an admin signs in with the password.

```bash
docker compose run --rm broker add-admin owner --password --keys /data/keys --database-url-file /data/database-url
```

**4. Sign in** at <http://localhost:8765/dashboard/> with ID `owner` and that password.

**5. Start the worker** in a second terminal, in the same folder. `claude setup-token` signs in to your Claude account and prints a token; paste it at the next command, which shows nothing. Replace `~/my-project` with an existing project folder; the agent may change files there without asking.

```bash
bun install --frozen-lockfile
claude setup-token
read -rs CLAUDE_CODE_OAUTH_TOKEN && export CLAUDE_CODE_OAUTH_TOKEN
TICKET_ACTOR=w1 TICKET_TOKEN_FILE=data/keys/w1.token bun run claude-worker --cwd ~/my-project
```

Wait for `Connected as w1`. If it stops with exit code 5, the sandbox is not ready: see [the usual fixes](docs/guide/workers.md#sandbox). To use [Codex](docs/guide/workers.md#codex-worker) or [Antigravity](docs/guide/workers.md#antigravity-or-gemini-worker) instead, only this step changes.

**6. Assign a ticket.** On the dashboard press **New ticket**, enter an ID such as `hello-1`, choose `w1`, write "List the files in this folder and say what the project does." and press **Assign**.

**7. Read the result.** Open the ticket in the **Tickets** tab. It goes from `queued` to `running` to `done`, and the result is on the page. If it says `failed`, the reason is there too.

Stop the worker with Ctrl+C and the broker with `docker compose down`. Your data stays in `data/` and in a Docker volume.

## Everyday tasks

- **Add a worker.** Dashboard → **Identities → New identity**, role worker; copy its token to the worker machine and start the adapter there. [More](docs/guide/workers.md#add-a-worker)
- **Add a person.** Same button, role coordinator, with a password. Give the person the ID and the password. [More](docs/guide/identities.md#the-identities-tab)
- **Connect claude.ai.** Give the broker a public HTTPS address, then add `https://<host>/mcp` as a custom connector and sign in as a coordinator. [Address](docs/guide/install.md#public-url) · [Connector](docs/guide/coordinators.md#remote-mcp-claudeai-and-other-clients)
- **Coordinate from Claude Code.** Install the plugin and start a session with the coordinator's token. [More](docs/guide/coordinators.md#claude-code-plugin)
- **Set or reset a password.** Identities → **Set password**, or on the broker host if no admin can sign in: `docker compose run --rm broker set-password owner --keys /data/keys --database-url-file /data/database-url`. [More](docs/guide/identities.md#passwords)
- **Remove access.** Identities → **Revoke** ends a token and password at once; **Delete…** then frees an ID that was never used. [More](docs/guide/identities.md#rotate-revoke-and-delete)
- **A session is "pinned".** Each ID belongs to one running session. Press **Reset session** on the Workers or Identities tab, then start the client again. [More](docs/guide/identities.md#sessions-and-pins)
- **Update.** Back up the database, then `git pull`, `docker compose build`, `docker compose up -d`. [Read this first](docs/guide/install.md#upgrade)

## Documentation

| Guide | What is in it |
|---|---|
| [Install and run](docs/guide/install.md) | Docker, native install, upgrade, reverse proxy, Cloudflare Tunnel, Unix socket |
| [Workers](docs/guide/workers.md) | Claude, Codex and Antigravity/Gemini workers, sandbox, models, quotas, systemd |
| [Coordinators](docs/guide/coordinators.md) | claude.ai, the Claude Code plugin, assigning, file leases, follow-ups, questions, Code Mode |
| [Identities and sign-in](docs/guide/identities.md) | Roles, passwords, tokens, the command line, renaming, OAuth |
| [Dashboard](docs/guide/dashboard.md) | Tabs, plan usage, tokens and cost, Telegram notifications |
| [Development](docs/guide/development.md) | Concurrency model, checks, tests, benchmark |

Reference: [questions from workers](docs/ask-master.md) · [file leases](docs/leases.md) · [CI runner](docs/ci.md) · [workers with systemd](deploy/systemd/README.md)

What changed in each version is in the [changelog](CHANGELOG.md). The [code map](CODEMAP.md) shows which file does what. To run the checks: `bun run typecheck`, then `bun run check:changed` ([tests](docs/guide/development.md#run-the-tests)).
