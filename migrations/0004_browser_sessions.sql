CREATE TABLE browser_sessions (
  digest TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  issuer TEXT NOT NULL,
  client_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  FOREIGN KEY (issuer, client_id, subject)
    REFERENCES oauth_enrollments(issuer, client_id, subject) ON DELETE CASCADE
);
CREATE INDEX browser_sessions_enrolment ON browser_sessions(issuer, client_id, subject);
