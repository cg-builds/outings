-- Geocoding cache. One row per query text; misses are kept too so they are not asked again soon.
CREATE TABLE places (
  query         TEXT PRIMARY KEY,
  status        TEXT NOT NULL CHECK (status IN ('ok', 'not_found')),
  lat           REAL,
  lng           REAL,
  display_name  TEXT,
  provider      TEXT NOT NULL,
  looked_up_at  TEXT NOT NULL
);
