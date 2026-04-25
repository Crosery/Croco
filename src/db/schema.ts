export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS instances (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL,
  cwd             TEXT NOT NULL,
  model           TEXT NOT NULL,
  pid             INTEGER,
  status          TEXT NOT NULL CHECK (status IN ('active', 'dead', 'superseded')),
  created_at      INTEGER NOT NULL,
  last_active_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_instances_status ON instances(status);
CREATE INDEX IF NOT EXISTS idx_instances_last_active ON instances(last_active_at);

CREATE TABLE IF NOT EXISTS locks (
  instance_id   TEXT PRIMARY KEY,
  client_id     TEXT NOT NULL,
  acquired_at   INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  FOREIGN KEY (instance_id) REFERENCES instances(id)
);

CREATE INDEX IF NOT EXISTS idx_locks_expires_at ON locks(expires_at);

CREATE TABLE IF NOT EXISTS subscriptions (
  client_id     TEXT NOT NULL,
  instance_id   TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('stream', 'metric', 'both')),
  PRIMARY KEY (client_id, instance_id)
);

CREATE TABLE IF NOT EXISTS metric_cache (
  instance_id   TEXT NOT NULL,
  key           TEXT NOT NULL,
  value         TEXT NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (instance_id, key)
);
`;
