"""Base de datos SQLite: artículos, texto por página, fragmentos, listas.

SQLite escribe de forma transaccional, así que un error a mitad de un
análisis ya no puede dejar la biblioteca en blanco (como pasaba con data.json).
"""

import json
import re
import sqlite3
import threading
import unicodedata
from contextlib import contextmanager
from datetime import datetime, timezone

from . import config

_init_lock = threading.Lock()
_initialized = set()
FTS_OK = True

PAPER_TEXT_FIELDS = ["title", "authors", "year", "venue", "doi", "keywords", "summary",
                     "problem", "method", "results", "figures", "user_notes"]

SCHEMA = """
CREATE TABLE IF NOT EXISTS roots(
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    added_at TEXT
);
CREATE TABLE IF NOT EXISTS papers(
    id INTEGER PRIMARY KEY,
    root_id INTEGER,
    sha256 TEXT UNIQUE,
    path TEXT,
    filename TEXT,
    size INTEGER,
    mtime REAL,
    title TEXT DEFAULT '',
    authors TEXT DEFAULT '',
    year TEXT DEFAULT '',
    venue TEXT DEFAULT '',
    doi TEXT DEFAULT '',
    keywords TEXT DEFAULT '',
    summary TEXT DEFAULT '',
    problem TEXT DEFAULT '',
    method TEXT DEFAULT '',
    results TEXT DEFAULT '',
    figures TEXT DEFAULT '',
    language TEXT DEFAULT '',
    user_notes TEXT DEFAULT '',
    n_pages INTEGER DEFAULT 0,
    has_text INTEGER DEFAULT 0,
    meta_status TEXT DEFAULT 'pending',
    meta_error TEXT DEFAULT '',
    embed_status TEXT DEFAULT 'pending',
    missing INTEGER DEFAULT 0,
    file_uri TEXT,
    file_name TEXT,
    file_expires TEXT,
    added_at TEXT,
    updated_at TEXT
);
CREATE INDEX IF NOT EXISTS papers_path ON papers(path);
CREATE INDEX IF NOT EXISTS papers_root ON papers(root_id);

CREATE TABLE IF NOT EXISTS pages(
    id INTEGER PRIMARY KEY,
    paper_id INTEGER NOT NULL,
    page INTEGER NOT NULL,
    text TEXT
);
CREATE INDEX IF NOT EXISTS pages_paper ON pages(paper_id);

CREATE TABLE IF NOT EXISTS chunks(
    id INTEGER PRIMARY KEY,
    paper_id INTEGER NOT NULL,
    page INTEGER,
    kind TEXT,
    text TEXT,
    embedding BLOB
);
CREATE INDEX IF NOT EXISTS chunks_paper ON chunks(paper_id);

CREATE TABLE IF NOT EXISTS lists(
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    color TEXT DEFAULT '#5b8def',
    description TEXT DEFAULT '',
    created_at TEXT
);
CREATE TABLE IF NOT EXISTS list_papers(
    list_id INTEGER NOT NULL,
    paper_id INTEGER NOT NULL,
    added_at TEXT,
    PRIMARY KEY(list_id, paper_id)
);

CREATE TABLE IF NOT EXISTS snippets(
    id INTEGER PRIMARY KEY,
    title TEXT DEFAULT '',
    kind TEXT DEFAULT '',
    tags TEXT DEFAULT '',
    content TEXT DEFAULT '',
    note TEXT DEFAULT '',
    paper_id INTEGER,
    chat_id TEXT,
    message_id TEXT,
    created_at TEXT,
    updated_at TEXT
);

CREATE TABLE IF NOT EXISTS process_log(
    id INTEGER PRIMARY KEY,
    paper_id INTEGER,
    ts TEXT,
    step TEXT,
    ok INTEGER,
    kind TEXT DEFAULT '',
    message TEXT DEFAULT '',
    detail TEXT DEFAULT '',
    duration REAL
);
CREATE INDEX IF NOT EXISTS process_log_paper ON process_log(paper_id);

CREATE TABLE IF NOT EXISTS chats_index(
    chat_id TEXT PRIMARY KEY,
    paper_id INTEGER,
    title TEXT,
    n_messages INTEGER,
    updated_at TEXT
);
"""

