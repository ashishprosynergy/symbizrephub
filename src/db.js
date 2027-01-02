'use strict';
/**
 * Postgres data layer (replaces SQLite — serverless has no persistent disk).
 *
 * Works with any hosted Postgres. Neon is the usual pairing with Netlify
 * because it's serverless-native and its free tier suits a workload this size.
 *
 * Connection pooling matters here: every function invocation may be a cold
 * start, so we keep ONE pool per container and reuse it across invocations.
 */
const { Pool } = require('pg');

let pool;
/* Neon allows about a hundred direct connections, and every running copy of
   the function holds its own. With a whole team opening the app at once that
   runs out, so connect through Neon's pooler (thousands of connections),
   whose address is the same with "-pooler" after the endpoint name. */
function viaPooler(cs) {
  if (!cs || process.env.PG_NO_POOLER) return cs;
  try {
    const u = new URL(cs);
    if (/.neon.tech$/.test(u.hostname) && !u.hostname.split('.')[0].endsWith('-pooler')) {
      const [first, ...rest] = u.hostname.split('.');
      u.hostname = [first + '-pooler', ...rest].join('.');
      return u.toString();
    }
  } catch { /* not a URL we know: use it as given */ }
  return cs;
}
let poolerOff = false;
function getPool() {
  if (!pool) {
    const cs = poolerOff ? process.env.DATABASE_URL : viaPooler(process.env.DATABASE_URL);
    if (!cs) throw new Error('DATABASE_URL is not set');
    pool = new Pool({
      connectionString: cs,
      // Serverless: each running copy serves one request at a time, so two
      // connections cover its side-by-side queries; many copies run at once
      max: parseInt(process.env.PG_MAX || '2', 10),
      // Long enough to span typing a password or a code, so the next step
      // doesn't pay for a fresh encrypted connection; Neon sleeps after 5 min.
      idleTimeoutMillis: 120_000,
      connectionTimeoutMillis: 8_000,
      ssl: cs.includes('localhost') ? false : { rejectUnauthorized: false },
    });
    pool.on('error', e => console.error('[pg] idle client error:', e.message));
  }
  return pool;
}

// A connection kept open while the function was frozen can be dead on thaw.
// That is a broken socket, not a bad query, so it is tried once more.
const DEAD_SOCKET = /Connection terminated|ECONNRESET|EPIPE|Client has encountered a connection error|terminating connection/i;
async function query(text, params = []) {
  try {
    return (await getPool().query(text, params)).rows;
  } catch (e) {
    // The pooler address didn't answer: use the direct one from now on
    if (!poolerOff && /ENOTFOUND|ECONNREFUSED|getaddrinfo|ETIMEDOUT/i.test(`${e.code} ${e.message}`) && viaPooler(process.env.DATABASE_URL) !== process.env.DATABASE_URL) {
      console.error('[pg] pooler unreachable, connecting directly:', e.message);
      poolerOff = true; const old = pool; pool = null; old && old.end().catch(() => {});
      return (await getPool().query(text, params)).rows;
    }
    if (!DEAD_SOCKET.test(e.message || '')) throw e;
    return (await getPool().query(text, params)).rows;
  }
}
async function one(text, params = []) {
  const rows = await query(text, params);
  return rows[0] || null;
}

