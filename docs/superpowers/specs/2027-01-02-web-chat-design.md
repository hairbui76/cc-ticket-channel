# AI chat and projects on the web: design

Date: 2027-01-02 · Status: draft for approval · Prototype: `dashboard/dev/chat-prototype/index.html`
Builds on: [multi-coordinator](2026-12-20-multi-coordinator-design.md), [passwords and identities](2026-12-22-passwords-identities-ui-design.md)

## Intent

The owner wants a page like ChatGPT, Claude or Gemini: press **New chat**, write, and one of our workers
answers. The owner also wants **projects** like Claude's new ones: one long conversation with a coordinator
that turns work into threads. In both, the owner can choose who does the work.

**Recommendation.** A chat is a new, light object in the broker, not a ticket. Each worker gets a second
lane, the **chat lane**, which answers while its ticket runs. A project is the same conversation with one
addition: its coordinator may start tickets, and each thread is a chain of ordinary tickets.

**Not in this design:** more than one user, sharing, a second scheduler, voice, a public API.
**Never:** a chat that waits behind tickets; a silent change of worker; Gemini chosen by anything but the owner.

Claims marked **[run]** were tried on this machine with Claude Code 2.1.358, against a local stand-in for the
model. **[docs]** and **[code]** mean read but not run. The last section lists what is still unknown.

## 1. The objects (points 1 and A)

| Object | What it holds |
|---|---|
| `chats` | id, owner, kind (`chat` or `project`), title, who answers (section 2), current worker and its session ID, last activity, deleted at |
| `chat_messages` | chat, number, role (`user`, `assistant`, `notice`, `card`), text, state, worker, model, effort, tokens, error |
| `chat_files` | message or project, name, type, size, content hash |
| `projects` | chat, instructions, repositories, thread settings, paused |
| `project_notes` | project, title, text, who wrote it |
| `project_threads` | project, title, who does it, current ticket, resolved at. A thread's tickets are linked by `continue_of` |

- **The stored transcript is the truth.** An agent's own session is only a cache of it. If the session is lost
  the chat goes on, more slowly and with a notice, never with an error the user must understand.
- **An answer's states:** `waiting`, `writing`, `done`, `stopped`, `failed`.
- **Title:** the first 60 characters of the first message. The first answer may replace it with a short title
  written in the same turn. Once the user renames a chat, nothing changes the title again.
- **Delete** hides the chat at once and removes its text and unshared files after 7 days. **Search** covers
  titles and message text (PostgreSQL text search, `simple` configuration, so Vietnamese works too).
- **Several chats at once:** each has its own URL (`#chat/<id>`). Answers go on when the user looks elsewhere.
- **Sidebar:** New chat, search, **Projects** (with New project), then **Chats** by day. On a phone it is a drawer.
- **Shared:** chats and projects use the same tables, message view, composer and live updates. A project adds
  cards in the conversation, and a pane beside it.
- **The existing Chat tab** stays and is renamed **Messages**. It is the operator's line to a worker or
  coordinator about its work. The new page takes the name **Chat**. Old `#chat/<worker>` links redirect.
  The API uses `/api/chats`, because `/api/conversations` belongs to Messages.

## 2. Who answers (point 2, and "choosing who does the work")

The choice has three levels and is stored as `{level, type?, worker?, model?, effort?}`:

| Level | Who answers | If that worker cannot |
|---|---|---|
| **Auto** (default) | The Claude or GPT worker with the most quota left | Another takes over, with a notice |
| **Type**: Claude, GPT, Gemini | The best worker of that type | Another **of the same type**, with a notice. If none is left: wait or switch |
| **Named**, e.g. `worker1-codex2` | Only that worker | Never replaced. The page says why, and offers **Wait** or **Switch** |

- **Auto's rule:** online, available, chat lane not full, under 90% of both quota windows, and never Gemini. Of
  those, take the lowest "worst window" (the higher of 5-hour and 7-day use), then the fewest open chats.
  A ticket queue does not count, because the chat lane does not wait for it.
- **It stays.** A chat keeps its worker, so its session remembers and the prompt cache helps. Auto picks again only
  when that worker cannot answer.
- **Model and effort** come from the worker's own report, which the broker already has. A type offers what its
  workers report together. Under Auto, choosing a model narrows the candidates to workers that have it.