FTS_SCHEMA = """
CREATE VIRTUAL TABLE IF NOT EXISTS papers_fts USING fts5(
    title, authors, keywords, summary, problem, method, results, figures, filename, venue,
    content='papers', content_rowid='id', tokenize='{tok}');
CREATE TRIGGER IF NOT EXISTS papers_ai AFTER INSERT ON papers BEGIN
    INSERT INTO papers_fts(rowid, title, authors, keywords, summary, problem, method, results, figures, filename, venue)
    VALUES (new.id, new.title, new.authors, new.keywords, new.summary, new.problem, new.method, new.results, new.figures, new.filename, new.venue);
END;
CREATE TRIGGER IF NOT EXISTS papers_ad AFTER DELETE ON papers BEGIN
    INSERT INTO papers_fts(papers_fts, rowid, title, authors, keywords, summary, problem, method, results, figures, filename, venue)
    VALUES ('delete', old.id, old.title, old.authors, old.keywords, old.summary, old.problem, old.method, old.results, old.figures, old.filename, old.venue);
END;
CREATE TRIGGER IF NOT EXISTS papers_au AFTER UPDATE OF title, authors, keywords, summary, problem, method, results, figures, filename, venue ON papers BEGIN
    INSERT INTO papers_fts(papers_fts, rowid, title, authors, keywords, summary, problem, method, results, figures, filename, venue)
    VALUES ('delete', old.id, old.title, old.authors, old.keywords, old.summary, old.problem, old.method, old.results, old.figures, old.filename, old.venue);
    INSERT INTO papers_fts(rowid, title, authors, keywords, summary, problem, method, results, figures, filename, venue)
    VALUES (new.id, new.title, new.authors, new.keywords, new.summary, new.problem, new.method, new.results, new.figures, new.filename, new.venue);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS pages_fts USING fts5(
    text, content='pages', content_rowid='id', tokenize='{tok}');
CREATE TRIGGER IF NOT EXISTS pages_ai AFTER INSERT ON pages BEGIN
    INSERT INTO pages_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS pages_ad AFTER DELETE ON pages BEGIN
    INSERT INTO pages_fts(pages_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS snippets_fts USING fts5(
    title, kind, tags, content, note, content='snippets', content_rowid='id', tokenize='{tok}');
CREATE TRIGGER IF NOT EXISTS snippets_ai AFTER INSERT ON snippets BEGIN
    INSERT INTO snippets_fts(rowid, title, kind, tags, content, note)
    VALUES (new.id, new.title, new.kind, new.tags, new.content, new.note);
END;
CREATE TRIGGER IF NOT EXISTS snippets_ad AFTER DELETE ON snippets BEGIN
    INSERT INTO snippets_fts(snippets_fts, rowid, title, kind, tags, content, note)
    VALUES ('delete', old.id, old.title, old.kind, old.tags, old.content, old.note);
END;
CREATE TRIGGER IF NOT EXISTS snippets_au AFTER UPDATE ON snippets BEGIN
    INSERT INTO snippets_fts(snippets_fts, rowid, title, kind, tags, content, note)
    VALUES ('delete', old.id, old.title, old.kind, old.tags, old.content, old.note);
    INSERT INTO snippets_fts(rowid, title, kind, tags, content, note)
    VALUES (new.id, new.title, new.kind, new.tags, new.content, new.note);
END;
"""


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def nfc(text):
    return unicodedata.normalize("NFC", text or "")


# Columnas añadidas en versiones posteriores (las bases de datos antiguas se actualizan solas).
MIGRATIONS = {
    "papers": [
        ("error_kind", "TEXT DEFAULT ''"),
        ("error_step", "TEXT DEFAULT ''"),
        ("error_detail", "TEXT DEFAULT ''"),
        ("error_at", "TEXT"),
        ("fail_count", "INTEGER DEFAULT 0"),
        ("analyzed_at", "TEXT"),
        ("analysis_model", "TEXT DEFAULT ''"),
        ("analysis_tokens", "INTEGER DEFAULT 0"),
    ],
}

# Estado de un artículo a partir de sus columnas (usado en filtros y contadores).
STATUS_SQL = {
    "error": "({a}.meta_status='error' OR {a}.embed_status='error')",
    "analyzed": "({a}.meta_status IN ('done','legacy') AND {a}.embed_status='done')",
    "pending": "(NOT ({a}.meta_status='error' OR {a}.embed_status='error') AND "
               "NOT ({a}.meta_status IN ('done','legacy') AND {a}.embed_status='done'))",
    "legacy": "({a}.meta_status='legacy')",
}


