# Sharing project secrets between workers

Proposed for owner approval on 26 December 2026.

Yes. The owner can enter a value once, let approved tickets request it by name,
and give it to each authorized worker only while that ticket runs.

**Assumption to confirm.** “Keys” means project or service credentials used in
work, such as an API key, a test database URL or a registry login. Agent account
logins and broker tokens stay separate for each worker. Start with narrowly
scoped test credentials on the three existing worker VMs and use the same policy
when the two new Codex workers are enrolled.

## Options

1. **Broker store with dashboard management (recommended).** The owner enters a
   value once. The broker already knows who owns a ticket, which worker claimed
   it and which session is pinned. It can check those facts before delivering a
   value and record each delivery. There is one broker key for the owner to
   safeguard and no separate service to operate. We have to build and maintain
   the access checks, adapter cleanup and handling of sensitive output. A broker
   compromise can expose the store.
2. **Encrypted files in Git or files synced to the VMs.** SOPS with an age key
   per VM is quick to set up and encrypted files can travel with the repository.
   Each VM needs its own key and a safe way to decrypt. A sync tool also
   needs a machine identity and a private destination. A VM can use everything
   it can decrypt or everything left on its disk. Access is hard to tie to a
   specific ticket, and a removed VM may have cached copies or old Git revisions
   it can still decrypt. The owner still needs to rotate those credentials at
   their providers. [SOPS documentation](https://getsops.io/docs/)
3. **External manager, such as managed Vault.** It supplies policy, audit and,
   for supported services, short-lived credentials. We still need to map broker
   tickets to its policy and implement per-ticket delivery and cleanup in the
   adapters. It adds machine enrollment, another service dependency and either
   hosting work or a subscription. It is a better starting point if the owner
   already runs one or needs dynamic production credentials.
   [Vault secrets engines](https://developer.hashicorp.com/vault/docs/secrets)

For one owner and three VMs, the broker store fits the current dashboard and
avoids maintaining machine copies. Keep the fetch interface independent of
storage so an external manager can be added later.

## Who can use a secret

- An admin creates, replaces, revokes and deletes entries and edits access.
  Each entry has a stable name and explicit grants for combinations of worker
  ID, repository and coordinator ID. A grant needs all three to match. Start
  with empty grants and no wildcards or automatic grants to new workers.
- A coordinator requests names only on their own ticket. An admin assigning on
  behalf of a coordinator uses that ticket owner's grants. Workers can fetch
  values for their own authorized claims. Apps, CI, human read APIs and the
  interactive worker plugin have no delivery path in the first version.
- Use a structured `secrets` list in the assignment, for example a single name
  `TEST_DB_URL`. The ticket body can say to use `PROJECT_TEST_DB_URL` but never
  contains its value. Store the names and the normalized repository on the ticket
  independently of any path lease. Follow-up tickets request their own names.
- The owner enrolls each worker with its allowed repository. The adapter verifies
  the checkout it will launch in against that enrollment. The broker checks the
  stored repository, owner and assignee against the grants. A repo name typed by
  a coordinator is insufficient by itself. This check controls broker delivery.
  A full-access worker can still read other files on its VM.
- Check the grants at assignment, reassignment and claim, and again at fetch.
  Force never bypasses the checks. For a ticket requesting secrets, only its
  owning coordinator and the admin can send chat or steering into its session.
  Apply that rule to delivery and replay too, since today's workers accept chat
  from other coordinators.

## How a ticket gets its values

After claiming the ticket and before launching the agent, the adapter fetches
all requested values in one call over HTTPS or the local Unix socket. Use the
existing worker credential and pin plus a claim record bound to that session.
The broker checks the live credential, pin, exact active claim, requested names
and current grants. Serialize this check and the delivery audit with ticket and
grant changes. A reset or an ended claim blocks further fetches. If any name
fails, return no values. Retry transient failures for a bounded time before
launch. On final failure, report a reason without a value and skip agent launch.

Pass only approved names as literal `PROJECT_` variables in the child environment.
Validate names and reject collisions with the base environment. Use no shell
expansion and never pass values as arguments, prompts, runtime config or files.
Keep project values out of the worker service environment, its broker bridge and
all shared agent processes. The agent gets instructions to use the named variable
without printing it or persisting it. Helpers that do not need the values should
receive a scrubbed environment.

- **Claude.** Start a fresh ticket session using its existing bubblewrap sandbox.
  Build the regular allow-listed environment, then add just this ticket's
  approved variables for the launch. Refuse the ticket if the sandbox is off or
  fails. Kill the session and its process tree at ticket end.
- **Codex.** Launch a separate contained App Server and fresh thread for each
  ticket that requests secrets. Set the values only in that server's child
  environment and ensure its command runner inherits the approved names. A
  fresh thread in the normal long-lived App Server shares that server's process
  environment. Close the dedicated server and kill its whole process tree even
  on success. The normal server can still handle ordinary tickets and idle chat.
- **agy.** Start a separate contained `agy acp` process and a fresh ACP session
  with just this ticket's approved variables. An ACP session in the shared
  process would also share that process's environment. End the process and its
  descendants at ticket end. Enable delivery only after proving commands receive
  the variables and the client can keep its logs and session data disposable.

Use the same cleanup on success, failure, Stop, timeout and shutdown. Require
working process containment, with parent-death or service cleanup for crashes.
Use a fresh context every time, including follow-ups, and never resume a session
that used secrets. Disable persistent transcripts and memory for these runs or
keep their state in private, disposable memory-backed storage. Keep only the
redacted report pending a finish retry. If a worker cannot verify cleanup, stop
it from taking another ticket until the operator can inspect it.

## Storage, leaks and audit

Encrypt values in the broker before any SQL write using a standard library's
AES-GCM with fresh nonces and authentication tied to the secret's identity and
version. Postgres and its dumps or WAL contain ciphertext and metadata only.
Keep a separate master key in a service-readable, restricted file on the broker
host, mounted read-only if containerized. Keep it out of Git, Postgres, worker
VMs and database backup bundles. The owner holds an encrypted recovery copy
separate from the database backup. The database backup should also be encrypted
because it contains ticket and chat data. [NIST guidance on GCM](https://csrc.nist.gov/pubs/sp/800/38/d/final)

The dashboard accepts values only on create or replace and never echoes them,
including on success or validation failure. Clear the form and keep values out
of browser storage. Deliver worker responses with caching disabled. Disable
request and response body logging and tracing on the secret endpoints, including
at the proxy. Keep decrypted copies short-lived. Disable core dumps and use encrypted swap or
disable swap on the broker and participating workers.

Before saving or forwarding anything, scrub known values and common escaped
forms from results, errors, replies, questions and logs. The adapter scrubs
before transmission or local logging. The broker also rejects known values in
incoming ticket bodies and chat and scrubs output before storing it or creating
events. Keep the delivered versions encrypted while a ticket can still submit
output, so rotation and broker restart do not remove this check. Use a generic
status or error when safe output cannot be produced. Exclude attachments on
secret-using tickets in the first version, since text redaction cannot cover
arbitrary file content. The delivery path never writes values to Git, worktrees
or shell history. [OWASP guidance on secrets management](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html)

Audit creation, changes, deletion, fetches and refusals. Record the secret name,
worker, ticket, version and outcome for delivery, and the acting admin for
management changes. Restrict audit access to admins. Free-form request data and
values never belong in an audit event.

An agent allowed to use a secret can read it. It can print, transform, write or
send it, and a tool can accidentally expose it. Redaction cannot catch every
transformation or prevent a provider from receiving a value if the agent prints
it into its context. Codex in full mode can read other files its OS user can
access or write a copy on the VM. Full-access sessions can also use the network. The Codex and agy PID
namespaces help clean up processes when the session ends. Use trusted workers and test
credentials. A broker grant or a fresh process cannot protect a credential
from a hostile agent or a compromised VM.

## Rotation and failures

- **Rotate.** Set up the new value at the provider, then replace it in the
  dashboard. Subsequent fetches get the new version. A running session keeps its
  delivered version. Let it finish before disabling the old value if the
  provider permits an overlap. Otherwise stop it and rerun with the new value.
- **Revoke.** Revoking a grant or secret blocks future deliveries. Stop affected
  runs and revoke the value at its provider for immediate containment, especially
  if a worker is offline. Already delivered copies cannot be recalled. Deleting
  a revoked entry removes its live value once outstanding output no longer needs
  redaction. Old backups may still contain ciphertext.
- **Broker restart or restore.** Use the same master key after a restart. If it
  is missing or wrong, secret operations fail closed. Ordinary tickets still
  work. Restoring an old backup starts with delivery disabled until the owner
  checks grants and re-applies revocations. If the master key is lost, reissue
  and re-enter values at the providers.
- **Offline worker.** Queued work has no value on the VM and is checked on claim
  and fetch when the worker returns. A disconnected running worker may still
  have credentials until its local deadline or Stop reaches it. A restart has
  no disk cache to recover values from. Keep the current recovery rule and inspect interrupted
  side effects before submitting a new ticket.
- **Older adapters.** Use the existing capability mechanism and require the new
  capability at claim time, before the ticket moves to running. An unsupported
  worker leaves the ticket queued for an upgrade or reassignment. Tickets with
  no secret requests keep their current behavior.

## First release and rollout

- **Migration.** Add a secret table with encrypted versions, a grant table,
  ticket secret references and delivery metadata. Existing tickets default to
  an empty list. Install the master key, deploy the broker, then upgrade and
  verify adapters one at a time with a fake value. Enter real pilot credentials
  through the dashboard only. After pilot tickets succeed, remove the old VM
  copies and rotate the pilot credentials at their providers.
- **API.** Add admin-only metadata and write endpoints. Extend assignment with
  `secrets`, and add a dedicated worker-only ticket fetch endpoint. Ordinary
  ticket reads, dashboard responses and event streams never return values.
- **Dashboard.** Add an admin-only Secrets tab alongside Identities. Show names,
  allowed worker/repo/coordinator combinations, status, update dates and audit
  history. Provide create, replace, revoke and delete actions. The value field
  is write-only, including when editing access.
- **First version.** Static, single-line text credentials, explicit grants,
  manual rotation and revocation, and a pilot on one repo. Enable Claude,
  Codex and agy individually after verifying isolation, cleanup and redaction
  with dummy values. Leave automatic rotation, dynamic credentials, file secrets,
  bulk grants and external backends for later.

Before enabling an adapter, use a dummy value to verify that only the matching
claim receives it, old clients cannot claim the ticket, output is scrubbed, and
no descendant or later session retains the injected environment. Check database
dumps and worker logs for the dummy value. Repeat delivery after a broker restart
and verify that a revoked grant refuses a fetch.

## Questions for the owner

1. Does “keys” mean project and service credentials? Start with test
   credentials and keep agent logins and broker tokens separate.
2. Which repo, coordinator and workers should start? Use one test repo, your
   coordinator and one named worker, then add the others after checking the pilot.
3. Is a fresh agent process and no session resumption acceptable on these
   tickets? Use dedicated processes even if startup is
   slower, and reserve production credentials for a stronger isolation design.
4. Where should the recovery copy of the broker's master key live?
   Keep it in your encrypted vault, separate from database backups.