- **An explicit choice is not refused.** Today an explicit model and effort win over a tier, and a tier wins over the
  worker's default [code: `ts/ticket-model.ts`]. We send them with no tier, so no mapping or default can
  refuse them. **One thing must change:** at claim, `resolveRun` drops a model that is not in the worker's report (or
  when there is no report) and replaces an effort that does not fit, and the ticket runs on something else [code]. For
  a choice made by the user the ticket must ask "wait or switch" instead. The picker offers only reported models.
- **Changing in the middle of a chat** starts a new session on the new worker from the transcript, and adds the
  notice "Now answered by …". The old session is closed.
- **Continuing elsewhere:** the worker fetches the transcript over HTTP (worker socket messages are capped at
  64 KB): instructions, the first message, then the newest messages up to about 120,000 characters, and the files.
  The user sees: "worker2 went offline. worker5 continues from this conversation." Hidden reasoning and earlier
  web results are lost. The notice's details say so.

**The picker** is a popover (a bottom sheet on phones) with a search field. First come Auto and the three types, then
every worker grouped by type. Each row shows a state in words (Free, On a ticket, Out of quota until 18:40,
Offline), how many tickets wait, and the quota left. In a chat, "On a ticket" still answers at once; for a
thread it means a queue, and the row says so. Model and effort sit at the bottom. Arrow keys move, Enter
chooses, Escape closes, typing filters. A worker that is out of quota can be chosen: the user gets Wait or Switch.

**Where it applies:** a new chat; a project's default for threads, and one for its coordinator; one thread, set
on its suggestion, in the thread, or said in words (section 8).

## 3. A message is not a ticket (point 3)

| | (a) Ticket per message, `continue_of` | (b) **Chat object and chat lane** | (c) Today's idle chat, extended |
|---|---|---|---|
| First word | After the ticket queue: minutes to hours | About 0.3 s of our own time when cold, under 0.1 s warm **[run]**, plus the model | Same when idle; during a ticket it enters the ticket's session |
| Memory | None extra | 130-149 MB per warm Claude chat **[run]** | One process |
| Stop | Ends the ticket | Ends the answer, the session lives **[run]** | Ends the process |
| Usage | Per ticket | Per chat (a new key on token reports) | Not linked to any conversation |
| History noise | Every "thanks" is a ticket | None | None |
| Change in adapters | Small | **Medium: a second session manager in each** | Medium, and it mixes chat with tickets |

**Choose (b).** (a) fails at the one thing that matters, answering now. (c) has one thread per worker, closes
when a ticket starts, and writes chat into the ticket's context. We reuse its process handling, not its model.

**The chat lane** runs beside the ticket loop, in the same adapter process, with its own slots. Workers announce it
as the capability `web-chat`. A worker without it is never offered for chat, so workers can be updated one by one.

- **Claude:** a second `claude -p` process per open chat, with `--include-partial-messages`. Closed when idle and
  brought back with `--resume`, which kept the history even after a hard kill **[run]**.
- **Codex:** a **second App Server process**, not a second thread in the first one. The adapter assumes one thread:
  it drops events from any other, and when a turn is stopped or times out it cleans up every process under the server
  [code: `handle`, `endTurn`]. A chat in that server could lose its work whenever a ticket is stopped. The second process
  costs memory (not measured) and leaves the ticket path alone.
- **Gemini (agy):** a second ACP process, for the same reason: one prompt at a time per connection [code].

## 4. Live answers (point 4)

1. The page posts a message. The broker stores it, picks the worker and pushes `chat_turn`.
2. The worker sends `chat_delta {turn, offset, text}` at most every 50 ms. Claude sends text pieces **[run]**;
   Codex has `item/agentMessage/delta` [docs; our adapter ignores it today]; ACP has text chunks [code].
3. The broker keeps the running text in memory and forwards it on the existing event stream. It stores the text once,
   when the turn ends, and every 5 seconds as a safety copy. Deltas do not go through the write queue.
4. **Reconnect:** our stream has no replay. The page fetches the chat (text so far, and its offset), then drops
   deltas below that offset. A missing piece (a gap in offsets) triggers the same fetch.

