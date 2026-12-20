"""Fase con IA: análisis de cada artículo con Gemini y cálculo de embeddings."""

import json

import numpy as np

from . import db, search
from .gemini import GeminiError, service


def apply_analysis(paper_id, info):
    figures = [f.model_dump() for f in info.figures]
    fields = {
        "title": info.title.strip(),
        "authors": ", ".join(a.strip() for a in info.authors if a.strip()),
        "year": info.year.strip(),
        "venue": info.venue.strip(),
        "doi": info.doi.strip(),
        "language": info.language.strip(),
        "keywords": ", ".join(k.strip() for k in info.keywords if k.strip()),
        "summary": info.summary.strip(),
        "problem": info.problem.strip(),
        "method": info.method.strip(),
        "results": info.results.strip(),
        "figures": json.dumps(figures, ensure_ascii=False),
    }
    with db.session() as conn:
        sets = ", ".join(f"{k}=?" for k in fields)
        conn.execute(f"UPDATE papers SET {sets}, meta_status='done', meta_error='', embed_status='pending', "
                     "updated_at=? WHERE id=?", list(fields.values()) + [db.now(), paper_id])
    return fields


def _meta_chunks(row):
    """Fragmentos extra generados a partir del análisis (resumen y figuras)."""
    chunks = []
    head = f"{row['title']}. {row['keywords']}"
    summary = "\n".join(x for x in (head, row["summary"], row["problem"], row["method"], row["results"]) if x)
    if summary.strip():
        chunks.append((None, "summary", summary))
    try:
        figures = json.loads(row["figures"] or "[]")
    except ValueError:
        figures = []
    for fig in figures:
        text = f"{fig.get('label', '')}: {fig.get('description', '')}".strip(": ")
        if text:
            chunks.append((None, "figure", text))
    return chunks


def embed_paper(paper_id, cancel=None):
    with db.session() as conn:
        row = conn.execute("SELECT * FROM papers WHERE id=?", (paper_id,)).fetchone()
        conn.execute("DELETE FROM chunks WHERE paper_id=? AND kind IN ('summary','figure')", (paper_id,))
        conn.executemany("INSERT INTO chunks(paper_id, page, kind, text) VALUES (?,?,?,?)",
                         [(paper_id, p, k, t) for p, k, t in _meta_chunks(row)])
        pending = conn.execute("SELECT id, text FROM chunks WHERE paper_id=? AND embedding IS NULL",
                               (paper_id,)).fetchall()
    if pending:
        title = row["title"] or row["filename"]
        texts = [f"{title}\n{r['text']}" for r in pending]
        vectors = service.embed(texts, "RETRIEVAL_DOCUMENT", cancel=cancel)
        with db.session() as conn:
            conn.executemany("UPDATE chunks SET embedding=? WHERE id=?",
                             [(np.asarray(v, dtype=np.float32).tobytes(), r["id"])
                              for v, r in zip(vectors, pending)])
    with db.session() as conn:
        conn.execute("UPDATE papers SET embed_status='done' WHERE id=?", (paper_id,))
    search.invalidate_cache()


def pending_papers():
    with db.session() as conn:
        rows = conn.execute(
            "SELECT id, title, filename, meta_status, embed_status FROM papers WHERE missing=0 AND "
            "(meta_status IN ('pending','error','force') OR embed_status<>'done') ORDER BY added_at").fetchall()
    return [dict(r) for r in rows]


def process_paper(paper_id, analyze=True, cancel=None):
    """Analiza (si hace falta) y calcula embeddings de un artículo."""
    with db.session() as conn:
        row = conn.execute("SELECT meta_status FROM papers WHERE id=?", (paper_id,)).fetchone()
    if row is None:
        return
    if analyze and row["meta_status"] in ("pending", "error", "force"):
        try:
            info = service.analyze_paper(paper_id, cancel=cancel)
        except GeminiError as exc:
            with db.session() as conn:
                conn.execute("UPDATE papers SET meta_status='error', meta_error=? WHERE id=?",
                             (str(exc), paper_id))
            raise
        apply_analysis(paper_id, info)
    embed_paper(paper_id, cancel=cancel)
