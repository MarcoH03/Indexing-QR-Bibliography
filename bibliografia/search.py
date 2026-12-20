"""Búsquedas: rápida (metadatos), texto completo y por contenido (semántica)."""

import json
import threading

import numpy as np

from . import db

_cache_lock = threading.Lock()
_cache = {"valid": False}

LIGHT_COLS = ("id, root_id, path, filename, title, authors, year, venue, doi, keywords, summary, "
              "n_pages, has_text, meta_status, meta_error, embed_status, missing, added_at, updated_at, "
              "error_kind, error_step, fail_count")


def invalidate_cache():
    with _cache_lock:
        _cache["valid"] = False


def _filters_sql(filters, alias="p"):
    where, params = [f"{alias}.missing=0"], []
    filters = filters or {}
    if filters.get("root_id"):
        where.append(f"{alias}.root_id=?")
        params.append(int(filters["root_id"]))
    if filters.get("list_id"):
        where.append(f"{alias}.id IN (SELECT paper_id FROM list_papers WHERE list_id=?)")
        params.append(int(filters["list_id"]))
    if filters.get("status") in db.STATUS_SQL:
        where.append(db.status_sql(filters["status"], alias))
    if filters.get("include_missing"):
        where[0] = "1=1"
    return " AND ".join(where), params


def status_counts(filters=None):
    """Número de artículos en cada estado (para los filtros de la biblioteca)."""
    base = dict(filters or {})
    base.pop("status", None)
    where, params = _filters_sql(base)
    cols = ", ".join(f"SUM(CASE WHEN {db.status_sql(k)} THEN 1 ELSE 0 END) AS {k}" for k in db.STATUS_SQL)
    with db.session() as conn:
        row = conn.execute(f"SELECT COUNT(*) AS total, {cols} FROM papers p WHERE {where}", params).fetchone()
    return {k: (row[k] or 0) for k in row.keys()}


def list_papers(filters=None, sort="added"):
    where, params = _filters_sql(filters)
    order = {
        "added": "p.added_at DESC",
        "title": "p.title COLLATE NOCASE",
        "year": "p.year DESC, p.title COLLATE NOCASE",
        "authors": "p.authors COLLATE NOCASE",
    }.get(sort, "p.added_at DESC")
    cols = ", ".join("p." + c.strip() for c in LIGHT_COLS.split(","))
    with db.session() as conn:
        rows = conn.execute(f"SELECT {cols} FROM papers p WHERE {where} ORDER BY {order}", params).fetchall()
    return [dict(r) for r in rows]


def quick_search(query, filters=None, limit=100):
    """Título, autores, palabras clave, resumen, figuras, nombre del archivo."""
    where, params = _filters_sql(filters)
    cols = ", ".join("p." + c.strip() for c in LIGHT_COLS.split(","))
    with db.session() as conn:
        rows = []
        if db.FTS_OK:
            for any_term in (False, True):
                q = db.fts_query(query, any_term=any_term)
                if not q:
                    return []
                rows = conn.execute(
                    f"SELECT {cols}, bm25(papers_fts, 10.0, 5.0, 6.0, 2.0, 1.5, 1.0, 2.0, 2.0, 4.0, 1.0) AS rank "
                    f"FROM papers_fts JOIN papers p ON p.id = papers_fts.rowid "
                    f"WHERE papers_fts MATCH ? AND {where} ORDER BY rank LIMIT ?",
                    [q] + params + [limit]).fetchall()
                if rows:
                    break
        if not rows:
            like = f"%{query.strip()}%"
            rows = conn.execute(
                f"SELECT {cols} FROM papers p WHERE {where} AND (p.title LIKE ? OR p.authors LIKE ? OR "
                f"p.keywords LIKE ? OR p.filename LIKE ? OR p.summary LIKE ?) LIMIT ?",
                params + [like] * 5 + [limit]).fetchall()
    return [dict(r) for r in rows]


