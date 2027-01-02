// PostgreSQL connection, in-code schema migrations and row shapes shared by the broker.
import { SQL } from "bun";
import { readFileSync } from "node:fs";
import { goalOf } from "./ticket-model";

export type Sql = SQL;
/** A pooled connection or an open transaction (TransactionSQL extends SQL). */
export type Db = SQL;

/** Ordered schema migrations. Append only: never edit an entry that has shipped. */
export const migrations: { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
CREATE TABLE tickets (
  seq          bigserial UNIQUE,
  id           text PRIMARY KEY,
  worker       text NOT NULL,
  body         text NOT NULL,
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
  result       text,
  acknowledged boolean NOT NULL DEFAULT false,
  created_at   timestamptz DEFAULT now(),
  claimed_at   timestamptz,
  finished_at  timestamptz,
  acked_at     timestamptz
);
CREATE INDEX tickets_worker_pending ON tickets(worker) WHERE status IN ('queued','running');
CREATE INDEX tickets_result_pending ON tickets(acknowledged) WHERE status IN ('done','failed');

CREATE TABLE events (
  id        bigserial PRIMARY KEY,
  at        timestamptz NOT NULL DEFAULT now(),
  kind      text NOT NULL,
  actor     text NOT NULL,
  ticket_id text,
  data      jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX events_ticket ON events(ticket_id, id);
CREATE INDEX events_kind ON events(kind, id);

CREATE TABLE messages (
  id           bigserial PRIMARY KEY,
  at           timestamptz NOT NULL DEFAULT now(),
  peer         text NOT NULL,
  sender       text NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('chat','note')),
  body         text NOT NULL,
  ticket_id    text,
  delivered_at timestamptz
);
CREATE INDEX messages_peer ON messages(peer, id);
CREATE INDEX messages_pending ON messages(peer, id) WHERE delivered_at IS NULL;

CREATE TABLE dashboard_sessions (
  session_digest text PRIMARY KEY, key_digest text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL);

CREATE TABLE actor_sessions (
  actor text PRIMARY KEY, session_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('channel','codex','mcp')),
  pinned_at timestamptz NOT NULL DEFAULT now(), last_seen_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE oauth_clients (
  client_id text PRIMARY KEY, secret_digest text, auth_method text NOT NULL,
  redirect_uris text NOT NULL, client_name text, created_at bigint NOT NULL,
  last_used_at bigint NOT NULL);
CREATE TABLE oauth_codes (
  code_digest text PRIMARY KEY, client_id text NOT NULL, redirect_uri text NOT NULL,
  code_challenge text NOT NULL, actor text NOT NULL, key_digest text NOT NULL,
  resource text NOT NULL, scope text NOT NULL, family text NOT NULL,
  expires_at bigint NOT NULL, used boolean NOT NULL DEFAULT false);
CREATE TABLE oauth_tokens (
  token_digest text PRIMARY KEY, kind text NOT NULL CHECK (kind IN ('access','refresh')),
  family text NOT NULL, client_id text NOT NULL, actor text NOT NULL, key_digest text NOT NULL,
  resource text NOT NULL, scope text NOT NULL, expires_at bigint NOT NULL,
  used boolean NOT NULL DEFAULT false, revoked boolean NOT NULL DEFAULT false);
CREATE INDEX oauth_tokens_family ON oauth_tokens(family);
`,
  },
  {
    // The account a watcher reports (X-Ticket-Account), refreshed on each connect of the pin.
    version: 2,
    sql: `ALTER TABLE actor_sessions ADD COLUMN account text;`,
  },
  {
    // Usage reports (POST /v1/usage): the latest per actor, and samples kept forever for charts.
    version: 3,
    sql: `
CREATE TABLE actor_usage (
  actor text PRIMARY KEY, account text, data jsonb NOT NULL,
  observed_at timestamptz NOT NULL, received_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE usage_samples (
  id bigserial PRIMARY KEY, actor text NOT NULL, account text,
  observed_at timestamptz NOT NULL, data jsonb NOT NULL);
CREATE INDEX usage_samples_account ON usage_samples(account, observed_at);
CREATE INDEX usage_samples_actor ON usage_samples(actor, id);
`,
  },
  {
    // Telegram notifications (ts/telegram.ts): the bot (a singleton; the token is set from the
    // dashboard), the chats that receive notices, single-use pairing codes (digests only), the
    // notifier's settings (a singleton) and a delivery log pruned to 30 days or 10k rows.
    // No table stores an actor ID (rename-actor relies on that).
    version: 4,
    sql: `
CREATE TABLE telegram_bot (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  token text NOT NULL, bot_id bigint NOT NULL, bot_username text NOT NULL,
  update_offset bigint NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE telegram_recipients (
  id bigserial PRIMARY KEY, chat_id bigint NOT NULL UNIQUE, title text NOT NULL, chat_type text NOT NULL,
  source text NOT NULL CHECK (source IN ('dashboard','file')), added_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE telegram_pairing (
  code_digest text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL, used_at timestamptz);
CREATE TABLE notify_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  settings jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE notify_log (
  id bigserial PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), event text NOT NULL, key text NOT NULL,
  recipient_id bigint, ok boolean NOT NULL, attempts int NOT NULL, error text);
CREATE INDEX notify_log_at ON notify_log(at);
CREATE INDEX notify_log_sent ON notify_log(key, at) WHERE ok;
`,
  },
  {
    // Gemini workers pin with kind 'gemini'. Model config: the operator's desired model and effort
    // per actor (set only from the dashboard; request_id is what the push carries) and the last
    // model-config report per actor (POST /v1/model-config). Both actor columns are in rename-actor.
    version: 5,
    sql: `
DO $$ DECLARE c record; BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'actor_sessions'::regclass AND contype = 'c' LOOP
    EXECUTE format('ALTER TABLE actor_sessions DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE actor_sessions ADD CONSTRAINT actor_sessions_kind_check CHECK (kind IN ('channel','codex','gemini','mcp'));
CREATE TABLE model_config_desired (
  actor text PRIMARY KEY, model text, effort text, request_id text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(), updated_by text NOT NULL);
CREATE TABLE model_config_reports (
  actor text PRIMARY KEY, data jsonb NOT NULL, received_at timestamptz NOT NULL DEFAULT now());
`,
  },
  {
    // Token usage (POST /v1/tokens, ts/tokens.ts, Goal 6 with amendment 1): one row per client
    // event, kept forever like usage_samples. key is the client's idempotency key, unique per
    // actor; total is computed by the broker; ticket_id is the broker's attribution; account,
    // billing and cost_source are stamped at insert; cost_usd is a client's reported spend delta.
    // tickets_worker_claimed serves the running-ticket lookup of the attribution.
    // token_prices: the operator's list prices in USD per million tokens (editable in Settings),
    // with an optional long-context tier (lc_*: over lc_threshold prompt tokens).
    version: 6,
    sql: `
CREATE TABLE token_events (
  id bigserial PRIMARY KEY, actor text NOT NULL, key text NOT NULL, at timestamptz NOT NULL, model text,
  input bigint, cached_input bigint, cache_creation bigint, cache_creation_1h bigint, output bigint, reasoning bigint,
  total bigint NOT NULL, source_total bigint, cost_usd double precision, ticket_id text, account text,
  billing text CHECK (billing IN ('api_key','subscription')), cost_source text CHECK (cost_source IN ('client')),
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (actor, key));
CREATE INDEX token_events_at ON token_events(at);
CREATE INDEX token_events_actor_at ON token_events(actor, at);
CREATE INDEX token_events_ticket ON token_events(ticket_id);
CREATE INDEX tickets_worker_claimed ON tickets(worker, claimed_at);
CREATE TABLE token_prices (
  model text PRIMARY KEY, input double precision NOT NULL, output double precision NOT NULL,
  cache_read double precision, cache_write double precision, cache_write_1h double precision,
  lc_threshold bigint, lc_input double precision, lc_output double precision,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((lc_threshold IS NULL) = (lc_input IS NULL) AND (lc_input IS NULL) = (lc_output IS NULL)));
-- Seeded list prices (USD per million tokens). Empty cache write prices mean 1.25x (5 minutes)
-- and 2x (1 hour) the input price (ts/tokens.ts). Models not listed stay unpriced.
-- Claude: the owner's list (Goal 6 amendment 1), which matches
-- https://platform.claude.com/docs/en/about-claude/pricing as read on 2026-12-04.
INSERT INTO token_prices(model,input,output,cache_read,lc_threshold,lc_input,lc_output) VALUES
  ('claude-opus-5-5', 4, 20, 0.20, NULL, NULL, NULL),
  ('claude-sonnet-5-5', 2, 10, 0.10, NULL, NULL, NULL),
  ('claude-haiku-5-5', 0.10, 0.50, NULL, 100000, 0.50, 2.50),
  ('claude-fable-5-2', 8, 40, 0.20, NULL, NULL, NULL);
-- OpenAI GPT-6 models (Codex), Standard tier, from https://developers.openai.com/api/docs/pricing
-- as read on 2026-12-04: cached input as cache_read; long context over 272K input tokens. The
-- long-context cached input price is not modelled (the tier keeps the base cache_read).
INSERT INTO token_prices(model,input,output,cache_read,lc_threshold,lc_input,lc_output) VALUES
  ('gpt-6.2-astra', 8, 40, 0.40, 272000, 16, 60),
  ('gpt-6.2-sol', 2, 10, 0.10, 272000, 4, 15),
  ('gpt-6.1-sol', 2, 10, 0.10, 272000, 4, 15),
  ('gpt-6.1-terra', 1, 5, 0.05, 272000, 2, 7.50),
  ('gpt-6-astra', 10, 50, 1.00, 272000, 20, 75),
  ('gpt-6-sol', 2, 10, 0.20, 272000, 4, 15),
  ('gpt-6-luna', 0.10, 0.50, 0.01, 272000, 0.20, 0.75);
-- Gemini models (agy), Standard paid tier, from https://ai.google.dev/gemini-api/docs/pricing
-- (now served at https://aistudio.google.com/docs/pricing) as read on 2026-12-04: the context
-- caching price as cache_read (storage per hour is not modelled); gemini-3.1-pro-preview's
-- prompts over 200k tokens as the long-context tier. Models with scheduled price changes
-- (gemini-3.6-flash, gemini-3.8-flash) are left empty.
INSERT INTO token_prices(model,input,output,cache_read,lc_threshold,lc_input,lc_output) VALUES
  ('gemini-4-carbon', 4, 20, 0.20, NULL, NULL, NULL),
  ('gemini-4-neon', 3, 15, 0.15, NULL, NULL, NULL),
  ('gemini-4-hydrogen', 1.50, 7.50, 0.075, NULL, NULL, NULL),
  ('gemini-4-argon', 4, 20, 0.20, NULL, NULL, NULL),
  ('gemini-3.1-pro-preview', 2, 12, 0.20, 200000, 4, 18);
`,
  },
  {
    // Notification severities: each Telegram recipient's minimum severity (default info, all
    // notices as before), and the per-severity master switches written into stored settings
    // (all on, as before).
    version: 7,
    sql: `
ALTER TABLE telegram_recipients ADD COLUMN min_severity text NOT NULL DEFAULT 'info'
  CHECK (min_severity IN ('info','warning','error'));
UPDATE notify_settings SET settings = settings || '{"severities":{"error":true,"warning":true,"info":true}}'::jsonb
  WHERE settings->'severities' IS NULL;
`,
  },
  {
    // Long-context cache reads (a token_prices tier rate) and Claude Haiku 5.5's cache read prices,
    // approved by the owner from https://platform.claude.com/docs/en/about-claude/pricing: $0.01
    // per million tokens, $0.05 over 100K. Seeded only while the row's cache_read is still empty,
    // so an operator's edit is never overwritten.
    version: 8,
    sql: `
ALTER TABLE token_prices ADD COLUMN lc_cache_read double precision CHECK (lc_cache_read IS NULL OR lc_threshold IS NOT NULL);
UPDATE token_prices SET cache_read = 0.01, lc_cache_read = CASE WHEN lc_threshold IS NOT NULL THEN 0.05 END
  WHERE model = 'claude-haiku-5-5' AND cache_read IS NULL;
`,
  },
  {
    // A released /v1 session cannot pin again, including after a broker restart. The current
    // clean stop stays quiet for notifications until a fresh session pins the actor.
    version: 9,
    sql: `
ALTER TABLE actor_sessions DROP CONSTRAINT actor_sessions_kind_check;
ALTER TABLE actor_sessions ADD CONSTRAINT actor_sessions_kind_check CHECK (kind IN ('channel','codex','gemini','claude','mcp'));
CREATE TABLE released_sessions (
  actor text NOT NULL, session_id text NOT NULL, released_at timestamptz NOT NULL DEFAULT now(),
  stopped boolean NOT NULL DEFAULT true, PRIMARY KEY (actor, session_id));
CREATE UNIQUE INDEX released_sessions_stopped ON released_sessions(actor) WHERE stopped;
`,
  },
  {
    // File leases (ts/leases.ts): the paths (normalized globs) a ticket declared it will edit. A lease
    // is active while released_at is null and its ticket is not acknowledged; ack_result releases it
    // ("acked"), and so does the coordinator's release_lease ("released"). actor and released_by
    // name actors (rename-actor covers both).
    version: 10,
    sql: `
CREATE TABLE ticket_leases (
  ticket_id text PRIMARY KEY REFERENCES tickets(id), actor text NOT NULL,
  paths text[] NOT NULL CHECK (cardinality(paths) BETWEEN 1 AND 50),
  created_at timestamptz NOT NULL DEFAULT now(), released_at timestamptz, released_by text,
  release_reason text CHECK (release_reason IN ('acked','released')),
  CHECK ((released_at IS NULL) = (release_reason IS NULL)));
CREATE INDEX ticket_leases_active ON ticket_leases(actor) WHERE released_at IS NULL;
`,
  },
  {
    // Goal 10: the coordinator (or the operator) cancels a queued ticket. "cancelled" is a terminal
    // status that counts as acknowledged and has no result; its lease is released as "cancelled".
    // The old CHECKs are found by their definition (as in migration 5), not by a generated name.
    version: 11,
    sql: `
DO $$ DECLARE c record; BEGIN
  FOR c IN SELECT conrelid::regclass AS tbl, conname FROM pg_constraint
    WHERE contype = 'c' AND ((conrelid = 'tickets'::regclass AND pg_get_constraintdef(oid) LIKE '%''queued''%')
      OR (conrelid = 'ticket_leases'::regclass AND pg_get_constraintdef(oid) LIKE '%''acked''%')) LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', c.tbl, c.conname);
  END LOOP;
END $$;
ALTER TABLE tickets ADD CONSTRAINT tickets_status_check CHECK (status IN ('queued','running','done','failed','cancelled'));
ALTER TABLE ticket_leases ADD CONSTRAINT ticket_leases_release_reason_check
  CHECK (release_reason IN ('acked','released','cancelled'));
`,
  },
  {
    // Goal 12: per-ticket model tiers (ts/model-tiers.ts). A ticket's tier (S, M or L) and its
    // explicit model and effort are set at assign; the effective model, effort and their source
    // are set at claim (and finish_task may correct model and effort with what really ran).
    // model_tiers is the operator's mapping per worker kind and tier, seeded with DEFAULT_TIERS;
    // Codex has no xhigh or max effort. No column stores an actor ID (rename-actor relies on that).
    // notify_settings.extra_events holds the settings of the notification events added after Goal 11
    // (worker_model_set, sandbox_off: LATER_EVENTS in ts/notify.ts), so the settings column keeps
    // exactly Goal 11's shape and a rolled-back broker still reads it (its parser refuses unknown events).
    version: 12,
    sql: `
ALTER TABLE tickets
  ADD COLUMN tier text CHECK (tier IN ('S','M','L')),
  ADD COLUMN req_model text,
  ADD COLUMN req_effort text,
  ADD COLUMN model text,
  ADD COLUMN effort text,
  ADD COLUMN model_source text CHECK (model_source IN ('explicit','tier','default'));
CREATE TABLE model_tiers (
  kind text NOT NULL CHECK (kind IN ('claude','codex')),
  tier text NOT NULL CHECK (tier IN ('S','M','L')),
  model text NOT NULL, effort text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, tier),
  CHECK (kind <> 'codex' OR (effort <> 'xhigh' AND effort <> 'max')));
INSERT INTO model_tiers(kind,tier,model,effort) VALUES
  ('claude','S','claude-sonnet-5-5','medium'),
  ('claude','M','claude-opus-5-5','medium'),
  ('claude','L','claude-opus-5-5','high'),
  ('codex','S','sol-latest','medium'),
  ('codex','M','sol-latest','medium'),
  ('codex','L','sol-latest','high');
ALTER TABLE notify_settings ADD COLUMN extra_events jsonb NOT NULL DEFAULT '{}'::jsonb;
`,
  },
  {
    // Goal 12: ask_master (ts/questions.ts). A worker's question about its running ticket, at most
    // one open per ticket (the partial unique index), and its answer by the coordinator or the
    // operator (answered_by: the coordinator's ID or the word "operator"). delivered_at and
    // delivered_how are set when the worker's adapter reports how the answer reached its session
    // (live: while it waited; late: after wait_until; attached: to a later turn). notified_at: when
    // the worker_question notice went out (ts/notify.ts), so no process sends it twice. worker and
    // answered_by name actors (rename-actor covers both).
    version: 13,
    sql: `
CREATE TABLE ticket_questions (
  id bigserial PRIMARY KEY,
  ticket_id text NOT NULL REFERENCES tickets(id),
  worker text NOT NULL,
  body text NOT NULL,
  asked_at timestamptz NOT NULL DEFAULT now(),
  wait_until timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','answered','closed')),
  answer text, answered_by text, answered_at timestamptz,
  delivered_at timestamptz,
  delivered_how text CHECK (delivered_how IN ('live','late','attached')),
  notified_at timestamptz,
  CHECK ((status = 'answered') = (answer IS NOT NULL)),
  CHECK ((answer IS NULL) = (answered_by IS NULL) AND (answer IS NULL) = (answered_at IS NULL)),
  CHECK ((delivered_at IS NULL) = (delivered_how IS NULL)),
  CHECK (delivered_at IS NULL OR answer IS NOT NULL));
CREATE INDEX ticket_questions_ticket ON ticket_questions(ticket_id, id);
CREATE UNIQUE INDEX ticket_questions_open ON ticket_questions(ticket_id) WHERE status = 'open';
CREATE INDEX ticket_questions_worker_asked ON ticket_questions(worker, asked_at);
CREATE INDEX ticket_questions_undelivered ON ticket_questions(worker, id) WHERE status = 'answered' AND delivered_at IS NULL;
`,
  },
  {
    // Goal 15: continue_of. continue_of names the earlier ticket a follow-up continues (assign_task),
    // with no foreign key: the earlier ticket may be deleted, and a claim then reports it "missing".
    // agent_session is the agent's session or thread ID (set_session, by the ticket's own worker while
    // it runs), so a later follow-up on the same worker can resume it. continued and continue_note
    // are what finish_task reported for a follow-up: whether its session was resumed or started fresh,
    // and why. Additive only: an older broker never reads or writes these columns.
    version: 14,
    sql: `
ALTER TABLE tickets
  ADD COLUMN continue_of text,
  ADD COLUMN agent_session text CHECK (agent_session ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$'),
  ADD COLUMN continued text CHECK (continued IN ('resumed','fresh')),
  ADD COLUMN continue_note text CHECK (char_length(continue_note) <= 300);
`,
  },
  {
    // Goal 20: ticket dependencies (assign_task depends_on). A ticket with a dependency that is not
    // done is 'blocked': not claimable, not queued, holding its lease like a queued ticket. Marking
    // its last dependency done makes it 'queued'; a dependency ending failed or cancelled cancels it.
    // ticket_dependencies lists each ticket's dependencies (each existed before the ticket, so there
    // are no cycles). No foreign keys, as for continue_of: a ticket may be deleted out of band (and
    // tests TRUNCATE tickets); a blocked ticket whose dependency is gone is cancelled as "missing"
    // (settleMissing in ts/core.ts). Additive: a rolled-back broker never reads the table and, while no ticket is
    // blocked, never meets the new status (docs/design/g20-depends.md, rollback).
    version: 15,
    sql: `
DO $$ DECLARE c record; BEGIN
  FOR c IN SELECT conname FROM pg_constraint
    WHERE contype = 'c' AND conrelid = 'tickets'::regclass AND pg_get_constraintdef(oid) LIKE '%''queued''%' LOOP
    EXECUTE format('ALTER TABLE tickets DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE tickets ADD CONSTRAINT tickets_status_check
  CHECK (status IN ('queued','running','done','failed','cancelled','blocked'));
CREATE TABLE ticket_dependencies (
  ticket_id text NOT NULL,
  depends_on text NOT NULL,
  PRIMARY KEY (ticket_id, depends_on),
  CHECK (ticket_id <> depends_on));
CREATE INDEX ticket_dependencies_depends_on ON ticket_dependencies(depends_on);
`,
  },
  {
    // Goal 20: CI runs (POST /v1/ci/runs from the CI runner, docs/ci.md). One row per (branch, sha);
    // the newest post wins (a later started_at, or the same run's later status). Rows not updated for
    // 30 days are pruned on each post. Additive: a rolled-back broker never reads the table.
    version: 16,
    sql: `
CREATE TABLE ci_runs (
  branch text NOT NULL CHECK (branch ~ '^wip/[A-Za-z0-9._/-]+$' AND char_length(branch) <= 200),
  sha text NOT NULL CHECK (sha ~ '^[0-9a-f]{40}$'),
  status text NOT NULL CHECK (status IN ('running','passed','failed','cancelled','error')),
  passed bigint NOT NULL CHECK (passed >= 0),
  failed bigint NOT NULL CHECK (failed >= 0),
  skipped bigint NOT NULL CHECK (skipped >= 0),
  failing jsonb NOT NULL,
  wall_seconds double precision NOT NULL CHECK (wall_seconds >= 0),
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  note text NOT NULL CHECK (char_length(note) <= 500),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (branch, sha));
CREATE INDEX ci_runs_updated ON ci_runs(updated_at);
CREATE INDEX ci_runs_branch_started ON ci_runs(branch, started_at DESC);
`,
  },
  {
    // Goal 18: tiers for agy (Antigravity) workers (ts/model-tiers.ts AGY_MODELS). model_tiers also
    // takes kind 'agy': efforts low, medium, high and xhigh, xhigh only for gemini-4-* models (an
    // agy claude-* model runs low, medium or high). Seeded with DEFAULT_TIERS.agy. Additive: a
    // rolled-back broker skips rows of a kind it does not know (readTierMapping) and writes only
    // claude and codex rows.
    version: 17,
    sql: `
ALTER TABLE model_tiers DROP CONSTRAINT model_tiers_kind_check;
ALTER TABLE model_tiers ADD CONSTRAINT model_tiers_kind_check CHECK (kind IN ('claude','codex','agy'));
ALTER TABLE model_tiers ADD CONSTRAINT model_tiers_agy_effort_check CHECK (kind <> 'agy'
  OR (effort IN ('low','medium','high','xhigh') AND (effort <> 'xhigh' OR model LIKE 'gemini-4-%')));
INSERT INTO model_tiers(kind,tier,model,effort) VALUES
  ('agy','S','gemini-4-neon','medium'),
  ('agy','M','gemini-4-neon','high'),
  ('agy','L','gemini-4-neon','xhigh');
`,
  },
  {
    // Goal 28: progress and ETA per goal. goal names the goal a ticket belongs to (assign_task
    // goal, e.g. 'g28' or 'bds-gop'); when NULL, goalOf (ts/ticket-model.ts) derives one from an ID
    // like 'g28-1' for display only. size is the ticket's expected size for estimates (S, M or L),
    // independent of tier (which picks the model). Additive and nullable: old rows keep NULL and a
    // rolled-back broker never reads or writes these columns.
    version: 18,
    sql: `
-- The checks are added NOT VALID, so no scan of tickets runs under the ALTER's ACCESS EXCLUSIVE
-- lock (held until the migration commits). Both columns are new and NULL on every row, so the
-- checks already hold for all of them; they are enforced on every INSERT and UPDATE from now on.
ALTER TABLE tickets ADD COLUMN goal text, ADD COLUMN size text;
ALTER TABLE tickets ADD CONSTRAINT tickets_goal_check CHECK (goal ~ '^[A-Za-z0-9._-]{1,64}$') NOT VALID;
ALTER TABLE tickets ADD CONSTRAINT tickets_size_check CHECK (size IN ('S','M','L')) NOT VALID;
`,
  },
  {
    version: 19,
    sql: `
ALTER TABLE tickets ADD COLUMN creator text;
CREATE TABLE ticket_files (
  id         bigserial PRIMARY KEY,
  ticket_id  text REFERENCES tickets(id) ON DELETE CASCADE,
  direction  text NOT NULL CHECK (direction IN ('in','out')),
  name       text NOT NULL,
  mime       text NOT NULL,
  bytes      integer NOT NULL,
  sha256     text NOT NULL,
  staged_by  text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ticket_files_ticket_direction_name ON ticket_files(ticket_id, direction, name)
  WHERE ticket_id IS NOT NULL;
CREATE INDEX ticket_files_ticket_id ON ticket_files(ticket_id);
CREATE INDEX ticket_files_sha256 ON ticket_files(sha256);
`,
  },
  {
    // Multiple coordinators (docs/superpowers/specs/2026-12-20-multi-coordinator-design.md).
    // identities: DB-issued actors (admin, coordinator, worker) beside the file tokens; only the
    // token's digest is stored, and key_digest is NULL once revoked. revoked_keys: digests of
    // revoked tokens (file tokens too, so a revoked file is ignored on the next start).
    // tickets.owner: the coordinator that owns a ticket. Existing coordinator tickets (creator IS
    // NULL) get the --coordinator ID from backfillOwner (ts/identities.ts), which serve runs after
    // migrate() on every start: the ID is a runtime flag, so the backfill cannot be SQL here.
    // ticket_leases.repo: the repository a lease's paths belong to. dashboard_sessions get the
    // signed-in actor and role; every old session is deleted, so each operator signs in again.
    version: 20,
    sql: `
CREATE TABLE identities (
  id         text PRIMARY KEY,
  role       text NOT NULL CHECK (role IN ('admin','coordinator','worker')),
  label      text,
  key_digest text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text NOT NULL,
  revoked_at timestamptz,
  revoked_by text
);
CREATE UNIQUE INDEX identities_id_folded ON identities(lower(id));
CREATE TABLE revoked_keys (
  key_digest text PRIMARY KEY,
  actor      text NOT NULL,
  revoked_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE tickets ADD COLUMN owner text;
CREATE INDEX tickets_owner_pending ON tickets(owner) WHERE status IN ('done','failed') AND NOT acknowledged;
ALTER TABLE ticket_leases ADD COLUMN repo text;
ALTER TABLE dashboard_sessions ADD COLUMN actor text, ADD COLUMN role text;
DELETE FROM dashboard_sessions;
`,
  },
  {
    // Passwords for people (docs/superpowers/specs/2026-12-22-passwords-identities-ui-design.md):
    // an argon2id hash (NULL = no password) and when it was last set, on the identity row (a
    // file-token coordinator gets a row with key_digest NULL for it). Password sessions and grants
    // keep the password marker (ts/passwords.ts) in their key_digest. Every old dashboard session
    // (opened with a pasted token) is deleted: after the deploy people sign in with a password.
    version: 21,
    sql: `
ALTER TABLE identities ADD COLUMN password_hash text, ADD COLUMN password_changed_at timestamptz;
DELETE FROM dashboard_sessions;
`,
  },
  {
    // List prices of Opus 5.6 and Sonnet 5.6 (https://platform.claude.com/docs/en/about-claude/pricing
    // as read on 2026-12-28); a price the operator already set stays.
    version: 22,
    sql: `
INSERT INTO token_prices(model,input,output,cache_read) VALUES
  ('claude-opus-5-6', 4, 20, 0.20),
  ('claude-sonnet-5-6', 2, 10, 0.10)
ON CONFLICT (model) DO NOTHING;
`,
  },
  {
    // The web chat (docs/superpowers/specs/2027-01-02-web-chat-design.md, ts/chats.ts). Only new
    // tables and one nullable column, so an older broker runs on this schema. chats.worker is the
    // worker that answers now and agent_session its session (NULL: the next answer starts from the
    // stored transcript); chosen_worker is the one the admin named. An answer is an assistant row with
    // its own turn ID. hidden rows were replaced by an edit or a retry. number orders a chat's rows and
    // is deferrable because a notice is put in between. search leaves out an answer still being written,
    // and the text past 100,000 characters (a tsvector holds at most 1 MB). kind 'project' is for later.
    version: 23,
    sql: `
CREATE TABLE chat_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id), enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE chats (
  id uuid PRIMARY KEY, owner text NOT NULL, kind text NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat','project')),
  title text NOT NULL, title_source text NOT NULL DEFAULT 'message' CHECK (title_source IN ('message','agent','user')),
  level text NOT NULL CHECK (level IN ('auto','type','named')), type text CHECK (type IN ('claude','gpt','gemini')),
  chosen_worker text, model text, effort text, worker text, agent_session text,
  created_at timestamptz NOT NULL DEFAULT now(), last_activity timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
  search tsvector GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, title)) STORED,
  CHECK ((level = 'type') = (type IS NOT NULL) AND (level = 'named') = (chosen_worker IS NOT NULL)));
CREATE INDEX chats_owner_activity ON chats(owner, last_activity DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX chats_deleted ON chats(deleted_at) WHERE deleted_at IS NOT NULL;
CREATE TABLE chat_messages (
  id bigserial PRIMARY KEY, chat uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE, number integer NOT NULL,
  role text NOT NULL CHECK (role IN ('user','assistant','notice','card')), text text NOT NULL DEFAULT '', detail text,
  state text NOT NULL DEFAULT 'done' CHECK (state IN ('waiting','writing','done','stopped','failed')),
  hidden boolean NOT NULL DEFAULT false, turn uuid UNIQUE, attempt smallint NOT NULL DEFAULT 0,
  worker text, model text, effort text, tokens jsonb, agents jsonb, error text,
  created_at timestamptz NOT NULL DEFAULT now(), started_at timestamptz, finished_at timestamptz,
  search tsvector GENERATED ALWAYS AS (CASE WHEN state IN ('waiting','writing') THEN NULL
    ELSE to_tsvector('simple'::regconfig, left(text, 100000)) END) STORED,
  UNIQUE (chat, number) DEFERRABLE INITIALLY IMMEDIATE,
  CHECK ((role = 'assistant') = (turn IS NOT NULL)));
CREATE INDEX chat_messages_active ON chat_messages(chat) WHERE state IN ('waiting','writing');
CREATE UNIQUE INDEX chat_messages_one_writing ON chat_messages(chat) WHERE state = 'writing';
CREATE INDEX chat_messages_search ON chat_messages USING gin(search);
CREATE TABLE chat_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), chat uuid NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  message bigint REFERENCES chat_messages(id) ON DELETE CASCADE, name text NOT NULL, mime text NOT NULL,
  bytes bigint NOT NULL CHECK (bytes >= 0), sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX chat_files_chat ON chat_files(chat);
CREATE INDEX chat_files_message ON chat_files(message);
CREATE INDEX chat_files_sha256 ON chat_files(sha256);
ALTER TABLE token_events ADD COLUMN chat_id uuid;
`,
  },
];

/** Read the database URL from --database-url-file, else TICKET_DATABASE_URL. */
export function databaseUrl(file?: string): string {
  const value = file ? readFileSync(file, "utf-8").trim() : process.env.TICKET_DATABASE_URL?.trim();
  if (!value) throw new Error("Pass --database-url-file PATH or set TICKET_DATABASE_URL");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("The database URL is not a valid URL"); }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("Expected a postgres:// database URL");
  }
  return value;
}

/**
 * A connection pool. JIT is off for its sessions: the broker's queries are short, and compiling
 * the larger token aggregates (ts/tokens.ts) costs more time than it saves.
 */
export function connect(url: string, max = 10): Sql {
  return new SQL(url, { max, idleTimeout: 30, connectionTimeout: 10, connection: { jit: "off" } });
}

/**
 * Every running broker holds this advisory lock in shared mode on a reserved connection for its
 * whole life; tools that must not run beside a broker (rename-actor) need it exclusively. Unlike
 * a look at pg_stat_activity, it also catches a broker whose pool went idle.
 */
export const BROKER_LOCK = 7210364113;

/** Take BROKER_LOCK (shared) on a connection reserved for the process's lifetime. */
export async function holdBrokerLock(sql: Sql) {
  const connection = await sql.reserve();
  await connection`SELECT pg_advisory_lock_shared(${BROKER_LOCK})`;
  return connection;
}

/** Apply pending migrations in order. Concurrent starters serialize on an advisory lock. */
export async function migrate(sql: Sql) {
  await sql.begin(async tx => {
    await tx`SELECT pg_advisory_xact_lock(7210364112)`;
    await tx`CREATE TABLE IF NOT EXISTS schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
    const done = new Set((await tx`SELECT version FROM schema_migrations`).map((r: { version: number }) => r.version));
    for (const { version, sql: text } of migrations) {
      if (done.has(version)) continue;
      await tx.unsafe(text);
      await tx`INSERT INTO schema_migrations(version) VALUES (${version})`;
    }
  });
}

export const iso = (value: unknown): string | null =>
  value instanceof Date ? value.toISOString() : value == null ? null : new Date(String(value)).toISOString();

/**
 * "cancelled" (migration 11) is terminal and counts as acknowledged; it never has a result.
 * "blocked" (migration 15) waits for its dependencies (ticket_dependencies) before it is queued.
 */
export type Status = "queued" | "running" | "done" | "failed" | "cancelled" | "blocked";
export type Ticket = {
  seq: number; id: string; worker: string; body: string; status: Status; result: string | null;
  acknowledged: number; created_at: string | null; claimed_at: string | null;
  finished_at: string | null; acked_at: string | null;
  /** The globs the ticket declared it will edit (its lease's paths), or null. */
  paths: string[] | null;
  /** The ticket's size (migration 12), or null (untiered). */
  tier: "S" | "M" | "L" | null;
  /** The effective model and effort, set at claim (finish_task may correct them); null before. */
  model: string | null;
  effort: string | null;
  /** Where the effective values came from; null until claimed. */
  model_source: "explicit" | "tier" | "default" | null;
  /** Goal 15 (migration 14): the ticket this one continues, or null. */
  continue_of: string | null;
  /** The agent's session or thread ID the worker recorded with set_session, or null. */
  agent_session: string | null;
  /** What finish_task reported for a follow-up: its session was resumed or started fresh; null otherwise. */
  continued: "resumed" | "fresh" | null;
  /** finish_task's note on the follow-up (for example why the resume failed), or null. */
  continue_note: string | null;
  /**
   * Goal 28 (migration 18): the ticket's goal, goalOf(): the stored one, else derived from an ID like
   * 'g28-1' (goal_derived true, display only), else null.
   */
  goal: string | null;
  goal_derived: boolean;
  /** Goal 28: the ticket's expected size for estimates (S, M or L), or null. */
  size: "S" | "M" | "L" | null;
};
export type Event = { id: number; at: string; kind: string; actor: string; ticket_id: string | null; data: unknown };
export type Message = {
  id: number; at: string; peer: string; sender: string; kind: "chat" | "note"; body: string;
  ticket_id: string | null; delivered_at: string | null;
};

/** Ticket columns for SELECT and RETURNING; paths comes from the ticket's lease (migration 10). */
export const TICKET_COLUMNS = "seq,id,worker,body,status,result,acknowledged,created_at,claimed_at,finished_at,acked_at,"
  + "tier,model,effort,model_source,continue_of,agent_session,continued,continue_note,goal,size,(SELECT l.paths FROM ticket_leases l WHERE l.ticket_id = tickets.id) AS paths";

export function ticketRow(row: any): Ticket {
  return {
    seq: Number(row.seq), id: row.id, worker: row.worker, body: row.body, status: row.status,
    result: row.result ?? null, acknowledged: row.acknowledged ? 1 : 0,
    created_at: iso(row.created_at), claimed_at: iso(row.claimed_at),
    finished_at: iso(row.finished_at), acked_at: iso(row.acked_at), paths: row.paths ?? null,
    tier: row.tier ?? null, model: row.model ?? null, effort: row.effort ?? null, model_source: row.model_source ?? null,
    continue_of: row.continue_of ?? null, agent_session: row.agent_session ?? null,
    continued: row.continued ?? null, continue_note: row.continue_note ?? null,
    ...goalFields(row.id, row.goal ?? null), size: row.size ?? null,
  };
}

/** A ticket's goal and goal_derived from its stored goal (migration 18): see Ticket.goal. */
export function goalFields(id: string, stored: string | null): { goal: string | null; goal_derived: boolean } {
  const goal = goalOf({ id, goal: stored });
  return { goal, goal_derived: stored === null && goal !== null };
}

/** The goal stored on a ticket (null when goal is derived or absent): the inverse of goalFields. */
export const storedGoal = (ticket: Pick<Ticket, "goal" | "goal_derived">): string | null =>
  ticket.goal_derived ? null : ticket.goal;

export function eventRow(row: any): Event {
  return { id: Number(row.id), at: iso(row.at)!, kind: row.kind, actor: row.actor,
    ticket_id: row.ticket_id ?? null, data: row.data ?? {} };
}

export function messageRow(row: any): Message {
  return { id: Number(row.id), at: iso(row.at)!, peer: row.peer, sender: row.sender, kind: row.kind,
    body: row.body, ticket_id: row.ticket_id ?? null, delivered_at: iso(row.delivered_at) };
}
