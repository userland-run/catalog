-- Import factory metadata (spec §11.1). Large content (sources, artifacts, logs,
-- reports) lives in R2; rows hold keys and state only. D1 is working state: the
-- signed catalog index, not this database, is authoritative for installation.

CREATE TABLE imports (
  id              TEXT PRIMARY KEY,              -- first 16 hex of request_key
  request_key     TEXT NOT NULL UNIQUE,          -- sha256(normalized source + targets + policy revision)
  source          TEXT NOT NULL,                 -- normalized reference as requested (mutable ref)
  actor           TEXT NOT NULL,
  policy_version  TEXT NOT NULL,
  options_json    TEXT NOT NULL,                 -- operator options (bin, targets, tests…)
  status          TEXT NOT NULL,
  generation      INTEGER NOT NULL DEFAULT 1,    -- bumped on retry; fences older attempts
  name            TEXT,
  version         TEXT,
  resolved_lock_key TEXT,                        -- R2 key of the resolved inputs
  report_key      TEXT,
  pr_url          TEXT,
  failure_class   TEXT,
  failure_detail  TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX imports_by_status ON imports(status, updated_at);
CREATE INDEX imports_by_actor ON imports(actor, created_at);

CREATE TABLE attempts (
  id              TEXT PRIMARY KEY,              -- <import>-<tag>-g<generation>
  import_id       TEXT NOT NULL REFERENCES imports(id),
  kind            TEXT NOT NULL,                 -- build | reference | qualify
  target          TEXT,
  strategy        TEXT,
  build_key       TEXT,
  status          TEXT NOT NULL,                 -- scheduled | running | built | failed | timed_out | canceled
  fencing         INTEGER NOT NULL,              -- = imports.generation at scheduling time
  lease_expires_at TEXT,                         -- a running attempt past this is reconciled as lost
  artifact_sha256 TEXT,
  log_key         TEXT,
  result_key      TEXT,
  failure_class   TEXT,
  failure_detail  TEXT,
  retryable       INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE INDEX attempts_by_import ON attempts(import_id);
CREATE INDEX attempts_running ON attempts(status, lease_expires_at);

CREATE TABLE qualifications (
  id                TEXT PRIMARY KEY,
  attempt_id        TEXT NOT NULL REFERENCES attempts(id),
  qualification_key TEXT NOT NULL UNIQUE,        -- artifact + runtime + tests + policy + harness
  artifact_sha256   TEXT NOT NULL,
  runtime_digest    TEXT NOT NULL,
  verdict           TEXT NOT NULL,
  report_key        TEXT NOT NULL,
  created_at        TEXT NOT NULL
);

-- Admission budget: one row per actor per UTC day, plus the '*' global row.
CREATE TABLE quota (
  actor   TEXT NOT NULL,
  day     TEXT NOT NULL,
  imports INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (actor, day)
);

CREATE TABLE audit_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         TEXT NOT NULL,
  actor      TEXT NOT NULL,
  import_id  TEXT,
  event      TEXT NOT NULL,
  detail     TEXT
);
CREATE INDEX audit_by_import ON audit_events(import_id, id);
