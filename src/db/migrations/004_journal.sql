-- "We went": the family's own notes on outings they went to. Never touched by sync.
-- The title, venue and show key are copied from the event, so an entry outlives the listing and
-- can match next year's listing of the same thing.
CREATE TABLE journal (
  id          INTEGER PRIMARY KEY,
  event_id    INTEGER REFERENCES events(id),
  title       TEXT NOT NULL,
  venue_name  TEXT,
  show_key    TEXT NOT NULL,
  went_on     TEXT NOT NULL,
  kid         TEXT,
  rating      INTEGER CHECK (rating BETWEEN 1 AND 5),
  note        TEXT,
  photo_file  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE INDEX journal_show ON journal(show_key);
CREATE INDEX journal_venue ON journal(venue_name);
CREATE UNIQUE INDEX journal_event_kid ON journal(event_id, COALESCE(kid, ''));