| | Version 1 | Notes |
|---|---|---|
| Stop | Yes | Claude: an interrupt on stdin ended the turn in 34 ms, kept the process and the partial text **[run]**. Codex: `turn/interrupt` [docs]. agy: `session/cancel` [code]. If it does not end in 5 s, the process is stopped |
| Retry | Yes | Sends the same message again. If the session is broken it starts from the transcript |
| Edit the last message | Yes | New session from the transcript before that message. The old text stays stored, hidden |
| Broker restart during an answer | Yes | The worker sends its full text again when it reconnects |
| A second message while it writes | Waits for the end, shown as "next" | Steering a running answer comes later |
| Edit an older message, branches, share | Later | |

A Claude turn can report "finished" while its background subagents still run, and then speak again **[run]**. The
lane holds the answer open until none is left. The adapter already tracks this for tickets.

## 5. What a chat answer may do (point 5)

Allowed: answer, read the web, read the files attached to this chat, use subagents under the same limits. Not
allowed: run commands, change or read repositories, push, read the machine's other projects.

| | Enforced by the system | Only an instruction |
|---|---|---|
| **Claude** | Tools are `WebSearch, WebFetch, Read, Agent`; Bash and Write do not exist, in subagents either **[run]**. `--restricted` limits file tools to the chat's folder **[run]**. Nobody is there to approve, so `dontAsk` refuses the rest **[run]**. Around it a stricter bubblewrap: no home folder, no repositories, no SSH keys **[run: it starts and answers; they are invisible]** | What it says |
| **Codex** | Read-only sandbox, no network for commands, approvals `never` [docs]. Plus the same bubblewrap around the App Server, because its shell tool can read the disk **[not checked]** | Using the web sensibly |
| **Gemini** | Nothing today: our adapter runs it without a file sandbox [code]. It gets the same bubblewrap **before** its chat lane is switched on **[not checked]** | Everything else |

The wrapper must be new: today's ticket sandbox hides logins, but leaves other projects and the SSH key readable.

**Still open, honestly:** a page or file can contain instructions, and an agent that can fetch any URL can leak what
is in that chat. It may also reach web services on our private network. In version 1 only the owner can start a chat,
so we accept this. Before anyone else gets in, block private addresses at the sandbox's network.

**Turn this chat into a ticket** (after version 1): the answer's menu opens the New ticket dialog, filled in. The
ticket has the normal rights. The chat never gains them.

## 6. Files and pictures (point 6)

- Chats reuse the ticket file store and its limits: 15 MB per file, 24 files and 120 MB per chat, same naming rules.
  Files are stored by content hash, so a repeat costs nothing. The store's clean-up looks only at
  `ticket_files` today and must learn about `chat_files` **first**, or it would delete chat files.
- Images and PDFs go to Claude as image and document blocks **[run]**, and to Codex as local images [docs]. Text
  files and everything else are placed in the chat's folder. The page accepts images, PDF, text, code, CSV and JSON.
- **An answer never loads a picture from another site.** A page the agent read could otherwise make it write a picture
  address that carries the conversation out. Only files of this chat are shown as pictures; other addresses are text.
- **Generated images:** shown in the answer when an agent writes a PNG, JPEG or WebP into the chat's `out` folder.
  Claude cannot draw, and chat Claude has no Write tool. Whether our Codex or agy accounts can is unchecked.

## 7. Who may use it (point 7)

Version 1: signed-in admins. Each chat has an `owner`, so chats are private per admin from day one. Opening it to
others needs a `member` role that can sign in to this page only, a quota per person, the network block above, an
audit list of who asked what (without the text), and the owner's decision on whose accounts pay.

## 8. Projects

### Who the coordinator is (B)

- **It is a chat** on the chat lane, with its own instructions and **ticket tools instead of web and file tools**. It
  answers in seconds while threads run elsewhere. A Claude process that had only our tools plus `Agent` worked, and
  Bash was refused **[run]**. Its subagents can look things up in the project's files. It never edits code.
- **Its tools:** `start_threads`, `message_thread`, `stop_thread`, `list_threads`, `read_thread`, `answer_thread`,
  `resolve_thread`, `remember`, `forget`. No leases by force, no worker settings, no other project.
- **On whose behalf:** each project is an identity `project:<id>`. It has no token and no password, so nothing can sign
  in as it. The worker sends a tool call to the broker; the broker checks that this turn is running on that worker,
  then calls the same operations as today with the project as the ticket **owner**. So the multi-coordinator rules
  apply unchanged: it sees only its own tickets (404 for others), results and questions come to it, and leases are shared.