def fulltext_search(query, filters=None, limit=60):
    """Busca palabras o "frases exactas" dentro del texto de los PDFs."""
    where, params = _filters_sql(filters)
    cols = ", ".join("p." + c.strip() for c in LIGHT_COLS.split(","))
    results = {}
    with db.session() as conn:
        if db.FTS_OK:
            q = db.fts_query(query, prefix=False)
            if not q:
                return []
            rows = conn.execute(
                f"SELECT pg.paper_id, pg.page, snippet(pages_fts, 0, '\u0002', '\u0003', ' … ', 30) AS snip, "
                f"bm25(pages_fts) AS rank FROM pages_fts JOIN pages pg ON pg.id = pages_fts.rowid "
                f"JOIN papers p ON p.id = pg.paper_id WHERE pages_fts MATCH ? AND {where} "
                f"ORDER BY rank LIMIT 600", [q] + params).fetchall()
        else:
            like = f"%{query.strip()}%"
            rows = conn.execute(
                f"SELECT pg.paper_id, pg.page, substr(pg.text, 1, 300) AS snip, 0 AS rank FROM pages pg "
                f"JOIN papers p ON p.id = pg.paper_id WHERE pg.text LIKE ? AND {where} LIMIT 600",
                [like] + params).fetchall()
        for r in rows:
            entry = results.setdefault(r["paper_id"], {"hits": 0, "score": 0.0, "passages": []})
            entry["hits"] += 1
            entry["score"] += -float(r["rank"] or 0)
            if len(entry["passages"]) < 4:
                entry["passages"].append({"page": r["page"], "text": r["snip"], "kind": "text"})
        ids = sorted(results, key=lambda i: results[i]["score"], reverse=True)[:limit]
        papers = {}
        if ids:
            marks = ",".join("?" * len(ids))
            for row in conn.execute(f"SELECT {cols} FROM papers p WHERE p.id IN ({marks})", ids):
                papers[row["id"]] = dict(row)
    out = []
    for pid in ids:
        if pid in papers:
            d = papers[pid]
            d.update(hits=results[pid]["hits"], passages=results[pid]["passages"])
            out.append(d)
    return out


def _load_matrix():
    with _cache_lock:
        if _cache.get("valid"):
            return _cache
        with db.session() as conn:
            rows = conn.execute("SELECT id, paper_id, page, kind, embedding FROM chunks "
                                "WHERE embedding IS NOT NULL").fetchall()
        if rows:
            dims = {len(r["embedding"]) for r in rows}
            dim = max(dims, key=lambda d: sum(1 for r in rows if len(r["embedding"]) == d))
            rows = [r for r in rows if len(r["embedding"]) == dim]
            mat = np.frombuffer(b"".join(r["embedding"] for r in rows), dtype=np.float32)
            mat = mat.reshape(len(rows), -1).copy()
            norms = np.linalg.norm(mat, axis=1, keepdims=True)
            norms[norms == 0] = 1
            mat /= norms
        else:
            mat = np.zeros((0, 1), dtype=np.float32)
        _cache.update(
            valid=True,
            matrix=mat,
            chunk_ids=np.array([r["id"] for r in rows], dtype=np.int64),
            paper_ids=np.array([r["paper_id"] for r in rows], dtype=np.int64),
        )
        return _cache


