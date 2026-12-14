"""SQLite database initialization and helpers."""

from contextlib import contextmanager
import sqlite3
from pathlib import Path
from typing import Iterator


SCHEMA_SQL = """
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS emails (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    folder TEXT NOT NULL CHECK(folder IN ('inbox', 'outbox', 'trash')),
    previous_folder TEXT CHECK(previous_folder IN ('inbox', 'outbox') OR previous_folder IS NULL),
    direction TEXT NOT NULL CHECK(direction IN ('inbound', 'outbound')),
    message_id TEXT DEFAULT '',
    in_reply_to TEXT DEFAULT '',
    references_header TEXT DEFAULT '',
    from_addr TEXT NOT NULL,
    to_addr TEXT NOT NULL,
    cc_addr TEXT DEFAULT '',
    bcc_addr TEXT DEFAULT '',
    reply_to TEXT DEFAULT '',
    subject TEXT NOT NULL DEFAULT '(No Subject)',
    body_text TEXT DEFAULT '',
    body_html TEXT DEFAULT '',
    snippet TEXT DEFAULT '',
    is_read INTEGER NOT NULL DEFAULT 0,
    is_starred INTEGER NOT NULL DEFAULT 0,
    delivery_status TEXT NOT NULL DEFAULT 'received',
    raw_headers TEXT DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email_id INTEGER NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'application/octet-stream',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    data BLOB NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_emails_folder_created
    ON emails(folder, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_emails_unread
    ON emails(folder, is_read);
CREATE INDEX IF NOT EXISTS idx_emails_message_id
    ON emails(message_id);
CREATE INDEX IF NOT EXISTS idx_attachments_email_id
    ON attachments(email_id);
"""


def init_db(db_path: Path) -> None:
    """Create tables and indexes if they do not exist, and run safe column migrations."""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(db_path) as conn:
        conn.executescript(SCHEMA_SQL)
        cols = {row[1] for row in conn.execute("PRAGMA table_info(emails)").fetchall()}
        if "reply_to" not in cols:
            conn.execute("ALTER TABLE emails ADD COLUMN reply_to TEXT DEFAULT ''")
        conn.commit()


@contextmanager
def get_connection(db_path: Path) -> Iterator[sqlite3.Connection]:
    """Yield a SQLite connection configured with row factory and foreign keys."""
    conn = sqlite3.connect(db_path, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()