- **If its worker fails,** the next one starts from instructions, notes, the thread list and the last 30 messages. This
  is also how a session that has grown past about 150,000 tokens is renewed. Nothing important lives only in a session.
- **Cost:** one turn per user message, and one when threads finish, fail or ask (grouped, at most one per 10 seconds and
  30 per hour; progress never wakes it). Default: Opus 5.6, medium effort. The pane shows its tokens separately.

### Starting threads (C)

- **Suggest or start?** Default **Suggest when it is big**: one thread for a clear request starts at once. Two or more
  threads, or work that will change several repositories, appear first as a list with Start all / Start / Dismiss. The
  project switch has Always suggest, Suggest when it is big, and Start at once. We share accounts with other work, so a
  wrong burst costs more here than at Claude.
- **The ticket body:** the coordinator's brief, project instructions, the notes index, the relevant files as ticket
  inputs, repository and branch, and the rules of section D. The broker adds the fixed parts, so the coordinator
  cannot forget them.
- **New or existing thread?** Work in the same area goes to that thread: as a message while its ticket runs, otherwise
  as a new ticket with `continue_of`, on the same worker if it can.
- **Who:** the thread's choice, else the project default, else Auto. For threads, Auto also counts waiting tickets, and
  the coordinator names a tier (light, standard, heavy).
- **Words are orders.** "Let worker2 do this one" and "use GPT for the review" are passed as `choice` with the user's
  own words. The broker checks that those words are in a user message of this project **and contain the name of that
  worker or type**, and then treats the choice as the user's: no replacement, no change. Without them the pick is only
  the coordinator's own, and **Gemini is refused**. The card says "chosen by you" or "picked by Auto". Whether the
  coordinator *understood* the words ("anyone but Gemini") cannot be enforced, so a suggestion shows the choice with
  Change before it starts, and a running thread can be given to another worker at any time.
- **Limits:** 3 running threads per project by default (1-6). The rest wait as `depends_on` or queued. Thread titles
  can be dependencies.
- **Same files:** the coordinator states paths and the broker takes a lease on them. On a conflict the thread waits for
  the other one, or asks. It never forces a lease.

### What a thread may do (D)

Threads change code, only in the project's listed repositories and on their own branch (`wip/<ticket>`). Pushing to
`main`, merging and deploying need the owner's approval in the project, step by step.

Today that is **only an instruction**. A ticket can read the GitHub push key in `~/.ssh`, and every repository folder.
So thread locking is a build ticket of its own (P3), and it changes three things:

1. The thread's sandbox shows only the listed repositories, and **no SSH key or saved Git login**.
2. Pushing becomes a tool, `push_branch`. The adapter runs it outside the sandbox and accepts only a listed
   repository and the thread's own branch.
3. Pushing to `main` needs an **approval**: a question of a new kind, naming the exact repository and commit. Only the
   owner can answer it, not the coordinator. The broker records it, and the tool checks it.

Claude threads get this fully. **Codex threads** need the wrapper from section 5, and **Gemini** the same. Until a worker
reports `locked-threads`, its threads carry the label "Limits by instruction". Deploys stay an instruction wherever
the machine holds other credentials. We also advise branch protection on `main` at GitHub: it holds even if we are wrong.

### Thread states (E)

| In the pane | From the ticket |
|---|---|
| **Waiting on you** | An open question or approval; `failed`; a named worker that cannot work (wait or switch) |
| **Ready for review** | `done`, not acknowledged, with no approval open |
| **Working** | `running`; `queued`, with its place in the queue |
| **Idle** | `blocked` ("waits for Database"), `cancelled`, or paused |
| **Resolved** | `done` and acknowledged, by the user or by the coordinator when the owner has seen the result; or 7 days without activity. Can be reopened |

A change writes a card into the conversation at once, without a model, over the event stream. The card shows the result,
the question with its answer buttons, or the error with Retry. Only then is the coordinator woken to comment. A suggestion
stays in the conversation and is not counted as waiting, because nothing depends on it. The user can
answer in the card, in the pane or in the thread: it is the same question, and the first answer wins. A dot on the pane
button and the existing Telegram notification cover a closed page.

**Progress line:** tickets report none today [code]. P1 adds one small event, `ticket_activity` (one line, at most every
5 seconds, latest kept only), from the same source that shows subagents. Word-by-word text inside threads comes later.

### Context and memory (F)