def status_sql(status, alias="p"):
    return STATUS_SQL[status].replace("{a}", alias)


# Mensajes de error de la versión 2.0 (antes de guardar la causa) -> categoría.
_OLD_MESSAGES = [("clave", "auth"), ("límite de uso", "rate_limit"), ("no encontrado", "model"),
                 ("saturados", "server"), ("conexión", "network"), ("no se encuentra el pdf", "pdf"),
                 ("no se pudo leer el pdf", "pdf"), ("no pudo procesar el pdf", "pdf"),
                 ("no se pudo interpretar", "parse")]


def _migrate(conn):
    for table, columns in MIGRATIONS.items():
        existing = {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}
        for name, decl in columns:
            if name not in existing:
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {decl}")
    for row in conn.execute("SELECT id, meta_error FROM papers WHERE meta_status='error' AND "
                            "COALESCE(error_kind,'')=''").fetchall():
        text = (row["meta_error"] or "").lower()
        kind = next((k for needle, k in _OLD_MESSAGES if needle in text), "unknown")
        conn.execute("UPDATE papers SET error_kind=?, error_step='analysis', fail_count=1, error_detail=? WHERE id=?",
                     (kind, json.dumps({"kind": kind, "message": row["meta_error"], "raw": row["meta_error"],
                                        "note": "Error registrado por la versión anterior de la app"},
                                       ensure_ascii=False), row["id"]))


def _init(conn, path):
    global FTS_OK
    conn.executescript(SCHEMA)
    _migrate(conn)
    try:
        conn.executescript(FTS_SCHEMA.replace("{tok}", "unicode61 remove_diacritics 2"))
    except sqlite3.OperationalError:
        try:
            conn.executescript(FTS_SCHEMA.replace("{tok}", "unicode61"))
        except sqlite3.OperationalError:
            FTS_OK = False
    conn.commit()
    _initialized.add(path)


def connect():
    path = config.db_path()
    conn = sqlite3.connect(path, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=30000")
    conn.execute("PRAGMA foreign_keys=OFF")
    if path not in _initialized:
        with _init_lock:
            if path not in _initialized:
                _init(conn, path)
    return conn


@contextmanager
def session():
    conn = connect()
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def row_to_dict(row):
    return dict(row) if row is not None else None


# ---------------------------------------------------------------------------
# Consultas FTS seguras: el texto del usuario nunca se pasa crudo a MATCH.
# ---------------------------------------------------------------------------

_WORD = re.compile(r"\w+", re.UNICODE)


def fts_query(text, prefix=True, any_term=False):
    """Convierte texto libre en una consulta FTS5 válida.

    Las frases entre comillas se buscan literalmente; el resto de palabras
    se buscan como prefijo (espín → espín, espines...).
    """
    text = nfc(text)
    parts = []
    for phrase in re.findall(r'"([^"]+)"', text):
        words = _WORD.findall(phrase)
        if words:
            parts.append('"' + " ".join(words) + '"')
    rest = re.sub(r'"[^"]*"', " ", text)
    for word in _WORD.findall(rest):
        parts.append('"' + word + '"' + ("*" if prefix and len(word) > 2 else ""))
    if not parts:
        return None
    return (" OR " if any_term else " ").join(parts)


def paper_public(row, light=False):
    """Diccionario de un artículo para la interfaz."""
    d = dict(row)
    d.pop("file_uri", None)
    d.pop("file_name", None)
    d.pop("file_expires", None)
    try:
        d["error_detail"] = json.loads(d.get("error_detail") or "{}")
    except ValueError:
        d["error_detail"] = {}
    try:
        d["figures"] = json.loads(d.get("figures") or "[]")
    except ValueError:
        d["figures"] = []
    if light:
        for key in ("problem", "method", "results", "figures", "user_notes"):
            d.pop(key, None)
    return d


def delete_paper(conn, paper_id):
    """Borra un artículo de la base de datos (nunca toca el PDF)."""
    for table in ("pages", "chunks", "list_papers", "process_log"):
        conn.execute(f"DELETE FROM {table} WHERE paper_id=?", (paper_id,))
    conn.execute("DELETE FROM papers WHERE id=?", (paper_id,))
