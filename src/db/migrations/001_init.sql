-- Outings schema v1. See docs/SCHEMA.md for field rules.
-- Null always means "the source didn't say".

CREATE TABLE sources (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  adapter             TEXT NOT NULL,
  url                 TEXT NOT NULL,
  enabled             INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  default_venue_name  TEXT,
  default_address     TEXT,
  default_town        TEXT,
  config_json         TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE TABLE events (
  id                     INTEGER PRIMARY KEY,
  source_id              TEXT NOT NULL REFERENCES sources(id),
  source_event_key       TEXT NOT NULL,
  series_key             TEXT,
  dedup_group_id         INTEGER,

  title                  TEXT NOT NULL,
  description            TEXT,
  image_url              TEXT,
  categories             TEXT NOT NULL DEFAULT '[]',

  starts_at              TEXT NOT NULL,
  ends_at                TEXT,
  all_day                INTEGER CHECK (all_day IN (0, 1)),
  timezone               TEXT,
  recurrence_rule        TEXT,
  status                 TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'cancelled')),

  venue_name             TEXT,
  address                TEXT,
  town                   TEXT,
  lat                    REAL,
  lng                    REAL,

  cost_type              TEXT CHECK (cost_type IN ('free', 'amount', 'with_admission')),
  cost_amount_cents      INTEGER,
  cost_text              TEXT,

  age_min_months         INTEGER,
  age_max_months         INTEGER,
  age_text               TEXT,

  registration           TEXT CHECK (registration IN ('none', 'recommended', 'required')),
  registration_opens_at  TEXT,
  registration_url       TEXT,

  indoor_outdoor         TEXT CHECK (indoor_outdoor IN ('indoor', 'outdoor', 'both')),
  stroller_ok            INTEGER CHECK (stroller_ok IN (0, 1)),
  restrooms              INTEGER CHECK (restrooms IN (0, 1)),
  caregiver_must_stay    INTEGER CHECK (caregiver_must_stay IN (0, 1)),
  duration_minutes       INTEGER,

  source_url             TEXT,
  extraction_method      TEXT NOT NULL CHECK (extraction_method IN ('feed', 'html', 'llm')),
  content_hash           TEXT NOT NULL,
  first_seen             TEXT NOT NULL,
  last_seen              TEXT NOT NULL,

  UNIQUE (source_id, source_event_key)
);

CREATE INDEX events_starts_at ON events (starts_at);
CREATE INDEX events_source_last_seen ON events (source_id, last_seen);

CREATE TABLE runs (
  id           INTEGER PRIMARY KEY,
  started_at   TEXT NOT NULL,
  finished_at  TEXT,
  trigger      TEXT NOT NULL CHECK (trigger IN ('manual', 'scheduled', 'catch-up')),
  status       TEXT CHECK (status IN ('ok', 'partial', 'failed')),
  error        TEXT
);

CREATE TABLE source_runs (
  id              INTEGER PRIMARY KEY,
  run_id          INTEGER NOT NULL REFERENCES runs(id),
  source_id       TEXT NOT NULL,
  started_at      TEXT NOT NULL,
  finished_at     TEXT,
  status          TEXT CHECK (status IN ('ok', 'warning', 'failed')),
  http_status     INTEGER,
  events_found    INTEGER,
  events_new      INTEGER,
  events_updated  INTEGER,
  events_gone     INTEGER,
  events_invalid  INTEGER,
  duration_ms     INTEGER,
  message         TEXT
);

CREATE INDEX source_runs_source ON source_runs (source_id, id);
