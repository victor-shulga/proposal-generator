CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY,
  label TEXT,
  url TEXT,
  crm_company_id TEXT,
  created_ts INTEGER NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  pricing_slide INTEGER,            -- 0-based index of the pricing slide for hosted files
  hosted INTEGER NOT NULL DEFAULT 0, -- 1 = files uploaded to R2, served at /p/<id>/
  gate INTEGER                       -- 1 = one shared link, the page asks for a work email first
);

CREATE TABLE IF NOT EXISTS recipients (
  proposal_id TEXT NOT NULL,
  token TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT,                        -- lowercased; the gate form matches a visitor to this person by it
  alias_of TEXT,                     -- token of the person this row was folded into (its events count there)
  owner INTEGER,                     -- 1 = the author: shown, no alerts
  created_ts INTEGER NOT NULL,
  PRIMARY KEY (proposal_id, token)
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  proposal_id TEXT NOT NULL,
  recipient TEXT NOT NULL DEFAULT '',
  visitor TEXT NOT NULL,
  session TEXT NOT NULL,
  type TEXT NOT NULL,          -- open | slide | cta | close
  slide INTEGER,
  label TEXT,                  -- data-track name of the slide or button
  ms INTEGER NOT NULL DEFAULT 0,
  country TEXT,
  ua TEXT,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_pr ON events (proposal_id, recipient, ts);

CREATE TABLE IF NOT EXISTS alerts (
  proposal_id TEXT NOT NULL,
  recipient TEXT NOT NULL,
  kind TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS alerts_prk ON alerts (proposal_id, recipient, kind, ts);

-- added 2026-10-07; on an existing DB run: ALTER TABLE proposals ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
-- added 2026-10-07: ALTER TABLE proposals ADD COLUMN pricing_slide INTEGER; ALTER TABLE proposals ADD COLUMN hosted INTEGER NOT NULL DEFAULT 0;
-- added 2026-11-05: ALTER TABLE proposals ADD COLUMN gate INTEGER;
-- added 2026-11-06: ALTER TABLE recipients ADD COLUMN email TEXT;
-- added 2026-11-06: ALTER TABLE recipients ADD COLUMN alias_of TEXT; ALTER TABLE recipients ADD COLUMN owner INTEGER; + owner_emails below
CREATE TABLE IF NOT EXISTS owner_emails (email TEXT PRIMARY KEY);   -- the author's emails: the gate lets them in untracked