| | Limit | How it reaches the workers |
|---|---|---|
| Instructions | 16,000 characters | In the coordinator's prompt and every new thread's ticket |
| Notes (memory) | 100 notes of 2,000 characters | Titles in every ticket; full text while it fits in 8,000 characters, the rest through a `read_note` tool |
| Files | Ticket file limits | As ticket inputs; the coordinator picks the relevant ones |
| Repositories | 10 | Name, default branch. The repository's own CLAUDE.md or AGENTS.md is read by the agent as usual |
| Files from threads | Images and JSON, as today | Listed in the Context tab, linked to their thread |

All of it is in PostgreSQL, so Claude, Codex and Gemini get the same text. Notes do **not** use Claude's own memory folder:
that is per worker. "Remember…" and "forget…" call the tools. Threads can propose a note in their result; the
coordinator decides. **No secrets:** known token shapes are refused when saved, and the dialog says so. That catches
mistakes, not everything.

### Scheduled tasks (G)

Left out of version 1. Later: a cron row per project that posts a message to its conversation. That needs rules for missed
runs and a spending limit first.

### Better than, or different from, Claude's projects (H)

- **Different kinds of AI on one job:** Claude writes, GPT reviews. The default review thread uses the other type.
- **Several accounts:** work goes where quota is left. A thread whose account runs out moves (Auto, type) or asks (named)
  instead of stopping until the reset.
- **Real leases and limits:** two threads cannot claim the same files, and "at most 3 threads" is enforced. A lease
  keeps plans apart; it does not stop an agent from editing a file it did not claim. Separate branches limit the harm.
- **Approval of a push to `main`** is a broker rule for locked threads (P3), not a habit.
- **Weaker than Claude's:** no cloud machine per thread, so threads share RAM; no pull request view; no automatic landing.

## 9. Subagents

On for threads and coordinators, and in plain chat. A subagent never has more rights than its parent: a Claude subagent that
asked for Bash and Write got neither, and could not read outside the folder **[run]**. Codex subagents inherit the parent's
sandbox [docs].

| | What we can show | Stop | Limit |
|---|---|---|---|
| **Claude** | Name, job, current action ("Reading app.js"), tokens, tool count, time, done or stopped. **Not** its text word by word; its full messages arrive one at a time **[run]** | One interrupt ends all, also in the background **[run]**. Ending only one: the command exists, not proved | `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`; a second one over a limit of 1 was refused **[run]** |
| **Codex** | Start, job, state (`collabToolCall` items) [docs]. Our adapter ignores them today | `turn/interrupt`; not documented whether it ends subagents, so the lane closes their threads too **[not checked]** | `agents.max_concurrent_threads_per_session` [docs] |
| **Gemini (agy)** | Google says agy has subagents, and a panel for them in its own terminal. Our adapter configures none, and we know of no ACP event for them. At best a tool title | Ends the session's work [code] | Unknown: version 1 has **none**, and the page says "No subagents" |

- **Limits at once:** 2 per chat, 3 per thread, 2 per coordinator. The adapter gives each process its limit at start; the
  machine's total is that limit times the process limits in section 10. Depth is one: no subagents of subagents.
- **Tokens:** Claude's final figures include subagents [code], so they count toward the chat or thread. Codex reports per
  thread, so the lane must add them up.
- **On the page:** a line "3 subagents · 1 running" opens into one row each. Stop ends them with the answer.

## 10. Limits (point 8)

| | Default | Why |
|---|---|---|
| Answers written at once | 2 per worker, 6 per machine | The model does the work; this protects quota |
| Warm chat processes | 3 per worker, 6 per machine | About 0.9 GB of 16 GB for Claude; Codex not measured |
| Idle chat process closed | after 15 minutes, or sooner if another chat needs the slot | Coming back costs about 0.3 s **[run]** |
| Free memory needed to start one | 2 GB; 3 GB on master, which runs the broker | Tickets and the broker come first |
| One answer | 10 minutes, then stopped with its text kept | No endless turn |
| Waiting for a free lane | No limit; shown as "Waiting for a free worker", with Cancel | |

Workers report a hash of the machine's ID, so that the broker can count per machine.

**Quota, both ways.** Auto does not start a chat on an account at 90% or more of a window: the last tenth belongs to
running tickets. An explicit choice may use it. Chats and coordinators together may take at most 25% of an account's
5-hour window before Auto goes elsewhere. This is an estimate from our token reports, because the providers do not
split usage. In the other direction, tickets may use an account up; the chat then moves or asks (section 2). Since chat has
its own lane, tickets never block it otherwise. Usage shows Chat, Projects and Tickets separately.

