import json
import logging
import sqlite3
from contextlib import contextmanager
from urllib.parse import urlparse

from app.config import DB_PATH

logger = logging.getLogger("nuload.db")

SCHEMA = """
CREATE TABLE IF NOT EXISTS clusters (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT    NOT NULL UNIQUE,
  description   TEXT    DEFAULT '',
  config_json   TEXT    NOT NULL,
  deleted       INTEGER DEFAULT 0,
  created_at    TEXT    DEFAULT (datetime('now')),
  updated_at    TEXT    DEFAULT (datetime('now'))
);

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

CREATE TABLE IF NOT EXISTS cluster_health (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  cluster_id    INTEGER NOT NULL,
  result_json   TEXT    NOT NULL,
  checked_at    TEXT    DEFAULT (datetime('now')),
  UNIQUE(cluster_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  token         TEXT    PRIMARY KEY,
  username      TEXT    NOT NULL,
  created_at    REAL    NOT NULL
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
  "ALTER TABLE test_profiles ADD COLUMN cluster_id INTEGER",
  "ALTER TABLE workflows ADD COLUMN cluster_id INTEGER",
  "ALTER TABLE runs ADD COLUMN paused_at TEXT",
  "ALTER TABLE runs ADD COLUMN elapsed_at_pause REAL DEFAULT 0",
]


def _auto_migrate_clusters(conn):
  """Create Cluster rows from existing profile endpoint/credential data.

  Groups profiles by unique (sorted endpoints, access_key) tuple,
  creates one cluster per group, then sets cluster_id on each profile.
  Runs only once -- skips profiles that already have a cluster_id.
  """
  rows = conn.execute(
    "SELECT id, config_json, cluster_id FROM test_profiles "
    "WHERE COALESCE(deleted, 0) = 0"
  ).fetchall()

  unmigrated = []
  for row in rows:
    if row["cluster_id"]:
      continue
    try:
      cfg = json.loads(row["config_json"])
    except (json.JSONDecodeError, TypeError):
      continue
    endpoints = cfg.get("endpoints", [])
    if not endpoints:
      continue
    unmigrated.append((row["id"], cfg))

  if not unmigrated:
    return

  groups: dict[tuple, list] = {}
  for profile_id, cfg in unmigrated:
    key = (
      tuple(sorted(cfg.get("endpoints", []))),
      cfg.get("access_key", ""),
    )
    groups.setdefault(key, []).append((profile_id, cfg))

  created = 0
  for (endpoints_tuple, _access_key), members in groups.items():
    first_cfg = members[0][1]
    first_ep = endpoints_tuple[0] if endpoints_tuple else "unknown"
    try:
      host = urlparse(first_ep).hostname or first_ep
    except Exception:
      host = first_ep

    existing = conn.execute(
      "SELECT id FROM clusters WHERE name = ?",
      (f"Auto: {host}",),
    ).fetchone()
    if existing:
      base = f"Auto: {host}"
      suffix = 2
      while conn.execute(
        "SELECT id FROM clusters WHERE name = ?",
        (f"{base} ({suffix})",),
      ).fetchone():
        suffix += 1
      name = f"{base} ({suffix})"
    else:
      name = f"Auto: {host}"

    cluster_cfg = {
      "endpoints": list(endpoints_tuple),
      "access_key": first_cfg.get("access_key", ""),
      "secret_key": first_cfg.get("secret_key", ""),
      "use_ssl": first_cfg.get("use_ssl", True),
      "cluster_ips": first_cfg.get("cluster_ips", []),
      "pc_user": "admin",
      "pc_password": "",
      "ssh_user": "nutanix",
      "ssh_password": "",
    }

    cursor = conn.execute(
      "INSERT INTO clusters (name, description, config_json) "
      "VALUES (?, ?, ?)",
      (name, "Auto-migrated from profile data",
       json.dumps(cluster_cfg)),
    )
    cluster_id = cursor.lastrowid
    created += 1

    for profile_id, _ in members:
      conn.execute(
        "UPDATE test_profiles SET cluster_id = ? WHERE id = ?",
        (cluster_id, profile_id),
      )

  if created:
    logger.info(
      f"Auto-migration: created {created} cluster(s) from "
      f"{len(unmigrated)} profile(s)"
    )


def init_db():
  """Create tables and apply migrations."""
  with get_db() as conn:
    conn.executescript(SCHEMA)
    for stmt in _MIGRATIONS:
      try:
        conn.execute(stmt)
      except sqlite3.OperationalError:
        pass
    _auto_migrate_clusters(conn)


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