def semantic_search(query_vector, filters=None, limit=25, passages_per_paper=3):
    """Busca por significado: compara la consulta con cada fragmento del texto,
    con el resumen y con las descripciones de las figuras de cada artículo."""
    cache = _load_matrix()
    mat = cache["matrix"]
    if mat.shape[0] == 0:
        return []
    q = np.asarray(query_vector, dtype=np.float32)
    if q.shape[0] != mat.shape[1]:
        raise ValueError("Los embeddings guardados tienen otra dimensión. Recalcúlalos desde Ajustes.")
    q /= (np.linalg.norm(q) or 1)
    sims = mat @ q

    where, params = _filters_sql(filters)
    with db.session() as conn:
        allowed = {r["id"] for r in conn.execute(f"SELECT p.id FROM papers p WHERE {where}", params)}

    order = np.argsort(-sims)
    per_paper = {}
    for idx in order[:4000]:
        pid = int(cache["paper_ids"][idx])
        if pid not in allowed:
            continue
        lst = per_paper.setdefault(pid, [])
        if len(lst) < 6:
            lst.append((float(sims[idx]), int(cache["chunk_ids"][idx])))
        if len(per_paper) >= limit * 3 and all(len(v) >= 3 for v in per_paper.values()):
            break

    def score(hits):
        top = [s for s, _ in hits[:3]]
        return top[0] + 0.25 * (sum(top) / len(top))

    ranked = sorted(per_paper.items(), key=lambda kv: score(kv[1]), reverse=True)[:limit]
    if not ranked:
        return []
    chunk_ids = [cid for _, hits in ranked for _, cid in hits[:passages_per_paper]]
    paper_ids = [pid for pid, _ in ranked]
    cols = ", ".join("p." + c.strip() for c in LIGHT_COLS.split(","))
    with db.session() as conn:
        marks = ",".join("?" * len(chunk_ids))
        chunks = {r["id"]: dict(r) for r in conn.execute(
            f"SELECT id, page, kind, text FROM chunks WHERE id IN ({marks})", chunk_ids)}
        marks = ",".join("?" * len(paper_ids))
        papers = {r["id"]: dict(r) for r in conn.execute(
            f"SELECT {cols}, p.results, p.figures FROM papers p WHERE p.id IN ({marks})", paper_ids)}
    out = []
    for pid, hits in ranked:
        if pid not in papers:
            continue
        d = papers[pid]
        d["score"] = round(score(hits), 4)
        d["passages"] = []
        for s, cid in hits[:passages_per_paper]:
            c = chunks.get(cid)
            if c:
                d["passages"].append({"page": c["page"], "kind": c["kind"], "text": c["text"][:900],
                                      "score": round(s, 4)})
        try:
            figs = json.loads(d.pop("figures") or "[]")
        except ValueError:
            figs = []
        d["figures_text"] = "\n".join(f"{f.get('label')}: {f.get('description')}" for f in figs)
        out.append(d)
    return out


def search_snippets(query="", kind="", tag="", paper_id=None, limit=300):
    where, params = ["1=1"], []
    if kind:
        where.append("s.kind=?")
        params.append(kind)
    if tag:
        where.append("(',' || REPLACE(s.tags, ', ', ',') || ',') LIKE ?")
        params.append(f"%,{tag},%")
    if paper_id:
        where.append("s.paper_id=?")
        params.append(int(paper_id))
    base = ("SELECT s.*, p.title AS paper_title, p.filename AS paper_filename FROM snippets s "
            "LEFT JOIN papers p ON p.id = s.paper_id")
    with db.session() as conn:
        if query.strip() and db.FTS_OK:
            q = db.fts_query(query)
            rows = conn.execute(
                f"{base} JOIN snippets_fts f ON f.rowid = s.id WHERE snippets_fts MATCH ? AND "
                f"{' AND '.join(where)} ORDER BY bm25(snippets_fts, 8.0, 3.0, 4.0, 1.0, 1.0) LIMIT ?",
                [q] + params + [limit]).fetchall() if q else []
        elif query.strip():
            like = f"%{query.strip()}%"
            rows = conn.execute(
                f"{base} WHERE (s.title LIKE ? OR s.content LIKE ? OR s.tags LIKE ?) AND "
                f"{' AND '.join(where)} ORDER BY s.created_at DESC LIMIT ?",
                [like] * 3 + params + [limit]).fetchall()
        else:
            rows = conn.execute(f"{base} WHERE {' AND '.join(where)} ORDER BY s.created_at DESC LIMIT ?",
                                params + [limit]).fetchall()
    return [dict(r) for r in rows]