## 11. Build plan (points 9 and I)

Seven tickets, in order. Each can be deployed alone and is hidden until it is switched on.

| | Ticket | Size | Test that proves it |
|---|---|---|---|
| **C1** | Broker: migration 23 (chats, messages, files), `/api/chats`, stream events, Auto / type / named, handover. **Claude chat lane** with its strict sandbox | L | A script chats with a real worker while its ticket runs; kills the worker mid-answer, and another continues. Committed: migration, sandbox escape, turn belongs to worker |
| **C2** | The page: sidebar, messages, markdown, picker, Stop, Retry, edit, search. Chat becomes Messages. **Plain chat is usable from here** | M | Playwright on desktop and phone against the mock server; committed: markdown cannot inject HTML |
| **C3** | **Codex chat lane** (second App Server, wrapper, subagent rows). First step: check the Codex claims above | L | The C1 script on a Codex worker; reading another project must fail |
| **C4** | Attachments and pictures. **Gemini chat lane** behind the wrapper | M | Image and PDF on each type; file clean-up keeps chat files (committed) |
| **P1** | Projects in the broker: migration 24, project identity, coordinator tools, threads, notes, `ticket_activity`; a user's choice that no longer fits asks instead of being dropped (section 2) | L | A project with two threads on two types; another owner's ticket gives 404; Gemini without the user's words is refused (both committed) |
| **P2** | The project page: cards, pane, thread view, New project, suggestions | M | Playwright: answer a question, retry, stop, on desktop and phone |
| **P3** | **Locked threads**: hidden keys, `push_branch`, approvals | L | A thread tries to push to `main`, and to read the key: both fail. With approval the exact commit goes through (committed) |

- **Version 1 of plain chat** is C1 and C2. **Version 1 of projects** is P1, P2 and P3, and includes: coordinator, threads on
  Claude and GPT (Gemini if chosen), suggestions, questions and approvals, notes, files, and usage per thread. It excludes
  schedules, live text in threads, pull request views and sharing. If P3 is late, projects can open with the label
  "Limits by instruction"; question 2 asks whether the owner wants that.
- **Migration:** only new tables and two nullable columns (chat on token reports, activity on tickets). No old row changes.
- **Rollout:** broker first, switch off. Then one Claude worker with `web-chat`, the owner tries it for a few days, then the
  rest of the workers, then the switch on for everyone.
- **Rollback:** turn the switch off. The page disappears, tickets are untouched, chats stay stored. An older worker simply
  does not announce the capability. An older broker ignores the new tables.

## 12. Questions for the owner

1. **May chat and projects use the same accounts as tickets, with the last 10% kept for tickets?** Recommended: yes. The
   other way is one worker kept only for chat, which is simpler but wastes its account.
2. **May project threads work before the lock on `main` (P3) exists?** Recommended: no. Build P3 before the first real
   project, and add branch protection at GitHub now.
3. **Should the coordinator start threads at once, or suggest them first?** Recommended: start one clear thing at once,
   suggest when there are two or more.
4. **Which models by default?** Recommended: Sonnet 5.6, medium effort, for plain chat; Opus 5.6, medium, for coordinators.
5. **Gemini has no file sandbox today. Should it stay unavailable in chat until it has one (C4)?** Recommended: yes, and it
   can be chosen for threads earlier, as for tickets now.
6. **How long do we keep chats?** Recommended: until deleted, then 7 more days in the database, longer in backups.

## 13. What was checked, and what was not

**Run here:** Claude Code's live text, Stop, resume, tool limits, `--restricted`, the stricter bubblewrap, image and PDF
input, coordinator with only our tools, subagent events, rights, Stop and limit, and memory of a chat process. All with a
stand-in for the model, because this session has no login that a test could use. So these times are **our overhead only**.

**Not checked:**

- How fast a real model starts to answer, real web search, and a chat beside a heavy ticket on the same machine.
- **Codex:** not installed here, so nothing was run. Most important: our bubblewrap around its own sandbox, limited
  reading, subagent events and Stop, memory of a second App Server, pictures.
- **agy:** not installed here. Unknown: subagents over ACP, their usage figures, the wrapper.
- `push_branch` and approvals are designed, not tried.
