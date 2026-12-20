"""Fase con IA: análisis de cada artículo con Gemini y cálculo de embeddings.

Cada artículo pasa por tres pasos y cada intento queda en el registro
(tabla process_log), con su duración, tokens y, si falla, la causa:

    upload      subir el PDF a la API de archivos de Gemini
    analysis    extraer metadatos, resumen y descripciones de figuras
    embeddings  preparar la búsqueda por contenido
"""

import json
import time

import numpy as np

from . import db, diagnostics, search
from .gemini import GeminiError, report, service

STEP_NAMES = {"upload": "Subida del PDF", "analysis": "Análisis", "embeddings": "Búsqueda por contenido",
              "local": "Lectura local"}


def log(paper_id, step, ok, kind="", message="", detail=None, duration=None):
    with db.session() as conn:
        conn.execute(
            "INSERT INTO process_log(paper_id, ts, step, ok, kind, message, detail, duration) VALUES (?,?,?,?,?,?,?,?)",
            (paper_id, db.now(), step, 1 if ok else 0, kind, message,
             json.dumps(detail or {}, ensure_ascii=False, default=str), duration))


def record_failure(paper_id, step, info, duration):
    """Guarda en el artículo la causa del fallo (y la añade al registro)."""
    info = dict(info)
    info["step"] = step
    info["step_name"] = STEP_NAMES.get(step, step)
    status_col = "embed_status" if step == "embeddings" else "meta_status"
    with db.session() as conn:
        conn.execute(
            f"UPDATE papers SET {status_col}='error', meta_error=?, error_kind=?, error_step=?, error_detail=?, "
            "error_at=?, fail_count=COALESCE(fail_count,0)+1 WHERE id=?",
            (info.get("message", ""), info.get("kind", ""), step,
             json.dumps(info, ensure_ascii=False, default=str), db.now(), paper_id))
    log(paper_id, step, False, info.get("kind", ""), info.get("message", ""), info, duration)


def clear_failure(paper_id):
    with db.session() as conn:
        conn.execute("UPDATE papers SET meta_error='', error_kind='', error_step='', error_detail='', "
                     "error_at=NULL, fail_count=0 WHERE id=?", (paper_id,))


def apply_analysis(paper_id, info, usage=None):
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
        "analyzed_at": db.now(),
        "analysis_model": (usage or {}).get("model") or "",
        "analysis_tokens": (usage or {}).get("total_tokens") or 0,
    }
    with db.session() as conn:
        sets = ", ".join(f"{k}=?" for k in fields)
        conn.execute(f"UPDATE papers SET {sets}, meta_status='done', meta_error='', embed_status='pending', "
                     "updated_at=? WHERE id=?", list(fields.values()) + [db.now(), paper_id])
        conn.execute("DELETE FROM chunks WHERE paper_id=? AND kind IN ('summary','figure')", (paper_id,))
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
    """Calcula los embeddings que falten. Devuelve (fragmentos, tokens aprox.)."""
    with db.session() as conn:
        row = conn.execute("SELECT * FROM papers WHERE id=?", (paper_id,)).fetchone()
        has_meta = conn.execute("SELECT COUNT(*) FROM chunks WHERE paper_id=? AND kind IN ('summary','figure')",
                                (paper_id,)).fetchone()[0]
        if not has_meta:
            conn.executemany("INSERT INTO chunks(paper_id, page, kind, text) VALUES (?,?,?,?)",
                             [(paper_id, p, k, t) for p, k, t in _meta_chunks(row)])
        pending = conn.execute("SELECT id, text FROM chunks WHERE paper_id=? AND embedding IS NULL",
                               (paper_id,)).fetchall()
    tokens = 0
    if pending:
        title = row["title"] or row["filename"]
        texts = [f"{title}\n{r['text']}" for r in pending]
        tokens = sum(len(t) for t in texts) // 4
        vectors = service.embed(texts, "RETRIEVAL_DOCUMENT", cancel=cancel)
        with db.session() as conn:
            conn.executemany("UPDATE chunks SET embedding=? WHERE id=?",
                             [(np.asarray(v, dtype=np.float32).tobytes(), r["id"])
                              for v, r in zip(vectors, pending)])
    with db.session() as conn:
        conn.execute("UPDATE papers SET embed_status='done' WHERE id=?", (paper_id,))
    search.invalidate_cache()
    return len(pending), tokens


