import sqlite3
from contextlib import contextmanager

from app.config import DB_PATH

SCHEMA = """
CREATE TABLE IF NOT EXISTS test_profiles (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT    NOT NULL UNIQUE,
  description   TEXT    DEFAULT '',
  config_json   TEXT    NOT NULL,
  created_at    TEXT    DEFAULT (datetime('now')),
  updated_at    TEXT    DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS agents (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  host          TEXT    NOT NULL,
  port          INTEGER NOT NULL DEFAULT 9100,
  label         TEXT    DEFAULT '',
  status        TEXT    NOT NULL DEFAULT 'unknown',
  last_seen     TEXT,
  created_at    TEXT    DEFAULT (datetime('now')),
  UNIQUE(host, port)
);

CREATE TABLE IF NOT EXISTS runs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id    INTEGER NOT NULL REFERENCES test_profiles(id),
  agent_id      INTEGER NOT NULL REFERENCES agents(id),
  status        TEXT    NOT NULL DEFAULT 'pending',
  started_at    TEXT,
  stopped_at    TEXT,
  error_message TEXT,
  last_report   TEXT,
  created_at    TEXT    DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS workflows (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT    NOT NULL,
  description   TEXT    DEFAULT '',
  steps_json    TEXT    NOT NULL DEFAULT '[]',
  status        TEXT    NOT NULL DEFAULT 'draft',
  last_result   TEXT,
  created_at    TEXT    DEFAULT (datetime('now')),
  updated_at    TEXT    DEFAULT (datetime('now'))
);
"""


_MIGRATIONS = [
  "ALTER TABLE runs ADD COLUMN duration_secs INTEGER DEFAULT 3600",
  "ALTER TABLE runs ADD COLUMN agent_ids TEXT DEFAULT ''",
  "ALTER TABLE runs ADD COLUMN final_report TEXT",
  (
    "UPDATE runs SET final_report = last_report "
    "WHERE status IN ('completed','stopped','failed') "
    "AND final_report IS NULL "
    "AND last_report IS NOT NULL "
    "AND last_report != '{}' "
    "AND json_extract(last_report, '$.elapsed_secs') > 0"
  ),
  "ALTER TABLE agents ADD COLUMN group_name TEXT DEFAULT ''",
  "ALTER TABLE test_profiles ADD COLUMN agent_ids TEXT DEFAULT ''",
  "ALTER TABLE test_profiles ADD COLUMN deleted INTEGER DEFAULT 0",
]


def init_db():
  """Create tables and apply migrations."""
  with get_db() as conn:
    conn.executescript(SCHEMA)
    for stmt in _MIGRATIONS:
      try:
        conn.execute(stmt)
      except sqlite3.OperationalError:
        pass


@contextmanager
def get_db():
  """Yield a sqlite3 connection with row_factory set to Row."""
  conn = sqlite3.connect(str(DB_PATH))
  conn.row_factory = sqlite3.Row
  conn.execute("PRAGMA journal_mode=WAL")
  conn.execute("PRAGMA foreign_keys=ON")
  try:
    yield conn
    conn.commit()
  except Exception:
    conn.rollback()
    raise
  finally:
    conn.close()
