export const oidcSchema = `
  CREATE TABLE oidc_links (
    issuer TEXT NOT NULL,
    client_id TEXT NOT NULL,
    external_subject TEXT NOT NULL,
    subject_id TEXT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
    linked_at INTEGER NOT NULL,
    PRIMARY KEY (issuer, client_id, external_subject),
    UNIQUE (subject_id, issuer, client_id)
  ) WITHOUT ROWID, STRICT;
`