/* ─────────── schema ─────────── */
/*
 * Hours and expenses live in THIS database rather than Zoho. Symbiz's
 * accounting is QuickBooks (the QB_* modules in their CRM are a read-only
 * mirror) and no Zoho module fits. Keeping them here means receipts and
 * claims survive, and the monthly accounting export is built from them.
 *
 * Note: keep this string free of comments. Statements are split on ';' and
 * sent individually, and comment syntax trips some drivers.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  phone         TEXT,
  role          TEXT NOT NULL,
  region        TEXT,
  password_hash TEXT NOT NULL,
  zoho_owner_id TEXT,
  active        BOOLEAN NOT NULL DEFAULT TRUE,
  email_verified BOOLEAN NOT NULL DEFAULT TRUE,
  digest_email  BOOLEAN NOT NULL DEFAULT TRUE,
  digest_sms    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS sync_queue (
  id          SERIAL PRIMARY KEY,
  user_id     TEXT NOT NULL,
  client_uuid TEXT NOT NULL,
  module      TEXT NOT NULL,
  op          TEXT NOT NULL,
  payload     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending',
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT,
  zoho_id     TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  synced_at   TIMESTAMPTZ,
  UNIQUE (user_id, client_uuid)
);

CREATE TABLE IF NOT EXISTS audit (
  id         SERIAL PRIMARY KEY,
  user_id    TEXT,
  action     TEXT NOT NULL,
  detail     TEXT,
  ip         TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sent_log (
  id         SERIAL PRIMARY KEY,
  user_id    TEXT,
  kind       TEXT NOT NULL,
  channel    TEXT NOT NULL,
  subject    TEXT,
  ok         BOOLEAN NOT NULL,
  error      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS time_entries (
  id          SERIAL PRIMARY KEY,
  user_id     TEXT NOT NULL,
  rep_name    TEXT,
  entry_date  DATE NOT NULL,
  hours       NUMERIC(6,2) NOT NULL,
  category    TEXT NOT NULL,
  description TEXT,
  ring_id     TEXT,
  status      TEXT NOT NULL DEFAULT 'Submitted',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_at TIMESTAMPTZ,
  approved_by TEXT
);

CREATE TABLE IF NOT EXISTS expenses (
  id            SERIAL PRIMARY KEY,
  user_id       TEXT NOT NULL,
  rep_name      TEXT,
  entry_date    DATE NOT NULL,
  amount        NUMERIC(10,2) NOT NULL,
  category      TEXT NOT NULL,
  description   TEXT,
  ring_id       TEXT,
  receipt_name  TEXT,
  receipt_type  TEXT,
  receipt_data  TEXT,
  status        TEXT NOT NULL DEFAULT 'Submitted',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  approved_at   TIMESTAMPTZ,
  approved_by   TEXT
);

CREATE TABLE IF NOT EXISTS pending_writes (
  id          SERIAL PRIMARY KEY,
  kind        TEXT NOT NULL,
  payload     JSONB NOT NULL,
  rep_id      TEXT NOT NULL,
  rep_name    TEXT,
  rep_zoho_id TEXT,
  summary     TEXT,
  status      TEXT NOT NULL DEFAULT 'pending',
  zoho_id     TEXT,
  error       TEXT,
  note        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at  TIMESTAMPTZ,
  decided_by  TEXT
);

CREATE TABLE IF NOT EXISTS login_tokens (
  token      TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  purpose    TEXT NOT NULL DEFAULT 'signin',
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ip         TEXT
);

ALTER TABLE login_tokens ADD COLUMN IF NOT EXISTS purpose TEXT NOT NULL DEFAULT 'signin';

ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT TRUE;

-- Each person's own Email button: their computer's app, or Gmail as a chosen address
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_links TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_from TEXT;

ALTER TABLE expenses ADD COLUMN IF NOT EXISTS vendor TEXT;

ALTER TABLE expenses ADD COLUMN IF NOT EXISTS books_bill_id TEXT;

ALTER TABLE expenses ADD COLUMN IF NOT EXISTS books_error TEXT;

ALTER TABLE expenses ADD COLUMN IF NOT EXISTS books_queued BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS accounting_batches (
  id            SERIAL PRIMARY KEY,
  token         TEXT NOT NULL UNIQUE,
  period        TEXT,
  status        TEXT NOT NULL DEFAULT 'pending',
  time_ids      TEXT NOT NULL,
  expense_ids   TEXT NOT NULL,
  requested_by  TEXT,
  approver      TEXT,
  note          TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at    TIMESTAMPTZ,
  decided_by    TEXT
);

CREATE TABLE IF NOT EXISTS trusted_devices (
  token_hash   TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL,
  label        TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  expires_at   TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_device_user ON trusted_devices (user_id);

CREATE TABLE IF NOT EXISTS summit_tasks (
  id          SERIAL PRIMARY KEY,
  event_id    TEXT NOT NULL,
  title       TEXT NOT NULL,
  stage       TEXT,
  due_offset  INTEGER,
  owner       TEXT,
  done        BOOLEAN NOT NULL DEFAULT FALSE,
  done_by     TEXT,
  done_at     TIMESTAMPTZ,
  position    INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS summit_links (
  id          SERIAL PRIMARY KEY,
  event_id    TEXT NOT NULL,
  label       TEXT NOT NULL,
  url         TEXT NOT NULL,
  added_by    TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS summit_notes (
  event_id    TEXT PRIMARY KEY,
  notes       TEXT,
  updated_by  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_summit_tasks ON summit_tasks (event_id, position);
ALTER TABLE summit_tasks ADD COLUMN IF NOT EXISTS owner_id TEXT;

CREATE TABLE IF NOT EXISTS rep_goals (
  rep_id      TEXT NOT NULL,
  quarter     TEXT NOT NULL,
  calls       INTEGER,
  visits      INTEGER,
  new_members INTEGER,
  set_by      TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (rep_id, quarter)
);

CREATE TABLE IF NOT EXISTS rep_notes (
  id           SERIAL PRIMARY KEY,
  rep_id       TEXT NOT NULL,
  author       TEXT,
  note         TEXT NOT NULL,
  next_checkin DATE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS decline_note TEXT;
ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS books_queued BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS books_bill_id TEXT;
ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS books_error TEXT;
-- Hours for a particular event (an expo, info meeting, local event): its Zoho id and name as logged
ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS event_id TEXT;
ALTER TABLE time_entries ADD COLUMN IF NOT EXISTS event_name TEXT;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS decline_note TEXT;
CREATE TABLE IF NOT EXISTS zoho_cache (key TEXT PRIMARY KEY, body TEXT NOT NULL, at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS visit_plans (ring_id TEXT PRIMARY KEY, visit_date DATE NOT NULL, visit_time TEXT, location TEXT, notes TEXT, set_by TEXT, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
/* A call or meeting a rep books with a member or facilitator (Dave, 7 Dec): on their calendar, not in Zoho until it is logged */
CREATE TABLE IF NOT EXISTS rep_appointments (
  id          SERIAL PRIMARY KEY,
  rep_zoho_id TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'call',
  with_kind   TEXT,
  with_id     TEXT,
  with_name   TEXT NOT NULL,
  ring_id     TEXT,
  appt_date   DATE NOT NULL,
  appt_time   TEXT,
  location    TEXT,
  notes       TEXT,
  done_at     TIMESTAMPTZ,
  created_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_rep_appts_rep ON rep_appointments (rep_zoho_id, appt_date);

CREATE TABLE IF NOT EXISTS rep_messages (
  id          SERIAL PRIMARY KEY,
  sent_by     TEXT,
  subject     TEXT NOT NULL,
  body        TEXT NOT NULL,
  recipients  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_rep_notes ON rep_notes (rep_id, created_at);

CREATE TABLE IF NOT EXISTS ring_notes (
  id           SERIAL PRIMARY KEY,
  ring_id      TEXT NOT NULL,
  author_id    TEXT,
  author_name  TEXT,
  note         TEXT NOT NULL,
  handover     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_ring_notes ON ring_notes (ring_id, created_at);

CREATE TABLE IF NOT EXISTS zoho_mirror (
  module        TEXT NOT NULL,
  id            TEXT NOT NULL,
  data          JSONB NOT NULL,
  modified      TEXT,
  seen_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  missing_since TIMESTAMPTZ,
  PRIMARY KEY (module, id)
);

CREATE TABLE IF NOT EXISTS exit_forms (
  id          SERIAL PRIMARY KEY,
  activity_id TEXT,
  member_id   TEXT,
  payload     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending',
  tries       INTEGER NOT NULL DEFAULT 0,
  result      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Jeremy (28 Oct): where each member without a ring is in onboarding
CREATE TABLE IF NOT EXISTS member_onboarding (
  member_id   TEXT PRIMARY KEY,
  member_name TEXT,
  stage       TEXT NOT NULL,
  note        TEXT,
  history     TEXT NOT NULL DEFAULT '[]',
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  TEXT
);

-- People who might become reps, and where each one stands
CREATE TABLE IF NOT EXISTS rep_candidates (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  phone       TEXT,
  email       TEXT,
  region      TEXT,
  source      TEXT,
  stage       TEXT NOT NULL DEFAULT 'Lead',
  notes       TEXT NOT NULL DEFAULT '[]',
  archived    BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  TEXT
);

-- A rep hands a member to Member Development (Elvin) for a follow-up call
CREATE TABLE IF NOT EXISTS handoffs (
  id          SERIAL PRIMARY KEY,
  member_id   TEXT NOT NULL,
  member_name TEXT,
  ring_name   TEXT,
  phone       TEXT,
  rep_user_id TEXT,
  rep_name    TEXT,
  reason      TEXT,
  status      TEXT NOT NULL DEFAULT 'open',
  notes       TEXT NOT NULL DEFAULT '[]',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at   TIMESTAMPTZ
);

-- Mighty Oak (Oak Tree) members willing to coach, and what they are good at
CREATE TABLE IF NOT EXISTS coaches (
  member_id   TEXT PRIMARY KEY,
  member_name TEXT,
  willing     BOOLEAN NOT NULL DEFAULT FALSE,
  strengths   TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  TEXT
);

-- What has been copied into Zoho (Copy to Zoho), so only changes are sent again
CREATE TABLE IF NOT EXISTS zoho_copy (
  kind      TEXT NOT NULL,
  key       TEXT NOT NULL,
  hash      TEXT NOT NULL,
  zoho_id   TEXT,
  attached  BOOLEAN NOT NULL DEFAULT FALSE,
  removed   BOOLEAN NOT NULL DEFAULT FALSE,
  copied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, key)
);

-- Private links that let a person's Claude read Rep Hub as them (only the key's hash is kept)
CREATE TABLE IF NOT EXISTS claude_links (
  id          SERIAL PRIMARY KEY,
  key_hash    TEXT NOT NULL UNIQUE,
  user_id     TEXT NOT NULL,
  label       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used   TIMESTAMPTZ,
  uses        INTEGER NOT NULL DEFAULT 0,
  revoked_at  TIMESTAMPTZ
);

-- The Claude connector's sign-in (src/oauth.js). A grant is a claude_links row of kind 'oauth'.
ALTER TABLE claude_links ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'link';
ALTER TABLE claude_links ADD COLUMN IF NOT EXISTS client_id TEXT;
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id     TEXT PRIMARY KEY,
  name          TEXT,
  redirect_uris TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash    TEXT PRIMARY KEY,
  client_id    TEXT NOT NULL,
  link_id      INTEGER NOT NULL,
  redirect_uri TEXT NOT NULL,
  challenge    TEXT NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  used_at      TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  link_id    INTEGER NOT NULL,
  client_id  TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_link ON oauth_tokens (link_id);

CREATE TABLE IF NOT EXISTS mail_outbox (
  id         SERIAL PRIMARY KEY,
  to_addr    TEXT NOT NULL,
  subject    TEXT NOT NULL,
  html       TEXT NOT NULL,
  opts       TEXT,
  status     TEXT NOT NULL DEFAULT 'pending',
  tries      INTEGER NOT NULL DEFAULT 0,
  error      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at    TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS zoho_mirror_queue (
  module  TEXT NOT NULL,
  id      TEXT NOT NULL,
  op      TEXT NOT NULL,
  at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  tries   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (module, id)
);

CREATE TABLE IF NOT EXISTS geocodes (
  address_key TEXT PRIMARY KEY,
  lat         DOUBLE PRECISION,
  lng         DOUBLE PRECISION,
  source      TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
/* Symbiz Hub: one organisation, a workspace per department, and who belongs
   to which (src/hub). Every row carries org_id so a second organisation can
   be added later without mixing data. */
CREATE TABLE IF NOT EXISTS organisations (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS workspaces (
  id         TEXT PRIMARY KEY,
  org_id     TEXT NOT NULL,
  key        TEXT NOT NULL,
  name       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'planned',
  sort       INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, key)
);
CREATE TABLE IF NOT EXISTS memberships (
  workspace_id TEXT NOT NULL,
  user_id      TEXT NOT NULL,
  org_id       TEXT NOT NULL,
  role         TEXT NOT NULL,
  added_by     TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);
/* Sales workspace: the states each person covers (two-letter codes, comma
   separated), and the calls logged from the hub. The call itself is in Zoho,
   this keeps who made it. No semicolons in these comments: the schema is run
   statement by statement, split on them. */
CREATE TABLE IF NOT EXISTS sales_areas (
  user_id    TEXT PRIMARY KEY,
  org_id     TEXT NOT NULL,
  states     TEXT NOT NULL DEFAULT '',
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sales_calls (
  id         SERIAL PRIMARY KEY,
  org_id     TEXT NOT NULL,
  lead_id    TEXT NOT NULL,
  lead_name  TEXT,
  user_id    TEXT NOT NULL,
  zoho_id    TEXT,
  result     TEXT,
  notes      TEXT,
  called_at  TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Dale, 9 Dec: contact other than phone calls (in person, email, text)
ALTER TABLE sales_calls ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'Phone call';
-- Which sales person a lead is given to (Approvals), kept in the hub, not in Zoho
CREATE TABLE IF NOT EXISTS sales_assignments (
  lead_id    TEXT PRIMARY KEY,
  org_id     TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  by_user    TEXT,
  at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- A new member handed from Sales to Member Support, with a note and a ring to try
CREATE TABLE IF NOT EXISTS sales_handoffs (
  id          SERIAL PRIMARY KEY,
  org_id      TEXT NOT NULL,
  lead_id     TEXT NOT NULL,
  lead_name   TEXT,
  business    TEXT,
  phone       TEXT,
  email       TEXT,
  city        TEXT,
  state       TEXT,
  contact_id  TEXT,
  ring_id     TEXT,
  ring_name   TEXT,
  ring_rep_id TEXT,
  note        TEXT,
  by_user     TEXT NOT NULL,
  by_name     TEXT,
  status      TEXT NOT NULL DEFAULT 'New',
  reply       TEXT,
  replied_by  TEXT,
  history     TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_handoffs_lead ON sales_handoffs (lead_id);
-- Shared tools, one set per workspace. L10 items: rocks, to-dos, issues and headlines
CREATE TABLE IF NOT EXISTS hub_items (
  id          SERIAL PRIMARY KEY,
  org_id      TEXT NOT NULL,
  ws          TEXT NOT NULL,
  kind        TEXT NOT NULL,
  title       TEXT NOT NULL,
  notes       TEXT,
  owner_id    TEXT,
  due         DATE,
  status      TEXT,
  priority    INTEGER,
  done_at     TIMESTAMPTZ,
  created_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_hub_items_ws ON hub_items (ws, kind);
-- The scorecard: weekly measurables and their numbers
CREATE TABLE IF NOT EXISTS hub_measures (
  id          SERIAL PRIMARY KEY,
  org_id      TEXT NOT NULL,
  ws          TEXT NOT NULL,
  name        TEXT NOT NULL,
  owner_id    TEXT,
  goal        NUMERIC,
  dir         TEXT NOT NULL DEFAULT 'min',
  sort        INTEGER NOT NULL DEFAULT 0,
  active      BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS hub_measure_values (
  measure_id  INTEGER NOT NULL,
  week        DATE NOT NULL,
  value       NUMERIC,
  by_user     TEXT,
  PRIMARY KEY (measure_id, week)
);
-- Meetings, including L10 meetings with their start, end and ratings
CREATE TABLE IF NOT EXISTS hub_meetings (
  id          SERIAL PRIMARY KEY,
  org_id      TEXT NOT NULL,
  ws          TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'meeting',
  title       TEXT NOT NULL,
  starts_at   TIMESTAMPTZ NOT NULL,
  minutes     INTEGER NOT NULL DEFAULT 60,
  link        TEXT,
  notes       TEXT,
  started_at  TIMESTAMPTZ,
  ended_at    TIMESTAMPTZ,
  ratings     TEXT,
  created_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_hub_meetings_ws ON hub_meetings (ws, starts_at);
-- A live L10: the agenda step everyone is on, who is there, and the recap kept when it ends
ALTER TABLE hub_meetings ADD COLUMN IF NOT EXISTS step INTEGER NOT NULL DEFAULT 0;
ALTER TABLE hub_meetings ADD COLUMN IF NOT EXISTS attendees TEXT;
ALTER TABLE hub_meetings ADD COLUMN IF NOT EXISTS summary TEXT;
-- A measurable that fills itself in from the hub (calls logged, to-dos done and so on)
ALTER TABLE hub_measures ADD COLUMN IF NOT EXISTS source TEXT;
-- Issues: the top three to take first, and the short-term (weekly) or long-term (quarterly) list
ALTER TABLE hub_items ADD COLUMN IF NOT EXISTS rank INTEGER;
ALTER TABLE hub_items ADD COLUMN IF NOT EXISTS term TEXT;
-- Seconds spent on each agenda step of an L10
ALTER TABLE hub_meetings ADD COLUMN IF NOT EXISTS times TEXT;
-- Rock milestones, issue votes and to-dos that come back every week or month
ALTER TABLE hub_items ADD COLUMN IF NOT EXISTS milestones TEXT;
ALTER TABLE hub_items ADD COLUMN IF NOT EXISTS votes TEXT;
ALTER TABLE hub_items ADD COLUMN IF NOT EXISTS recur TEXT;
-- How a measurable adds up over a month or a quarter: sum or average
ALTER TABLE hub_measures ADD COLUMN IF NOT EXISTS rollup TEXT;
-- A meeting's own agenda, its shared notes, who is presenting, and when it was paused
ALTER TABLE hub_meetings ADD COLUMN IF NOT EXISTS agenda TEXT;
ALTER TABLE hub_meetings ADD COLUMN IF NOT EXISTS shared_notes TEXT;
ALTER TABLE hub_meetings ADD COLUMN IF NOT EXISTS presenter TEXT;
ALTER TABLE hub_meetings ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ;
-- The Google Calendar event that carries its Meet link, when the hub made one
ALTER TABLE hub_meetings ADD COLUMN IF NOT EXISTS gcal_id TEXT;
-- One row per person for who is in a meeting, each issue vote and each meeting rating, so a whole room clicking at once never overwrites itself
CREATE TABLE IF NOT EXISTS hub_marks (
  kind        TEXT NOT NULL,
  ref_id      INTEGER NOT NULL,
  user_id     TEXT NOT NULL,
  ws          TEXT NOT NULL,
  value       INTEGER,
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, ref_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_hub_marks_user ON hub_marks (kind, user_id);
CREATE INDEX IF NOT EXISTS idx_hub_marks_ws ON hub_marks (ws, kind);
-- Team chat, kept with the workspace
CREATE TABLE IF NOT EXISTS hub_chat (
  id          SERIAL PRIMARY KEY,
  org_id      TEXT NOT NULL,
  ws          TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  body        TEXT NOT NULL,
  deleted     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_hub_chat_ws ON hub_chat (ws, id);
-- Private messages between two people, seen only by the two of them
CREATE TABLE IF NOT EXISTS hub_dm (
  id          SERIAL PRIMARY KEY,
  org_id      TEXT NOT NULL,
  from_id     TEXT NOT NULL,
  to_id       TEXT NOT NULL,
  body        TEXT NOT NULL,
  deleted     BOOLEAN NOT NULL DEFAULT FALSE,
  read_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_hub_dm_to ON hub_dm (to_id, read_at);
CREATE INDEX IF NOT EXISTS idx_hub_dm_from ON hub_dm (from_id, id);
ALTER TABLE hub_dm ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ;
ALTER TABLE hub_dm ADD COLUMN IF NOT EXISTS notified_at TIMESTAMPTZ;
-- What a private message said before each edit
CREATE TABLE IF NOT EXISTS hub_dm_edits (
  id          SERIAL PRIMARY KEY,
  dm_id       INTEGER NOT NULL,
  body        TEXT NOT NULL,
  edited_by   TEXT,
  edited_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_hub_dm_edits ON hub_dm_edits (dm_id);
-- A removed meeting is hidden, never deleted
ALTER TABLE hub_meetings ADD COLUMN IF NOT EXISTS removed_at TIMESTAMPTZ;
ALTER TABLE hub_meetings ADD COLUMN IF NOT EXISTS removed_by TEXT;
-- Devices that get a phone notification for a new private message (Web Push)
CREATE TABLE IF NOT EXISTS hub_push (
  id          SERIAL PRIMARY KEY,
  org_id      TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  endpoint    TEXT NOT NULL,
  p256dh      TEXT NOT NULL,
  auth        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_hub_push_user ON hub_push (user_id);
-- The bell in the top bar
CREATE TABLE IF NOT EXISTS hub_notifications (
  id          SERIAL PRIMARY KEY,
  org_id      TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  ws          TEXT,
  text        TEXT NOT NULL,
  link        TEXT,
  read_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_hub_notes_user ON hub_notifications (user_id, created_at);
CREATE TABLE IF NOT EXISTS error_log (
  id          SERIAL PRIMARY KEY,
  at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  source      TEXT NOT NULL,
  status      INTEGER,
  place       TEXT,
  message     TEXT NOT NULL,
  stack       TEXT,
  user_id     TEXT,
  fingerprint TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_error_log_at ON error_log (at);
CREATE INDEX IF NOT EXISTS idx_sales_calls_user ON sales_calls (user_id, called_at);
CREATE INDEX IF NOT EXISTS idx_sales_calls_lead ON sales_calls (lead_id, called_at);
CREATE INDEX IF NOT EXISTS idx_token_user ON login_tokens (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_pending_status ON pending_writes (status, created_at);
CREATE INDEX IF NOT EXISTS idx_time_user ON time_entries (user_id, entry_date);
CREATE INDEX IF NOT EXISTS idx_exp_user  ON expenses (user_id, entry_date);
CREATE INDEX IF NOT EXISTS idx_queue_status ON sync_queue (status, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_user   ON audit (user_id, created_at);
DROP TABLE IF EXISTS usage_days;
CREATE TABLE IF NOT EXISTS usage_time (
  user_id  TEXT NOT NULL,
  day      TEXT NOT NULL,
  app      TEXT NOT NULL,
  minutes  INTEGER NOT NULL DEFAULT 0,
  first_at TIMESTAMPTZ,
  last_at  TIMESTAMPTZ,
  PRIMARY KEY (user_id, day, app)
);
CREATE TABLE IF NOT EXISTS usage_views (
  id      SERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  app     TEXT NOT NULL DEFAULT 'rephub',
  view    TEXT NOT NULL,
  label   TEXT,
  at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE usage_views ADD COLUMN IF NOT EXISTS app TEXT NOT NULL DEFAULT 'rephub';
CREATE INDEX IF NOT EXISTS idx_usage_views_at ON usage_views (at);
CREATE INDEX IF NOT EXISTS idx_usage_audit_at ON audit (created_at);

-- Performance pay (src/hub/pay.js): who is on it, what each item pays from which date, what was logged, and each monthly statement
CREATE TABLE IF NOT EXISTS pay_reps (
  user_id     TEXT PRIMARY KEY,
  seats       TEXT NOT NULL DEFAULT '[]',
  items       TEXT NOT NULL DEFAULT '{}',
  active      BOOLEAN NOT NULL DEFAULT TRUE,
  test_run    BOOLEAN NOT NULL DEFAULT TRUE,
  books_payee TEXT,
  updated_by  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS pay_rates (
  id         SERIAL PRIMARY KEY,
  item       TEXT NOT NULL,
  user_id    TEXT,
  rate       NUMERIC(12,4),
  cap        INTEGER,
  starts_on  DATE NOT NULL,
  set_by     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS pay_statements (
  id           SERIAL PRIMARY KEY,
  user_id      TEXT NOT NULL,
  month        TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'open',
  total        NUMERIC(12,2) NOT NULL DEFAULT 0,
  lines        TEXT,
  test_run     BOOLEAN NOT NULL DEFAULT TRUE,
  note         TEXT,
  reviewed_by  TEXT,
  reviewed_at  TIMESTAMPTZ,
  approved_by  TEXT,
  approved_at  TIMESTAMPTZ,
  books_queued BOOLEAN NOT NULL DEFAULT FALSE,
  books_bill_id TEXT,
  books_error  TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pay_statements_month ON pay_statements (user_id, month);
CREATE TABLE IF NOT EXISTS pay_entries (
  id           SERIAL PRIMARY KEY,
  user_id      TEXT NOT NULL,
  item         TEXT NOT NULL,
  entry_date   DATE NOT NULL,
  pay_month    TEXT NOT NULL,
  qty          NUMERIC(12,2) NOT NULL DEFAULT 1,
  ring_id      TEXT,
  ring_name    TEXT,
  person_id    TEXT,
  person_name  TEXT,
  outcome      TEXT,
  note         TEXT,
  proof        TEXT,
  proof_ref    TEXT,
  mode         TEXT NOT NULL DEFAULT 'pay',
  needs_ok     BOOLEAN NOT NULL DEFAULT FALSE,
  rule_reason  TEXT,
  office_note  TEXT,
  decided_by   TEXT,
  state        TEXT NOT NULL DEFAULT 'unpaid',
  reason       TEXT,
  rate         NUMERIC(12,4),
  amount       NUMERIC(12,2) NOT NULL DEFAULT 0,
  statement_id INTEGER,
  entered_by   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pay_entries_user ON pay_entries (user_id, pay_month);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pay_entries_proof ON pay_entries (user_id, item, proof_ref);
ALTER TABLE pay_entries ADD COLUMN IF NOT EXISTS ok_reason TEXT;
ALTER TABLE pay_entries ADD COLUMN IF NOT EXISTS rate_on DATE;
ALTER TABLE pay_entries ADD COLUMN IF NOT EXISTS split_item TEXT;
ALTER TABLE pay_entries ADD COLUMN IF NOT EXISTS miles NUMERIC(10,1);
ALTER TABLE pay_entries ADD COLUMN IF NOT EXISTS miles_claimed BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE pay_entries ADD COLUMN IF NOT EXISTS ask TEXT;
ALTER TABLE pay_reps ADD COLUMN IF NOT EXISTS starts_on DATE;
ALTER TABLE pay_reps ADD COLUMN IF NOT EXISTS mileage_rate NUMERIC(8,4);

-- Rep meetings: the check-in code, and who Google Meet says was there (src/hub/attend.js)
CREATE TABLE IF NOT EXISTS pay_meetings (
  met_on      DATE PRIMARY KEY,
  code        TEXT,
  code_until  TIMESTAMPTZ,
  opened_by   TEXT,
  told        BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE TABLE IF NOT EXISTS pay_meet_people (
  ref         TEXT PRIMARY KEY,
  conference  TEXT NOT NULL,
  met_on      DATE NOT NULL,
  kind        TEXT NOT NULL,
  google_id   TEXT,
  name        TEXT,
  minutes     INTEGER NOT NULL DEFAULT 0,
  user_id     TEXT,
  ignored     BOOLEAN NOT NULL DEFAULT FALSE,
  counted     BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE INDEX IF NOT EXISTS idx_pay_meet_people_day ON pay_meet_people (met_on);
CREATE TABLE IF NOT EXISTS pay_meet_ids (
  google_id   TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  set_by      TEXT
);

-- What src/hub/payrun.js reads each night and works pay out from
CREATE TABLE IF NOT EXISTS pay_members (
  contact_id  TEXT PRIMARY KEY,
  name        TEXT,
  deals       TEXT NOT NULL DEFAULT '[]',
  live        BOOLEAN NOT NULL DEFAULT FALSE,
  tier        TEXT,
  frequency   TEXT,
  start_on    DATE,
  made_on     DATE,
  ended_on    DATE,
  ring_id     TEXT,
  ring_name   TEXT,
  ring_rep    TEXT,
  region_id   TEXT,
  region_name TEXT,
  overdue_on  DATE,
  seen_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS pay_regions (
  id          SERIAL PRIMARY KEY,
  region_id   TEXT NOT NULL,
  region_name TEXT,
  user_id     TEXT NOT NULL,
  starts_on   DATE NOT NULL,
  ends_on     DATE,
  new_region  BOOLEAN NOT NULL DEFAULT FALSE,
  set_by      TEXT
);
CREATE TABLE IF NOT EXISTS pay_credits (
  id          SERIAL PRIMARY KEY,
  contact_id  TEXT,
  member_name TEXT,
  lead_id     TEXT,
  handoff_id  INTEGER,
  signer_id   TEXT,
  lead_rep_id TEXT,
  region_id   TEXT,
  region_name TEXT,
  manager_id  TEXT,
  signed_on   DATE NOT NULL,
  checked_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pay_credits_contact ON pay_credits (contact_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_pay_credits_handoff ON pay_credits (handoff_id);
CREATE TABLE IF NOT EXISTS pay_dues (
  ref         TEXT PRIMARY KEY,
  kind        TEXT NOT NULL DEFAULT 'payment',
  payment_ref TEXT,
  invoice_id  TEXT,
  invoice_no  TEXT,
  invoice_on  DATE,
  customer    TEXT,
  contact_id  TEXT,
  paid_on     DATE NOT NULL,
  amount      NUMERIC(12,2) NOT NULL,
  status      TEXT NOT NULL DEFAULT 'check',
  why         TEXT,
  frequency   TEXT,
  ring_id     TEXT,
  ring_name   TEXT,
  ring_rep    TEXT,
  decided_by  TEXT,
  seen_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pay_dues_contact ON pay_dues (contact_id);
CREATE TABLE IF NOT EXISTS pay_snapshots (
  month       TEXT NOT NULL,
  contact_id  TEXT NOT NULL,
  name        TEXT,
  ring_id     TEXT,
  ring_name   TEXT,
  ring_rep    TEXT,
  region_id   TEXT,
  paid_up     BOOLEAN NOT NULL DEFAULT TRUE,
  why         TEXT,
  taken_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (month, contact_id)
);
CREATE TABLE IF NOT EXISTS pay_newcomers (
  contact_id  TEXT PRIMARY KEY,
  name        TEXT,
  joined_on   DATE NOT NULL,
  seen        TEXT NOT NULL DEFAULT '{}',
  marks       TEXT NOT NULL DEFAULT '{}',
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by  TEXT
);
CREATE TABLE IF NOT EXISTS pay_rings (
  ring_id     TEXT PRIMARY KEY,
  ring_name   TEXT,
  ring_rep    TEXT,
  launched_on DATE NOT NULL,
  paying      INTEGER,
  checked_on  DATE,
  set_by      TEXT
);
CREATE TABLE IF NOT EXISTS pay_upgrades (
  id          SERIAL PRIMARY KEY,
  contact_id  TEXT NOT NULL,
  name        TEXT,
  from_tier   TEXT,
  to_tier     TEXT,
  seen_on     DATE NOT NULL,
  handoff_id  INTEGER,
  mdr_id      TEXT,
  ok          BOOLEAN NOT NULL DEFAULT TRUE
);
CREATE TABLE IF NOT EXISTS pay_events (
  id          SERIAL PRIMARY KEY,
  event_date  DATE NOT NULL,
  name        TEXT NOT NULL,
  user_ids    TEXT NOT NULL DEFAULT '[]',
  asked_by    TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE handoffs ADD COLUMN IF NOT EXISTS at_risk BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE handoffs ADD COLUMN IF NOT EXISTS mdr_id TEXT;
ALTER TABLE rep_candidates ADD COLUMN IF NOT EXISTS recruiter_id TEXT;
ALTER TABLE rep_candidates ADD COLUMN IF NOT EXISTS handoff_id INTEGER;
ALTER TABLE rep_candidates ADD COLUMN IF NOT EXISTS account_id TEXT;
ALTER TABLE rep_candidates ADD COLUMN IF NOT EXISTS started_on DATE;
ALTER TABLE rep_candidates ADD COLUMN IF NOT EXISTS bonus_ok_by TEXT;
-- In Zoho their membership still says an invoice was sent, and no dues have come in yet
ALTER TABLE pay_members ADD COLUMN IF NOT EXISTS unpaid BOOLEAN DEFAULT FALSE;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS trip_type TEXT;
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS miles NUMERIC(10,1);
ALTER TABLE expenses ADD COLUMN IF NOT EXISTS trip_ok_by TEXT;
`;

/**
 * Runs the schema. Guarded by a module-level flag so a warm container
 * doesn't re-issue DDL on every invocation, and executed statement by
 * statement because some drivers reject multi-statement strings.
 */
let migrated = false;
// Changes whenever SCHEMA does, so an unchanged schema costs one query on a
// cold start instead of twenty-odd DDL statements one after another.
const SCHEMA_VERSION = require('crypto').createHash('sha1').update(SCHEMA).digest('hex').slice(0, 12);
async function migrate({ force = false } = {}) {
  if (migrated && !force) return true;
  if (!force) {
    try {
      const row = await one("SELECT value FROM settings WHERE key = 'schema_version'");
      if (row && row.value === SCHEMA_VERSION) { migrated = true; return true; }
    } catch (e) { /* no settings table yet: fall through and build everything */ }
  }
  const statements = SCHEMA.split(';').map(s => s.trim()).filter(Boolean);
  for (const stmt of statements) {
    try {
      await getPool().query(stmt);
    } catch (e) {
      // "already exists" is fine — IF NOT EXISTS races between cold starts
      if (!/already exists/i.test(e.message)) throw e;
    }
  }
  await query(
    "INSERT INTO settings (key,value) VALUES ('schema_version',$1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    [SCHEMA_VERSION]).catch(() => {});
  migrated = true;
  return true;
}

/* ─────────── queries ─────────── */
const q = {
  userByEmail: email => one('SELECT * FROM users WHERE lower(email) = lower($1) AND active = TRUE', [email]),
  userById:    id    => one('SELECT * FROM users WHERE id = $1', [id]),
  anyUserByEmail: email => one('SELECT id, active FROM users WHERE lower(email) = lower($1)', [email]),
  allReps:     ()    => query("SELECT * FROM users WHERE role = 'rep' AND active = TRUE ORDER BY name"),
  allOffice:   ()    => query("SELECT * FROM users WHERE role IN ('staff','admin') AND active = TRUE"),
  // Active accounts only. A deactivated one must disappear from the list and
  // free its Zoho contact so the person can be re-added.
  isHubOnly:   id    => one("SELECT 1 AS x FROM memberships WHERE workspace_id = 'symbiz:member-support' AND user_id = $1 AND role = 'none'", [id]),
  allUsers:    ()    => query('SELECT id,email,name,role,region,active,phone,zoho_owner_id,last_login_at,digest_email FROM users WHERE active = TRUE ORDER BY role, name'),
  everyUser:   ()    => query('SELECT id,email,name,role,region,active,phone,zoho_owner_id FROM users ORDER BY role, name'),
  hardDelete:  id    => query('DELETE FROM users WHERE id = $1', [id]),
  dropTokensFor: id  => query('DELETE FROM login_tokens WHERE user_id = $1', [id]),
  touchLogin:  id    => query('UPDATE users SET last_login_at = now() WHERE id = $1', [id]),
  /** When each person was last sent a "choose your password" link */
  lastInvites: () => query("SELECT user_id, max(created_at) AS at FROM login_tokens WHERE purpose = 'setpassword' GROUP BY user_id"),
  setDigestEmail: (id, on) => query('UPDATE users SET digest_email = $2 WHERE id = $1', [id, !!on]),
  insertUser:  u     => query(
    `INSERT INTO users (id,email,name,phone,role,region,password_hash,zoho_owner_id,email_verified)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [u.id, u.email, u.name, u.phone, u.role, u.region, u.password_hash, u.zoho_owner_id,
     u.email_verified !== false]),
  setPassword: (hash, id) => query('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, id]),
  markVerified: id => query('UPDATE users SET email_verified = TRUE WHERE id = $1', [id]),
  // Someone signing up again before confirming: keep the one row, take the new details
  updateSignup: (id, name, hash) => query('UPDATE users SET name = $1, password_hash = $2 WHERE id = $3', [name, hash, id]),
  deactivate:  id    => query('UPDATE users SET active = FALSE WHERE id = $1', [id]),

  enqueue: (userId, clientUuid, module, op, payload) => query(
    `INSERT INTO sync_queue (user_id,client_uuid,module,op,payload)
     VALUES ($1,$2,$3,$4,$5) ON CONFLICT (user_id, client_uuid) DO NOTHING
     RETURNING id`,
    [userId, clientUuid, module, op, payload]),
  byClientUuid: (userId, clientUuid) =>
    one('SELECT * FROM sync_queue WHERE user_id = $1 AND client_uuid = $2', [userId, clientUuid]),
  pending:    limit => query("SELECT * FROM sync_queue WHERE status = 'pending' ORDER BY created_at LIMIT $1", [limit]),
  pendingFor: userId => one("SELECT count(*)::int AS c FROM sync_queue WHERE user_id = $1 AND status = 'pending'", [userId]),
  markDone:   (zohoId, id) => query("UPDATE sync_queue SET status='done', zoho_id=$1, synced_at=now() WHERE id = $2", [zohoId, id]),
  markFailed: (status, err, id) => query('UPDATE sync_queue SET status=$1, attempts=attempts+1, last_error=$2 WHERE id = $3', [status, err, id]),

  audit:      (userId, action, detail, ip) => query('INSERT INTO audit (user_id,action,detail,ip) VALUES ($1,$2,$3,$4)', [userId, action, detail, ip]),
  recentAudit: limit => query('SELECT * FROM audit ORDER BY created_at DESC LIMIT $1', [limit]),
  /** How often one internet address did something lately (public forms) */
  recentAuditByIp: (ip, action, minutes) => one(
    'SELECT count(*)::int AS c FROM audit WHERE ip = $1 AND action = $2 AND created_at > $3',
    [ip || '', action, new Date(Date.now() - minutes * 60000).toISOString()]),
  /** A self-registration already waiting for this person and event */
  pendingSelfRegistration: (eventId, email) => one(
    "SELECT id FROM pending_writes WHERE kind = 'registration' AND status = 'pending' AND rep_id = 'public' AND payload->>'eventId' = $1 AND lower(payload->>'email') = lower($2)",
    [eventId, email]),
  recentAuditCount: (userId, action, minutes) => one(
    'SELECT count(*)::int AS c FROM audit WHERE user_id = $1 AND action = $2 AND created_at > $3',
    [userId, action, new Date(Date.now() - minutes * 60000).toISOString()]),
  // Wrong passwords since the last good sign-in, within the window
  failsSinceOk: async (userId, minutes) => {
    const ok = await one("SELECT max(created_at) AS at FROM audit WHERE user_id = $1 AND action = 'login.ok'", [userId]);
    const since = new Date(Math.max(Date.now() - minutes * 60000, ok && ok.at ? new Date(ok.at).getTime() : 0));
    return one("SELECT count(*)::int AS c FROM audit WHERE user_id = $1 AND action = 'login.failed' AND created_at > $2",
      [userId, since.toISOString()]);
  },

  /* ── trusted devices ── */
  addDevice: (hash, userId, label, expires) => query(
    'INSERT INTO trusted_devices (token_hash,user_id,label,expires_at) VALUES ($1,$2,$3,$4)', [hash, userId, label, expires]),
  deviceByHash: hash => one('SELECT * FROM trusted_devices WHERE token_hash = $1', [hash]),
  touchDevice: hash => query('UPDATE trusted_devices SET last_used_at = now() WHERE token_hash = $1', [hash]),
  devicesFor: userId => query(
    'SELECT token_hash,label,created_at,last_used_at,expires_at FROM trusted_devices WHERE user_id = $1 AND expires_at > now() ORDER BY created_at DESC', [userId]),
  forgetDevice: (hash, userId) => query('DELETE FROM trusted_devices WHERE token_hash = $1 AND user_id = $2', [hash, userId]),
  forgetDevicesFor: userId => query('DELETE FROM trusted_devices WHERE user_id = $1', [userId]),
  setRole: (id, role) => query('UPDATE users SET role = $1 WHERE id = $2', [role, id]),
  ringNotes: ringId => query('SELECT id, ring_id, author_id, author_name, note, handover, created_at FROM ring_notes WHERE ring_id = $1 ORDER BY created_at DESC, id DESC LIMIT 200', [ringId]),
  addRingNote: n => query('INSERT INTO ring_notes (ring_id, author_id, author_name, note, handover) VALUES ($1,$2,$3,$4,$5) RETURNING id',
    [n.ringId, n.authorId || null, n.authorName || null, n.note, !!n.handover]),
  deleteRingNote: (id, ringId) => query('DELETE FROM ring_notes WHERE id = $1 AND ring_id = $2', [id, ringId]),
  ringNoteCounts: ids => ids.length ? query(`SELECT ring_id, COUNT(*)::int AS n, MAX(created_at) AS last FROM ring_notes
    WHERE ring_id IN (${ids.map((_, i) => '$' + (i + 1)).join(',')}) GROUP BY ring_id`, ids) : Promise.resolve([]),
  setEmail: (id, email) => query('UPDATE users SET email = $1 WHERE id = $2', [email, id]),
  // An office account that is also a rep: linked to their rep record, role kept
  setZohoContact: (id, contactId) => query('UPDATE users SET zoho_owner_id = $1 WHERE id = $2', [contactId || null, id]),
  linkZoho: (id, contactId) => query("UPDATE users SET zoho_owner_id = $1, role = 'rep' WHERE id = $2", [contactId, id]),
  /* One person, two accounts (they signed up with another email): everything
     under the one being dropped moves to the one kept, then it is removed */
  mergeUserInto: async (dropId, keepId) => {
    for (const t of ['time_entries', 'expenses', 'trusted_devices', 'audit', 'sent_log']) {
      await query(`UPDATE ${t} SET user_id = $1 WHERE user_id = $2`, [keepId, dropId]);
    }
    await query('UPDATE pending_writes SET rep_id = $1 WHERE rep_id = $2', [keepId, dropId]);
    // Performance pay: one set-up per person and one statement per month, so the kept one's stand
    await query(`UPDATE pay_reps SET user_id = $1 WHERE user_id = $2 AND $1 NOT IN (SELECT user_id FROM pay_reps)`, [keepId, dropId]);
    await query('DELETE FROM pay_reps WHERE user_id = $1', [dropId]);
    await query(`UPDATE pay_statements SET user_id = $1 WHERE user_id = $2 AND month NOT IN (SELECT month FROM pay_statements WHERE user_id = $1)`, [keepId, dropId]);
    await query('UPDATE pay_rates SET user_id = $1 WHERE user_id = $2', [keepId, dropId]);
    await query(`UPDATE pay_entries SET user_id = $1 WHERE user_id = $2
      AND (proof_ref IS NULL OR item || proof_ref NOT IN (SELECT item || proof_ref FROM pay_entries WHERE user_id = $1 AND proof_ref IS NOT NULL))`, [keepId, dropId]);
    for (const [t, cols] of [['pay_regions', ['user_id']], ['pay_credits', ['signer_id', 'lead_rep_id', 'manager_id']], ['pay_upgrades', ['mdr_id']],
      ['handoffs', ['mdr_id']], ['rep_candidates', ['recruiter_id', 'account_id']]]) {
      for (const c of cols) await query(`UPDATE ${t} SET ${c} = $1 WHERE ${c} = $2`, [keepId, dropId]);
    }
    // Offline queue: unique per person and item, so skip any the kept one already has
    await query(`UPDATE sync_queue SET user_id = $1 WHERE user_id = $2
      AND client_uuid NOT IN (SELECT client_uuid FROM sync_queue WHERE user_id = $1)`, [keepId, dropId]);
    await query('DELETE FROM sync_queue WHERE user_id = $1', [dropId]);
    await query('DELETE FROM login_tokens WHERE user_id = $1', [dropId]);
    await query('DELETE FROM users WHERE id = $1', [dropId]);
  },
  /* ── managing reps ── */
  goalsFor: quarter => query('SELECT * FROM rep_goals WHERE quarter = $1', [quarter]),
  setGoal: (repId, quarter, g, by) => query(
    `INSERT INTO rep_goals (rep_id, quarter, calls, visits, new_members, set_by, updated_at) VALUES ($1,$2,$3,$4,$5,$6,now())
     ON CONFLICT (rep_id, quarter) DO UPDATE SET calls = EXCLUDED.calls, visits = EXCLUDED.visits,
       new_members = EXCLUDED.new_members, set_by = EXCLUDED.set_by, updated_at = now()`,
    [repId, quarter, g.calls, g.visits, g.newMembers, by]),
  repNotes: repId => query('SELECT * FROM rep_notes WHERE rep_id = $1 ORDER BY created_at DESC, id DESC', [repId]),
  allRepNotes: () => query('SELECT * FROM rep_notes ORDER BY created_at DESC, id DESC'),
  addRepNote: (repId, author, note, next) => query(
    'INSERT INTO rep_notes (rep_id, author, note, next_checkin) VALUES ($1,$2,$3,$4) RETURNING id', [repId, author, note, next || null]),
  deleteRepNote: (id) => query('DELETE FROM rep_notes WHERE id = $1', [id]),
  addRepMessage: (by, subject, body, recipients) => query(
    'INSERT INTO rep_messages (sent_by, subject, body, recipients) VALUES ($1,$2,$3,$4) RETURNING id', [by, subject, body, recipients]),
  recentRepMessages: () => query('SELECT * FROM rep_messages ORDER BY created_at DESC LIMIT 20'),

  /* ── summits ── */
  summitTasks: eventId => query('SELECT * FROM summit_tasks WHERE event_id = $1 ORDER BY position, id', [eventId]),
  /** Every summit task, small enough to read whole: for progress and what is late */
  summitTaskRows: () => query('SELECT event_id, title, due_offset, done, owner FROM summit_tasks ORDER BY position, id'),
  /** Where and when a planned visit is: Zoho only holds the date */
  visitPlans: () => query('SELECT * FROM visit_plans'),
  setVisitPlan: (ringId, f, by) => query(
    `INSERT INTO visit_plans (ring_id, visit_date, visit_time, location, notes, set_by, updated_at) VALUES ($1,$2,$3,$4,$5,$6, now())
     ON CONFLICT (ring_id) DO UPDATE SET visit_date = EXCLUDED.visit_date, visit_time = EXCLUDED.visit_time, location = EXCLUDED.location,
       notes = EXCLUDED.notes, set_by = EXCLUDED.set_by, updated_at = now()`,
    [ringId, f.date, f.time || null, f.location || null, f.notes || null, by || null]),
  dropVisitPlan: ringId => query('DELETE FROM visit_plans WHERE ring_id = $1', [ringId]),
  /** Booked calls and meetings, from four months back; one rep's, or everyone's */
  appointments: (repZohoId, since) => repZohoId
    ? query('SELECT * FROM rep_appointments WHERE rep_zoho_id = $1 AND appt_date >= $2 ORDER BY appt_date, id', [repZohoId, since])
    : query('SELECT * FROM rep_appointments WHERE appt_date >= $1 ORDER BY appt_date, id', [since]),
  appointment: id => one('SELECT * FROM rep_appointments WHERE id = $1', [id]),
  addAppointment: a => one(
    `INSERT INTO rep_appointments (rep_zoho_id, kind, with_kind, with_id, with_name, ring_id, appt_date, appt_time, location, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [a.repZohoId, a.kind, a.withKind || null, a.withId || null, a.withName, a.ringId || null, a.date, a.time || null, a.location || null, a.notes || null, a.by || null]),
  updateAppointment: (id, a) => one(
    `UPDATE rep_appointments SET kind = $2, with_kind = $3, with_id = $4, with_name = $5, ring_id = $6, appt_date = $7, appt_time = $8,
       location = $9, notes = $10, done_at = $11 WHERE id = $1 RETURNING *`,
    [id, a.kind, a.withKind || null, a.withId || null, a.withName, a.ringId || null, a.date, a.time || null, a.location || null, a.notes || null, a.doneAt || null]),
  dropAppointment: id => query('DELETE FROM rep_appointments WHERE id = $1', [id]),

  summitTaskCounts: () => query('SELECT event_id, count(*)::int AS total, sum(CASE WHEN done THEN 1 ELSE 0 END)::int AS done FROM summit_tasks GROUP BY event_id'),
  addSummitTask: t => query(
    `INSERT INTO summit_tasks (event_id,title,stage,due_offset,owner,owner_id,position) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [t.eventId, t.title, t.stage || null, t.dueOffset ?? null, t.owner || null, t.ownerId || null, t.position || 0]),
  /** A whole checklist in one statement: one trip to the database, not twenty */
  addSummitTasks: (eventId, list) => {
    const vals = [], params = [];
    list.forEach((t, i) => { const b = i * 6;
      vals.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6})`);
      params.push(eventId, t.title, t.stage || null, t.dueOffset ?? null, t.position || 0, t.owner || null); });
    return query(`INSERT INTO summit_tasks (event_id,title,stage,due_offset,position,owner) VALUES ${vals.join(',')}`, params);
  },
  /** Open tasks given to one person, across every summit */
  summitTasksFor: userId => query('SELECT * FROM summit_tasks WHERE owner_id = $1 AND done = FALSE ORDER BY event_id, position', [userId]),
  updateSummitTask: (id, eventId, f) => query(
    `UPDATE summit_tasks SET title = COALESCE($3,title), owner = $4, due_offset = $5, done = $6,
       done_by = CASE WHEN $6 THEN COALESCE(done_by,$7) ELSE NULL END,
       done_at = CASE WHEN $6 THEN COALESCE(done_at, now()) ELSE NULL END,
       owner_id = $8
     WHERE id = $1 AND event_id = $2`,
    [id, eventId, f.title ?? null, f.owner ?? null, f.dueOffset ?? null, !!f.done, f.doneBy || null, f.ownerId || null]),
  deleteSummitTask: (id, eventId) => query('DELETE FROM summit_tasks WHERE id = $1 AND event_id = $2', [id, eventId]),
  clearSummitTasks: eventId => query('DELETE FROM summit_tasks WHERE event_id = $1', [eventId]),
  summitLinks: eventId => query('SELECT * FROM summit_links WHERE event_id = $1 ORDER BY id', [eventId]),
  addSummitLink: (eventId, label, url, by) => query(
    'INSERT INTO summit_links (event_id,label,url,added_by) VALUES ($1,$2,$3,$4) RETURNING id', [eventId, label, url, by]),
  deleteSummitLink: (id, eventId) => query('DELETE FROM summit_links WHERE id = $1 AND event_id = $2', [id, eventId]),
  summitNotes: eventId => one('SELECT * FROM summit_notes WHERE event_id = $1', [eventId]),
  allSummitNotes: () => query('SELECT event_id, notes, updated_at FROM summit_notes'),
  saveSummitNotes: (eventId, notes, by) => query(
    `INSERT INTO summit_notes (event_id,notes,updated_by,updated_at) VALUES ($1,$2,$3,now())
     ON CONFLICT (event_id) DO UPDATE SET notes = EXCLUDED.notes, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [eventId, notes, by]),
  allGeocodes: () => query('SELECT address_key, lat, lng, source, created_at FROM geocodes'),
  saveGeocode: (key, lat, lng, source) => query(
    `INSERT INTO geocodes (address_key, lat, lng, source) VALUES ($1,$2,$3,$4)
     ON CONFLICT (address_key) DO UPDATE SET lat = EXCLUDED.lat, lng = EXCLUDED.lng, source = EXCLUDED.source, created_at = now()`,
    [key, lat, lng, source]),
  linkZoho: (id, contactId, phone, region) => query(
    'UPDATE users SET zoho_owner_id = $2, phone = COALESCE(phone, $3), region = COALESCE(region, $4) WHERE id = $1 AND zoho_owner_id IS NULL',
    [id, contactId, phone, region]),

  getSetting: key => one('SELECT value FROM settings WHERE key = $1', [key]),
  /* A scheduled email run, once per day. Netlify can start a scheduled job
     twice (a retry, a deploy at that minute); the second start finds the row
     already there and sends nothing, so nobody gets two copies. */
  claimRun: async name => {
    const key = `run:${name}:${new Date().toISOString().slice(0, 10)}`;
    const rows = await query('INSERT INTO settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO NOTHING RETURNING key',
      [key, new Date().toISOString()]);
    return rows.length > 0;
  },
  setSetting: (key, value) => query(
    'INSERT INTO settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
    [key, value]),
  /* ── hours ── */
  addTime: t => query(
    `INSERT INTO time_entries (user_id,rep_name,entry_date,hours,category,description,ring_id,status,event_id,event_name)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'Submitted',$8,$9) RETURNING id`,
    [t.userId, t.repName, t.date, t.hours, t.category, t.description, t.ringId || null, t.eventId || null, t.eventName || null]),
  timeFor: userId => query(
    'SELECT * FROM time_entries WHERE user_id = $1 ORDER BY entry_date DESC LIMIT 500', [userId]),
  // With the rep's Zoho contact, which is how the office screens pick a rep
  allTime: () => query(`SELECT t.*, u.zoho_owner_id AS rep_contact FROM time_entries t LEFT JOIN users u ON u.id = t.user_id
    ORDER BY t.entry_date DESC LIMIT 1000`),
  approveTime: (id, by) => query(
    "UPDATE time_entries SET status='Approved', approved_at=now(), approved_by=$2 WHERE id = $1", [id, by]),
  markTimeSent: () => query("UPDATE time_entries SET status='Reimbursed' WHERE status='Approved'"),
  // Only the items in a batch: anything approved after Mel was asked waits for the next one
  markTimeSentIds: ids => ids.length ? query(
    `UPDATE time_entries SET status='Reimbursed' WHERE status='Approved' AND id IN (${ids.map((_, i) => '$' + (i + 1)).join(',')})`,
    ids.map(Number)) : Promise.resolve([]),
  markExpensesSentIds: ids => ids.length ? query(
    `UPDATE expenses SET status='Reimbursed' WHERE status='Approved' AND id IN (${ids.map((_, i) => '$' + (i + 1)).join(',')})`,
    ids.map(Number)) : Promise.resolve([]),

  /* ── accounting batches awaiting the approver ── */
  addBatch: b => query(
    `INSERT INTO accounting_batches (token,period,time_ids,expense_ids,requested_by,approver)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [b.token, b.period || null, JSON.stringify(b.timeIds), JSON.stringify(b.expenseIds), b.requestedBy || null, b.approver]),
  batchById: id => one('SELECT * FROM accounting_batches WHERE id = $1', [id]),
  // The office sees the admin's note on a batch sent back, for a fortnight
  lastReturnedBatch: () => one(
    "SELECT * FROM accounting_batches WHERE status = 'returned' AND decided_at > now() - interval '14 days' ORDER BY decided_at DESC LIMIT 1"),
  batchByPeriod: period => one('SELECT * FROM accounting_batches WHERE period = $1', [period]),
  pendingBatches: () => query("SELECT * FROM accounting_batches WHERE status = 'pending' ORDER BY created_at DESC"),
  decideBatch: (id, status, by, note) => query(
    "UPDATE accounting_batches SET status = $2, decided_at = now(), decided_by = $3, note = $4 WHERE id = $1 AND status = 'pending'",
    [id, status, by || null, note || null]),
  // Asking again replaces the open request, so Mel never sees two versions
  supersedeBatches: () => query(
    "UPDATE accounting_batches SET status = 'replaced', decided_at = now() WHERE status = 'pending'"),

  /* ── expenses ── */
  addExpense: x => query(
    `INSERT INTO expenses (user_id,rep_name,entry_date,amount,category,description,ring_id,
                           receipt_name,receipt_type,receipt_data,vendor,trip_type,miles,status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'Submitted') RETURNING id`,
    [x.userId, x.repName, x.date, x.amount, x.category, x.description, x.ringId || null,
     x.receiptName || null, x.receiptType || null, x.receiptData || null, x.vendor || null, x.tripType || null, x.miles || null]),
  expensesFor: userId => query(
    `SELECT id,user_id,rep_name,entry_date,amount,category,description,ring_id,vendor,
            receipt_name,receipt_type,status,created_at,approved_by,books_bill_id,books_error,decline_note
     FROM expenses WHERE user_id = $1 ORDER BY entry_date DESC LIMIT 500`, [userId]),
  allExpenses: () => query(
    `SELECT e.id,e.user_id,e.rep_name,e.entry_date,e.amount,e.category,e.description,e.ring_id,e.vendor,
            e.receipt_name,e.receipt_type,e.status,e.created_at,e.approved_by,e.books_bill_id,e.books_error,e.decline_note,
            u.zoho_owner_id AS rep_contact
     FROM expenses e LEFT JOIN users u ON u.id = e.user_id ORDER BY e.entry_date DESC LIMIT 1000`),
  // Zoho Books. Only expenses sent to accounting after Books was connected are
  // queued, so a batch already handled by hand is never billed a second time.
  queueBills: ids => ids.length ? query(
    `UPDATE expenses SET books_queued = TRUE WHERE id IN (${ids.map((_, i) => '$' + (i + 1)).join(',')})`,
    ids.map(Number)) : Promise.resolve([]),
  billsToMake: (limit, includeFailed) => query(
    `SELECT id,user_id,rep_name,entry_date,amount,category,description,vendor,receipt_name,receipt_type,
            approved_by,books_error
     FROM expenses WHERE books_queued = TRUE AND books_bill_id IS NULL
       AND ($2::boolean OR books_error IS NULL)
     ORDER BY id LIMIT $1`, [limit, !!includeFailed]),
  // Remember the bill made for an expense so it is never made twice
  setExpenseBill: (id, billId, error) => query(
    'UPDATE expenses SET books_bill_id = COALESCE($2, books_bill_id), books_error = $3 WHERE id = $1',
    [id, billId || null, error || null]),
  // Hours become one bill per rep per week, so each entry remembers its bill
  queueTimeBills: ids => ids.length ? query(
    `UPDATE time_entries SET books_queued = TRUE WHERE id IN (${ids.map((_, i) => '$' + (i + 1)).join(',')})`,
    ids.map(Number)) : Promise.resolve([]),
  timeBillsToMake: (limit, includeFailed) => query(
    `SELECT id,user_id,rep_name,entry_date,hours,category,description,approved_by,books_error,event_name
     FROM time_entries WHERE books_queued = TRUE AND books_bill_id IS NULL
       AND ($2::boolean OR books_error IS NULL)
     ORDER BY user_id, entry_date, id LIMIT $1`, [limit, !!includeFailed]),
  setTimeBill: (ids, billId, error) => ids.length ? query(
    `UPDATE time_entries SET books_bill_id = COALESCE($1, books_bill_id), books_error = $2
     WHERE id IN (${ids.map((_, i) => '$' + (i + 3)).join(',')})`, [billId || null, error || null, ...ids.map(Number)]) : Promise.resolve([]),
  receiptFor: id => one('SELECT user_id,receipt_name,receipt_type,receipt_data FROM expenses WHERE id = $1', [id]),
  /** Sent back to the rep with a reason; they can fix it and submit again */
  declineTime: (id, by, note) => query(
    "UPDATE time_entries SET status='Declined', approved_at=now(), approved_by=$2, decline_note=$3 WHERE id = $1 AND status IN ('Submitted','Approved') RETURNING user_id, entry_date, hours, category", [id, by, note]),
  declineExpense: (id, by, note) => query(
    "UPDATE expenses SET status='Declined', approved_at=now(), approved_by=$2, decline_note=$3 WHERE id = $1 AND status IN ('Submitted','Approved') RETURNING user_id, entry_date, amount, category", [id, by, note]),
  /** The rep's own declined claim, corrected and sent again */
  resubmitTime: (id, userId, hours, description) => query(
    "UPDATE time_entries SET status='Submitted', hours=COALESCE($3,hours), description=COALESCE($4,description), approved_at=NULL, approved_by=NULL WHERE id = $1 AND user_id = $2 AND status = 'Declined' RETURNING id", [id, userId, hours, description]),
  resubmitExpense: (id, userId, amount, description) => query(
    "UPDATE expenses SET status='Submitted', amount=COALESCE($3,amount), description=COALESCE($4,description), approved_at=NULL, approved_by=NULL WHERE id = $1 AND user_id = $2 AND status = 'Declined' RETURNING id", [id, userId, amount, description]),
  approveExpense: (id, by) => query(
    "UPDATE expenses SET status='Approved', approved_at=now(), approved_by=$2 WHERE id = $1", [id, by]),
  markExpensesSent: () => query("UPDATE expenses SET status='Reimbursed' WHERE status='Approved'"),

  /* ── things a rep has asked to put into Zoho, awaiting the office ── */
  addWriteRequest: p => query(
    `INSERT INTO pending_writes (kind,payload,rep_id,rep_name,rep_zoho_id,summary)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [p.kind, JSON.stringify(p.payload), p.repId, p.repName, p.repZohoId || null, p.summary]),
  writeRequestsFor: repId => query(
    'SELECT * FROM pending_writes WHERE rep_id = $1 ORDER BY created_at DESC LIMIT 200', [repId]),
  allWriteRequests: () => query(
    "SELECT * FROM pending_writes ORDER BY (status='pending') DESC, created_at DESC LIMIT 300"),
  oneWriteRequest: id => one('SELECT * FROM pending_writes WHERE id = $1', [id]),
  /** Registrations still waiting on the office, for one event */
  pendingRegistrationsFor: eventId => query(
    "SELECT id, payload, summary, rep_name, created_at FROM pending_writes WHERE kind = 'registration' AND status = 'pending' AND payload->>'eventId' = $1",
    [String(eventId)]),
  markWriteRequest: (id, status, by, extra = {}) => query(
    `UPDATE pending_writes SET status=$2, decided_at=now(), decided_by=$3,
            zoho_id=COALESCE($4,zoho_id), error=$5, note=COALESCE($6,note)
     WHERE id = $1`,
    [id, status, by, extra.zohoId || null, extra.error || null, extra.note || null]),

  /* ── sign-in links ── */
  addLoginToken: (token, userId, expiresAt, ip, purpose) => query(
    'INSERT INTO login_tokens (token,user_id,purpose,expires_at,ip) VALUES ($1,$2,$3,$4,$5)',
    [token, userId, purpose || 'signin', expiresAt, ip || null]),
  findLoginToken: token => one('SELECT * FROM login_tokens WHERE token = $1', [token]),
  useLoginToken: token => query('UPDATE login_tokens SET used_at = now() WHERE token = $1', [token]),
  // How many links this person asked for recently, so one address cannot be
  // used to spam someone's inbox.
  // Counted per purpose: asking for a sign-in link should not use up the
  // allowance for password codes, and vice versa.
  recentTokenCount: (userId, purpose) => one(
    `SELECT count(*)::int AS c FROM login_tokens
     WHERE user_id = $1 AND created_at > now() - interval '10 minutes'
       AND ($2::text IS NULL OR purpose = $2)`,
    [userId, purpose || null]),
  // Once one code has worked, every other outstanding code of that kind dies.
  // Killing them when a NEW code was sent instead meant asking twice made the
  // first email's code fail with "already used".
  expireOtherCodes: (userId, purpose) => query(
    'UPDATE login_tokens SET used_at = now() WHERE user_id = $1 AND purpose = $2 AND used_at IS NULL',
    [userId, purpose]),
  purgeOldTokens: () => query("DELETE FROM login_tokens WHERE expires_at < now() - interval '1 day'"),

  logSend: (userId, kind, channel, subject, ok, error) => query(
    'INSERT INTO sent_log (user_id,kind,channel,subject,ok,error) VALUES ($1,$2,$3,$4,$5,$6)',
    [userId, kind, channel, subject, ok, error]),
};

async function audit(userId, action, detail, ip) {
  try { await q.audit(userId || null, action, detail ? JSON.stringify(detail) : null, ip || null); }
  catch (e) { console.error('[audit] failed:', e.message); }
}

async function setting(key, fallback) {
  try { const row = await q.getSetting(key); return row ? row.value : fallback; }
  catch { return fallback; }
}

/** Several settings in one trip to the database: { key: value or fallback }. */
async function settings(defaults) {
  const keys = Object.keys(defaults);
  const out = { ...defaults };
  try {
    const marks = keys.map((_, i) => `$${i + 1}`).join(',');
    const rows = await query(`SELECT key, value FROM settings WHERE key IN (${marks})`, keys);
    rows.forEach(r => { out[r.key] = r.value; });
  } catch { /* fallbacks */ }
  return out;
}

module.exports = { viaPooler, getPool, query, one, migrate, q, audit, setting, settings, SCHEMA, _setPoolForTests: p => { pool = p; } };
