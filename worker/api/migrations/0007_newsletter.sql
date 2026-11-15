-- The newsletter: news from Rave Monitor for people who ask for it. It's off unless someone turns it on,
-- with an unticked box when they sign in or in Settings; nobody who signed up before it existed gets it.
-- newsletter: 1 while it's on. newsletter_at: when they turned it on (the record of their consent).
ALTER TABLE users ADD COLUMN newsletter INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN newsletter_at INTEGER;

-- A sign-in link asked for with "Send me the newsletter" ticked turns it on when the link is used.
ALTER TABLE login_links ADD COLUMN newsletter INTEGER NOT NULL DEFAULT 0;

-- Each issue (pipeline/newsletter.js). id: its file name in newsletter/, without ".md". hash: the version
-- last sent as a test; only that exact version can go to everyone. sent_at: when it went to everyone;
-- recipients: how many it went to.
CREATE TABLE newsletter_issues (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL,
  hash TEXT NOT NULL,
  tested_at INTEGER,
  sent_at INTEGER,
  recipients INTEGER NOT NULL DEFAULT 0
);

-- Who an issue has gone to while it's going out, so a send that stops part-way picks up where it
-- left off without emailing anyone twice. Cleared once the issue has gone to everyone.
CREATE TABLE newsletter_sends (
  issue TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  PRIMARY KEY (issue, user_id)
);
