-- Email list from the free field guides at /guides. One row per address; signing up again
-- adds guides and re-subscribes. consent_version names the exact consent wording agreed to
-- (CONSENT_VERSION in src/guides.js). confirmed_at is set the first time a link from the
-- delivery email is used, which proves the address is real. unsubscribed_at is set by hand
-- (or by a mailing tool sync) when someone opts out. Numbered 0008 because open PR #15
-- uses 0006 and 0007; Wrangler applies whatever has not run yet, in name order.
CREATE TABLE IF NOT EXISTS guide_signups (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  guides TEXT NOT NULL,
  source TEXT NOT NULL,
  tags TEXT NOT NULL,
  consent_version TEXT NOT NULL,
  consented_at TEXT NOT NULL,
  confirmed_at TEXT,
  unsubscribed_at TEXT,
  first_requested_at TEXT NOT NULL,
  last_requested_at TEXT NOT NULL,
  request_count INTEGER NOT NULL DEFAULT 1,
  download_count INTEGER NOT NULL DEFAULT 0,
  last_download_at TEXT,
  user_agent TEXT,
  country TEXT
);
CREATE INDEX IF NOT EXISTS guide_signups_first ON guide_signups(first_requested_at);

-- Sign-up attempts for rate limiting, kept one day. IPs are stored only as a keyed hash.
CREATE TABLE IF NOT EXISTS guide_requests (
  ip_hash TEXT NOT NULL,
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS guide_requests_time ON guide_requests(created_at);
