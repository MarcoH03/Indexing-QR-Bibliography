"""Búsqueda de PDFs, organización en carpetas y extracción de texto."""

import hashlib
import json
import os
import re
import shutil
import subprocess
from datetime import datetime

from . import config, db

try:
    import pymupdf  # PyMuPDF >= 1.24
except ImportError:  # pragma: no cover
    import fitz as pymupdf

CHUNK_CHARS = 2000
CHUNK_OVERLAP = 250
MAX_CHUNKS_PER_PAPER = 60
SKIP_DIRS = {"chats", "__MACOSX"}


def is_pdf(name):
    return name.lower().endswith(".pdf") and not name.startswith(".")


def find_pdfs(root):
    """Devuelve (pdfs, solo_en_icloud) dentro de root y sus subcarpetas."""
    pdfs, cloud_only = [], []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if not d.startswith(".") and d not in SKIP_DIRS]
        for name in filenames:
            if is_pdf(name):
                pdfs.append(os.path.join(dirpath, name))
            elif name.startswith(".") and name.lower().endswith(".pdf.icloud"):
                # iCloud deja un marcador ".Nombre.pdf.icloud" cuando el archivo
                # no está descargado en este Mac.
                cloud_only.append(os.path.join(dirpath, name[1:-len(".icloud")]))
    pdfs.sort()
    return pdfs, cloud_only


def request_icloud_download(paths):
    if not config.IS_MAC:
        return
    for path in paths:
        try:
            subprocess.run(["brctl", "download", path], capture_output=True, timeout=20)
        except (OSError, subprocess.SubprocessError):
            pass


def stem_of(path):
    name = os.path.basename(path)
    return name[:-4] if name.lower().endswith(".pdf") else name


def is_organized(path):
    """True si el PDF ya está dentro de una carpeta con su mismo nombre."""
    parent = os.path.basename(os.path.dirname(path))
    return db.nfc(parent) == db.nfc(stem_of(path))


def log_move(src, dst):
    try:
        with open(config.moves_log_path(), "a", encoding="utf-8") as f:
            f.write(f"{datetime.now().isoformat(timespec='seconds')}\t{src}\t{dst}\n")
    except OSError:
        pass


def organize(path):
    """Mueve Carpeta/Articulo.pdf a Carpeta/Articulo/Articulo.pdf.

    Devuelve (ruta_nueva, mensaje_de_aviso_o_None). Si algo impide moverlo,
    el archivo se queda donde estaba.
    """
    if is_organized(path):
        return path, None
    parent = os.path.dirname(path)
    target_dir = os.path.join(parent, stem_of(path))
    target = os.path.join(target_dir, os.path.basename(path))
    if os.path.exists(target_dir) and not os.path.isdir(target_dir):
        return path, f"No se movió (existe un archivo llamado como la carpeta): {path}"
    if os.path.exists(target):
        return path, f"No se movió (ya existe {target})"
    try:
        os.makedirs(target_dir, exist_ok=True)
        shutil.move(path, target)
    except OSError as exc:
        return path, f"No se pudo mover {path}: {exc}"
    log_move(path, target)
    # Si había chats guardados antes de organizar, se mueven con el artículo.
    old_chats = os.path.join(parent, stem_of(path) + " - chats")
    new_chats = os.path.join(target_dir, "chats")
    if os.path.isdir(old_chats) and not os.path.exists(new_chats):
        try:
            shutil.move(old_chats, new_chats)
            log_move(old_chats, new_chats)
        except OSError:
            pass
    return target, None


def chats_dir_for(pdf_path):
    """Carpeta de chats de un artículo (dentro de su carpeta propia)."""
    folder = os.path.dirname(pdf_path)
    if is_organized(pdf_path):
        return os.path.join(folder, "chats")
    return os.path.join(folder, stem_of(pdf_path) + " - chats")