def pending_papers(include_permanent=False):
    """Artículos que faltan por analizar. Primero los nuevos; los que fallaron, al final.
    Los fallos que no se arreglan reintentando (PDF perdido, demasiado grande...)
    solo se incluyen si se pide expresamente."""
    with db.session() as conn:
        rows = conn.execute(
            "SELECT id, title, filename, meta_status, embed_status, error_kind, fail_count, n_pages, size "
            "FROM papers WHERE missing=0 AND (meta_status IN ('pending','error','force') OR embed_status<>'done') "
            "ORDER BY (meta_status='error' OR embed_status='error'), COALESCE(fail_count,0), added_at").fetchall()
    out = []
    for r in rows:
        d = dict(r)
        if not include_permanent and d.get("error_kind") in diagnostics.PERMANENT:
            continue
        out.append(d)
    return out


def _run_step(paper_id, step, fn):
    t0 = time.monotonic()
    try:
        result = fn()
    except GeminiError as exc:
        duration = round(time.monotonic() - t0, 1)
        if exc.info.get("kind") != "cancelled":
            record_failure(paper_id, step, exc.info, duration)
        raise
    except Exception as exc:  # noqa: BLE001 - error local inesperado
        duration = round(time.monotonic() - t0, 1)
        info = diagnostics.classify(exc)
        record_failure(paper_id, step, info, duration)
        raise GeminiError(info) from exc
    return result, round(time.monotonic() - t0, 1)


def process_paper(paper_id, analyze=True, cancel=None):
    """Analiza (si hace falta) y calcula embeddings de un artículo."""
    with db.session() as conn:
        row = conn.execute("SELECT meta_status, n_pages, size FROM papers WHERE id=?", (paper_id,)).fetchone()
    if row is None:
        return
    summary = {}
    if analyze and row["meta_status"] in ("pending", "error", "force"):
        up, secs = _run_step(paper_id, "upload", lambda: service.prepare_file(paper_id, cancel=cancel))
        if up.get("uploaded") or up.get("uri") is None:
            size = up.get("size") or 0
            human = f"{size / 1e6:.1f} MB" if size >= 1e6 else f"{max(1, round(size / 1e3))} KB"
            note = ("PDF de más de 48 MB: se enviará solo el texto extraído" if up.get("uri") is None
                    else f"{human} subidos en {up.get('seconds', 0)} s")
            log(paper_id, "upload", True, message=note, detail=up, duration=secs)
        pages = row["n_pages"] or 0
        if pages:
            report(f"Analizando ({pages} págs., ≈{pages * 258:,} tokens de entrada)".replace(",", "."))
        result, secs = _run_step(paper_id, "analysis", lambda: service.analyze_paper(paper_id, cancel=cancel))
        info, usage = result if isinstance(result, tuple) else (result, {})
        apply_analysis(paper_id, info, usage)
        tok = usage.get("total_tokens")
        log(paper_id, "analysis", True,
            message=(f"{tok:,} tokens".replace(",", ".") if tok else "ok") + f" · {usage.get('model', '')}",
            detail=usage, duration=secs)
        summary["analysis"] = usage
    (n, tokens), secs = _run_step(paper_id, "embeddings", lambda: embed_paper(paper_id, cancel=cancel))
    if n:
        log(paper_id, "embeddings", True, message=f"{n} fragmentos · ≈{tokens:,} tokens".replace(",", "."),
            detail={"chunks": n, "tokens": tokens}, duration=secs)
    clear_failure(paper_id)
    return summary
