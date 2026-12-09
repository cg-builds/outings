-- The family's own marks on events. Kept apart from source data, which sync rewrites.
CREATE TABLE plans (
  event_id    INTEGER PRIMARY KEY REFERENCES events(id),
  going       INTEGER NOT NULL CHECK (going IN (0, 1)),
  updated_at  TEXT NOT NULL
);