def sha256_of(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def extract_pages(path):
    """Lista de (número_de_página, texto) empezando en 1."""
    pages = []
    with pymupdf.open(path) as doc:
        for i, page in enumerate(doc):
            try:
                text = page.get_text("text", sort=True)
            except Exception:
                text = ""
            pages.append((i + 1, db.nfc(text).replace("\x00", "")))
    return pages


_REFS = re.compile(r"^\s*(references|bibliography|referencias|bibliograf[ií]a|literature cited)\s*$",
                   re.IGNORECASE | re.MULTILINE)


def _strip_references(pages):
    """Quita la lista de referencias (ruido para la búsqueda por contenido)."""
    n = len(pages)
    for idx in range(n - 1, n // 2 - 1, -1):
        page_no, text = pages[idx]
        m = _REFS.search(text)
        if m:
            return pages[:idx] + [(page_no, text[:m.start()])]
    return pages


def _clean(text):
    text = re.sub(r"-\n(\w)", r"\1", text)  # palabras cortadas con guion
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{2,}", "\n", text)
    return text.strip()


def make_chunks(pages):
    """Divide el texto en fragmentos solapados para la búsqueda semántica."""
    chunks = []
    for page_no, text in _strip_references(pages):
        text = _clean(text)
        start = 0
        while start < len(text):
            end = min(len(text), start + CHUNK_CHARS)
            if end < len(text):
                cut = text.rfind(". ", start + CHUNK_CHARS // 2, end)
                if cut == -1:
                    cut = text.rfind(" ", start + CHUNK_CHARS // 2, end)
                if cut != -1:
                    end = cut + 1
            piece = text[start:end].strip()
            if len(piece) >= 120:
                chunks.append((page_no, piece))
            if end >= len(text):
                break
            start = max(end - CHUNK_OVERLAP, start + 1)
    if len(chunks) > MAX_CHUNKS_PER_PAPER:
        step = len(chunks) / MAX_CHUNKS_PER_PAPER
        chunks = [chunks[int(i * step)] for i in range(MAX_CHUNKS_PER_PAPER)]
    return chunks


def load_legacy_data(root):
    """Lee el data.json del programa anterior (si existe) para no gastar la API."""
    legacy = {}
    path = os.path.join(root, "data.json")
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return legacy
    if not isinstance(data, list):
        return legacy
    for entry in data:
        if isinstance(entry, dict) and entry.get("PDF_Name"):
            legacy[db.nfc(entry["PDF_Name"])] = entry
    return legacy


def _legacy_fields(entry):
    def clean(value):
        value = str(value or "").strip().strip(",").strip()
        return value.strip('"').strip()
    fields = {
        "title": clean(entry.get("Title")),
        "authors": clean(entry.get("Authors")),
        "keywords": clean(entry.get("Keywords")),
        "problem": clean(entry.get("Problem")),
        "method": clean(entry.get("Method")),
        "results": clean(entry.get("Results")),
    }
    if fields["title"].lower() in ("", "not found"):
        return None
    return fields


def index_text(conn, paper_id, path):
    """Extrae el texto de un PDF y lo guarda (páginas + fragmentos)."""
    try:
        pages = extract_pages(path)
    except Exception as exc:  # PDF dañado o protegido
        conn.execute("UPDATE papers SET meta_error=? WHERE id=?",
                     (f"No se pudo leer el PDF: {exc}", paper_id))
        return 0, False
    conn.execute("DELETE FROM pages WHERE paper_id=?", (paper_id,))
    conn.execute("DELETE FROM chunks WHERE paper_id=? AND kind='text'", (paper_id,))
    conn.executemany("INSERT INTO pages(paper_id, page, text) VALUES (?,?,?)",
                     [(paper_id, p, t) for p, t in pages])
    chunks = make_chunks(pages)
    conn.executemany("INSERT INTO chunks(paper_id, page, kind, text) VALUES (?,?,?,?)",
                     [(paper_id, p, "text", t) for p, t in chunks])
    total_chars = sum(len(t.strip()) for _, t in pages)
    has_text = total_chars > 200 * max(1, len(pages) // 4)
    conn.execute("UPDATE papers SET n_pages=?, has_text=? WHERE id=?",
                 (len(pages), 1 if has_text else 0, paper_id))
    return len(pages), has_text


def scan_root(root_row, organize_files=True, progress=None, cancel=None):
    """Fase local del escaneo (no usa la API): organiza, indexa texto."""
    root_id, root = root_row["id"], root_row["path"]
    report = {"found": 0, "new": 0, "moved": 0, "relinked": 0, "warnings": [],
              "cloud_only": 0, "missing": 0}
    if not os.path.isdir(root):
        report["warnings"].append(f"La carpeta no existe o no está disponible: {root}")
        return report

    pdfs, cloud_only = find_pdfs(root)
    report["found"] = len(pdfs)
    if cloud_only:
        report["cloud_only"] = len(cloud_only)
        request_icloud_download(cloud_only)
    legacy = load_legacy_data(root)
    seen_ids = set()

    for i, path in enumerate(pdfs):
        if cancel is not None and cancel.is_set():
            report["warnings"].append("Escaneo cancelado.")
            break
        if progress:
            progress(i, len(pdfs), os.path.basename(path))
        original_name = db.nfc(os.path.basename(path))
        if organize_files:
            new_path, warning = organize(path)
            if warning:
                report["warnings"].append(warning)
            if new_path != path:
                report["moved"] += 1
                path = new_path
        try:
            st = os.stat(path)
        except OSError as exc:
            report["warnings"].append(f"No se pudo leer {path}: {exc}")
            continue

        with db.session() as conn:
            row = conn.execute("SELECT id, size, mtime FROM papers WHERE path=?", (path,)).fetchone()
            if row and row["size"] == st.st_size and abs((row["mtime"] or 0) - st.st_mtime) < 1:
                conn.execute("UPDATE papers SET missing=0, root_id=? WHERE id=?", (root_id, row["id"]))
                seen_ids.add(row["id"])
                continue
            try:
                digest = sha256_of(path)
            except OSError as exc:
                report["warnings"].append(f"No se pudo leer {path}: {exc}")
                continue
            if row:
                # Mismo archivo modificado (p. ej. anotaciones en Vista Previa):
                # se conserva el análisis, solo se actualiza la huella.
                other = conn.execute("SELECT id FROM papers WHERE sha256=? AND id<>?",
                                     (digest, row["id"])).fetchone()
                if other is None:
                    conn.execute("UPDATE papers SET sha256=?, size=?, mtime=?, missing=0, root_id=? WHERE id=?",
                                 (digest, st.st_size, st.st_mtime, root_id, row["id"]))
                    seen_ids.add(row["id"])
                    continue
                db.delete_paper(conn, row["id"])
            row = conn.execute("SELECT id, path FROM papers WHERE sha256=?", (digest,)).fetchone()
            if row:
                # Mismo archivo que ya conocíamos: se movió o renombró.
                if row["path"] != path:
                    if row["path"] and os.path.exists(row["path"]) and row["id"] in seen_ids:
                        report["warnings"].append(f"Archivo duplicado (se ignora): {path}")
                        continue
                    report["relinked"] += 1
                conn.execute(
                    "UPDATE papers SET path=?, filename=?, size=?, mtime=?, root_id=?, missing=0, updated_at=? WHERE id=?",
                    (path, db.nfc(os.path.basename(path)), st.st_size, st.st_mtime, root_id, db.now(), row["id"]))
                seen_ids.add(row["id"])
                continue

            filename = db.nfc(os.path.basename(path))
            cur = conn.execute(
                "INSERT INTO papers(root_id, sha256, path, filename, size, mtime, title, added_at, updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?)",
                (root_id, digest, path, filename, st.st_size, st.st_mtime, stem_of(filename), db.now(), db.now()))
            paper_id = cur.lastrowid
            seen_ids.add(paper_id)
            report["new"] += 1
            entry = legacy.get(original_name) or legacy.get(filename)
            fields = _legacy_fields(entry) if entry else None
            if fields:
                sets = ", ".join(f"{k}=?" for k in fields)
                conn.execute(f"UPDATE papers SET {sets}, meta_status='legacy' WHERE id=?",
                             list(fields.values()) + [paper_id])
        # La extracción de texto puede tardar: sesión aparte.
        if row is None:
            with db.session() as conn:
                index_text(conn, paper_id, path)

    if cancel is None or not cancel.is_set():
        with db.session() as conn:
            for row in conn.execute("SELECT id, path FROM papers WHERE root_id=? AND missing=0",
                                    (root_id,)).fetchall():
                if row["id"] not in seen_ids and not os.path.exists(row["path"] or ""):
                    conn.execute("UPDATE papers SET missing=1 WHERE id=?", (row["id"],))
                    report["missing"] += 1
    if progress:
        progress(len(pdfs), len(pdfs), "")
    return report
