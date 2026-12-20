"""Funciones que la interfaz (HTML/JS) puede llamar: window.pywebview.api.*"""

import functools
import json
import os
import queue
import subprocess
import threading
import time
import traceback

from . import __version__, chats, config, db, processing, scanner, search
from .gemini import GeminiError, service

try:
    import webview
except ImportError:  # pragma: no cover - permite probar sin interfaz
    webview = None


def exposed(fn):
    """Toda respuesta llega a JS como {ok: true, data} o {ok: false, error}."""
    @functools.wraps(fn)
    def wrapper(self, *args, **kwargs):
        try:
            return {"ok": True, "data": fn(self, *args, **kwargs)}
        except (GeminiError, ValueError, OSError) as exc:
            return {"ok": False, "error": str(exc)}
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc()
            return {"ok": False, "error": f"Error inesperado: {exc}"}
    return wrapper


EDITABLE_FIELDS = {"title", "authors", "year", "venue", "doi", "keywords", "summary",
                   "problem", "method", "results", "user_notes"}
EMBED_FIELDS = {"title", "keywords", "summary", "problem", "method", "results"}


class Jobs:
    """Cola de trabajos en segundo plano (escanear carpetas, analizar con Gemini)."""

    def __init__(self, emit):
        self.emit = emit
        self.q = queue.Queue()
        self.cancel = threading.Event()
        self.lock = threading.Lock()
        self.status = {"running": False, "kind": "", "label": "", "current": 0, "total": 0,
                       "detail": "", "errors": [], "report": None, "queued": 0}
        self._last_emit = 0
        threading.Thread(target=self._worker, daemon=True).start()

    def snapshot(self):
        with self.lock:
            s = dict(self.status)
            s["errors"] = list(s["errors"][-30:])
            s["queued"] = self.q.qsize()
            return s

    def _update(self, force=False, **kw):
        with self.lock:
            self.status.update(kw)
        t = time.monotonic()
        if force or t - self._last_emit > 0.25:
            self._last_emit = t
            self.emit("job", self.snapshot())

    def submit(self, kind, arg=None):
        self.q.put((kind, arg))
        self.emit("job", self.snapshot())

    def stop(self):
        self.cancel.set()
        while not self.q.empty():
            try:
                self.q.get_nowait()
            except queue.Empty:
                break

    def _worker(self):
        while True:
            kind, arg = self.q.get()
            self.cancel.clear()
            try:
                if kind == "scan":
                    self._scan(arg)
                elif kind == "process":
                    self._process(arg)
            except Exception as exc:  # noqa: BLE001
                traceback.print_exc()
                with self.lock:
                    self.status["errors"].append(str(exc))
            finally:
                self._update(force=True, running=False, kind="", label="", detail="")
                self.emit("library_changed", {})
                self.q.task_done()

    def _scan(self, root_ids):
        settings = config.load_settings()
        with db.session() as conn:
            if root_ids:
                marks = ",".join("?" * len(root_ids))
                roots = conn.execute(f"SELECT * FROM roots WHERE id IN ({marks})", root_ids).fetchall()
            else:
                roots = conn.execute("SELECT * FROM roots").fetchall()
        total = {"found": 0, "new": 0, "moved": 0, "relinked": 0, "missing": 0, "cloud_only": 0,
                 "warnings": []}
        for root in roots:
            label = f"Escaneando «{root['name']}»"
            self._update(force=True, running=True, kind="scan", label=label, current=0, total=0, detail="")

            def progress(i, n, name):
                self._update(current=i, total=n, detail=name)
            report = scanner.scan_root(root, organize_files=bool(settings.get("organize_on_scan")),
                                       progress=progress, cancel=self.cancel)
            for k in total:
                if k == "warnings":
                    total[k] += report.get(k, [])
                else:
                    total[k] += report.get(k, 0)
            if self.cancel.is_set():
                break
        self._update(force=True, report=total)
        self.emit("scan_done", total)
        if settings.get("auto_process") and service.available() and not self.cancel.is_set():
            self.q.put(("process", None))

    def _process(self, paper_ids):
        if not service.available():
            with self.lock:
                self.status["errors"].append("Añade tu clave de Gemini en Ajustes para analizar los artículos.")
            return
        with self.lock:
            self.status["errors"] = []
        items = processing.pending_papers() if not paper_ids else [{"id": i} for i in paper_ids]
        n = len(items)
        failures = 0
        for i, item in enumerate(items):
            if self.cancel.is_set():
                break
            name = item.get("title") or item.get("filename") or ""
            self._update(force=True, running=True, kind="process", label="Analizando con Gemini",
                         current=i, total=n, detail=name)
            try:
                processing.process_paper(item["id"], cancel=self.cancel)
                failures = 0
                self.emit("paper_changed", {"id": item["id"]})
            except GeminiError as exc:
                msg = str(exc)
                if msg == "Cancelado":
                    break
                with self.lock:
                    self.status["errors"].append(f"{name}: {msg}")
                failures += 1
                # Clave inválida, cuota agotada o muchos fallos seguidos: se para y
                # se continuará en el próximo escaneo (nada se pierde).
                if "clave" in msg.lower() or "límite" in msg or failures >= 3:
                    with self.lock:
                        self.status["errors"].append(
                            "Análisis en pausa. Lo pendiente se retomará la próxima vez.")
                    break
        self._update(force=True, current=n, total=n)


class Api:
    def __init__(self):
        self._window = None
        self._jobs = Jobs(self._emit)
        self._chat_cancel = {}
        self._import_legacy_roots()

    # -- utilidades -----------------------------------------------------------
    def _emit(self, name, payload):
        if self._window is None:
            return
        try:
            self._window.evaluate_js(
                f"window.__emit && window.__emit({json.dumps(name)}, {json.dumps(payload)})")
        except Exception:  # noqa: BLE001 - la ventana puede estar cerrándose
            pass

    def _import_legacy_roots(self):
        """Importa las carpetas del programa anterior (root_dictionary.json) la primera vez."""
        legacy = os.path.join(os.path.dirname(config.resource_dir()), "legacy", "root_dictionary.json")
        try:
            with open(legacy, "r", encoding="utf-8") as f:
                roots = json.load(f)
        except (OSError, ValueError):
            return
        with db.session() as conn:
            if conn.execute("SELECT COUNT(*) FROM roots").fetchone()[0]:
                return
            for name, path in roots.items():
                if os.path.isdir(path):
                    conn.execute("INSERT OR IGNORE INTO roots(name, path, added_at) VALUES (?,?,?)",
                                 (name, path, db.now()))

    def on_start(self):
        settings = config.load_settings()
        with db.session() as conn:
            has_roots = conn.execute("SELECT COUNT(*) FROM roots").fetchone()[0] > 0
        if settings.get("scan_on_start") and has_roots:
            self._jobs.submit("scan", None)
        elif settings.get("auto_process") and service.available():
            self._jobs.submit("process", None)

    def _paper_row(self, conn, paper_id):
        row = conn.execute("SELECT * FROM papers WHERE id=?", (paper_id,)).fetchone()
        if row is None:
            raise ValueError("Artículo no encontrado")
        return row

    # -- estado y ajustes -------------------------------------------------------
    @exposed
    def get_state(self):
        settings = config.load_settings()
        settings.pop("api_key_fallback", None)
        with db.session() as conn:
            roots = [dict(r) for r in conn.execute(
                "SELECT r.*, (SELECT COUNT(*) FROM papers p WHERE p.root_id=r.id AND p.missing=0) AS n "
                "FROM roots r ORDER BY r.name COLLATE NOCASE")]
            lists = [dict(r) for r in conn.execute(
                "SELECT l.*, (SELECT COUNT(*) FROM list_papers lp JOIN papers p ON p.id=lp.paper_id "
                "WHERE lp.list_id=l.id AND p.missing=0) AS n FROM lists l ORDER BY l.name COLLATE NOCASE")]
            counts = dict(conn.execute(
                "SELECT COUNT(*) AS total, "
                "SUM(CASE WHEN meta_status IN ('done','legacy') THEN 1 ELSE 0 END) AS analyzed, "
                "SUM(CASE WHEN embed_status='done' THEN 1 ELSE 0 END) AS embedded, "
                "SUM(CASE WHEN meta_status='error' THEN 1 ELSE 0 END) AS errors "
                "FROM papers WHERE missing=0").fetchone())
            counts["snippets"] = conn.execute("SELECT COUNT(*) FROM snippets").fetchone()[0]
            counts["missing"] = conn.execute("SELECT COUNT(*) FROM papers WHERE missing=1").fetchone()[0]
        return {
            "version": __version__,
            "settings": settings,
            "has_api_key": bool(config.get_api_key()),
            "roots": roots,
            "lists": lists,
            "counts": counts,
            "job": self._jobs.snapshot(),
            "fts": db.FTS_OK,
            "data_dir": config.data_dir(),
        }

    @exposed
    def save_settings(self, updates):
        return config.save_settings(updates or {})

    @exposed
    def set_api_key(self, key):
        where = config.set_api_key(key)
        return {"stored_in": where, "has_api_key": bool(config.get_api_key())}

    @exposed
    def list_models(self):
        return service.list_models()

    # -- carpetas raíz ----------------------------------------------------------
    @exposed
    def choose_folder(self):
        if self._window is None:
            raise ValueError("Ventana no disponible")
        kind = getattr(getattr(webview, "FileDialog", None), "FOLDER", None)
        if kind is None:
            kind = webview.FOLDER_DIALOG
        result = self._window.create_file_dialog(kind)
        if not result:
            return None
        return result[0] if isinstance(result, (list, tuple)) else result

    @exposed
    def add_root(self, path, name=None):
        path = os.path.abspath(os.path.expanduser((path or "").strip().replace("\\ ", " ")))
        if not os.path.isdir(path):
            raise ValueError(f"La carpeta no existe: {path}")
        name = (name or "").strip() or os.path.basename(path.rstrip("/")) or path
        with db.session() as conn:
            if conn.execute("SELECT 1 FROM roots WHERE path=?", (path,)).fetchone():
                raise ValueError("Esa carpeta ya está en la biblioteca")
            cur = conn.execute("INSERT INTO roots(name, path, added_at) VALUES (?,?,?)", (name, path, db.now()))
            root_id = cur.lastrowid
        self._jobs.submit("scan", [root_id])
        return {"id": root_id, "name": name, "path": path}

    @exposed
    def rename_root(self, root_id, name):
        with db.session() as conn:
            conn.execute("UPDATE roots SET name=? WHERE id=?", (name.strip(), int(root_id)))
        return True

    @exposed
    def remove_root(self, root_id):
        """Quita la carpeta de la biblioteca. Los PDFs y chats NO se borran."""
        with db.session() as conn:
            for row in conn.execute("SELECT id FROM papers WHERE root_id=?", (int(root_id),)).fetchall():
                db.delete_paper(conn, row["id"])
            conn.execute("DELETE FROM roots WHERE id=?", (int(root_id),))
        search.invalidate_cache()
        return True

    # -- trabajos ---------------------------------------------------------------
    @exposed
    def start_scan(self, root_id=None):
        self._jobs.submit("scan", [int(root_id)] if root_id else None)
        return True

    @exposed
    def start_processing(self):
        if not service.available():
            raise ValueError("Primero añade tu clave de la API de Gemini en Ajustes.")
        self._jobs.submit("process", None)
        return True

    @exposed
    def cancel_job(self):
        self._jobs.stop()
        return True

    @exposed
    def get_job(self):
        return self._jobs.snapshot()

    @exposed
    def reanalyze(self, paper_id=None, scope="one"):
        """Vuelve a analizar un artículo, o todos los importados del programa anterior."""
        with db.session() as conn:
            if scope == "legacy":
                conn.execute("UPDATE papers SET meta_status='force' WHERE meta_status='legacy'")
            elif scope == "embeddings":
                conn.execute("UPDATE chunks SET embedding=NULL")
                conn.execute("UPDATE papers SET embed_status='pending'")
            else:
                conn.execute("UPDATE papers SET meta_status='force' WHERE id=?", (int(paper_id),))
        search.invalidate_cache()
        if scope == "one":
            self._jobs.submit("process", [int(paper_id)])
        else:
            self._jobs.submit("process", None)
        return True

    # -- artículos ---------------------------------------------------------------
    @exposed
    def get_papers(self, filters=None, sort="added"):
        papers = search.list_papers(filters, sort)
        self._attach_lists(papers)
        return papers

    def _attach_lists(self, papers):
        if not papers:
            return
        with db.session() as conn:
            membership = {}
            for r in conn.execute("SELECT paper_id, list_id FROM list_papers"):
                membership.setdefault(r["paper_id"], []).append(r["list_id"])
        for p in papers:
            p["lists"] = membership.get(p["id"], [])

    @exposed
    def get_paper(self, paper_id):
        with db.session() as conn:
            row = self._paper_row(conn, int(paper_id))
            paper = db.paper_public(row)
            paper["lists"] = [r["list_id"] for r in conn.execute(
                "SELECT list_id FROM list_papers WHERE paper_id=?", (row["id"],))]
            paper["n_snippets"] = conn.execute("SELECT COUNT(*) FROM snippets WHERE paper_id=?",
                                               (row["id"],)).fetchone()[0]
            root = conn.execute("SELECT name FROM roots WHERE id=?", (row["root_id"],)).fetchone()
            paper["root_name"] = root["name"] if root else ""
        paper["folder"] = os.path.dirname(paper["path"] or "")
        paper["chats"] = chats.list_chats(paper["id"])
        return paper

    @exposed
    def update_paper(self, paper_id, fields):
        fields = {k: str(v) for k, v in (fields or {}).items() if k in EDITABLE_FIELDS}
        if not fields:
            return False
        with db.session() as conn:
            sets = ", ".join(f"{k}=?" for k in fields)
            extra = ", embed_status='pending'" if EMBED_FIELDS & set(fields) else ""
            conn.execute(f"UPDATE papers SET {sets}{extra}, updated_at=? WHERE id=?",
                         list(fields.values()) + [db.now(), int(paper_id)])
            if extra:
                conn.execute("DELETE FROM chunks WHERE paper_id=? AND kind IN ('summary','figure')",
                             (int(paper_id),))
        search.invalidate_cache()
        return True

    def _open(self, args):
        if config.IS_MAC:
            subprocess.run(["open"] + args, check=False)
        elif os.name == "nt":  # pragma: no cover
            os.startfile(args[-1])
        else:
            subprocess.run(["xdg-open", args[-1]], check=False)

    @exposed
    def open_pdf(self, paper_id):
        with db.session() as conn:
            row = self._paper_row(conn, int(paper_id))
        if not os.path.exists(row["path"]):
            raise ValueError("No se encuentra el PDF. ¿Se movió? Vuelve a escanear.")
        self._open([row["path"]])
        return True

    @exposed
    def reveal(self, paper_id, what="pdf"):
        with db.session() as conn:
            row = self._paper_row(conn, int(paper_id))
        target = row["path"]
        if what == "chats":
            target = scanner.chats_dir_for(row["path"])
            if not os.path.isdir(target):
                target = row["path"]
        if config.IS_MAC:
            self._open(["-R", target])
        else:
            self._open([os.path.dirname(target)])
        return True

    @exposed
    def open_url(self, url):
        if not str(url).startswith("https://"):
            raise ValueError("Enlace no permitido")
        self._open([url])
        return True

    @exposed
    def forget_missing(self):
        with db.session() as conn:
            for row in conn.execute("SELECT id FROM papers WHERE missing=1").fetchall():
                db.delete_paper(conn, row["id"])
        search.invalidate_cache()
        return True

    # -- búsqueda ----------------------------------------------------------------
    @exposed
    def search(self, query, mode="quick", filters=None):
        query = (query or "").strip()
        if not query:
            return []
        if mode == "fulltext":
            results = search.fulltext_search(query, filters)
        elif mode == "semantic":
            vector = service.embed([query], "RETRIEVAL_QUERY")[0]
            results = search.semantic_search(vector, filters)
        else:
            results = search.quick_search(query, filters)
        self._attach_lists(results)
        return results

    @exposed
    def verify_search(self, query, candidates):
        verdicts = service.verify_candidates(query, candidates[:15])
        return verdicts

    # -- listas --------------------------------------------------------------------
    @exposed
    def create_list(self, name, color="#5b8def", description=""):
        name = (name or "").strip()
        if not name:
            raise ValueError("La lista necesita un nombre")
        with db.session() as conn:
            if conn.execute("SELECT 1 FROM lists WHERE name=?", (name,)).fetchone():
                raise ValueError("Ya existe una lista con ese nombre")
            cur = conn.execute("INSERT INTO lists(name, color, description, created_at) VALUES (?,?,?,?)",
                               (name, color, description, db.now()))
            return {"id": cur.lastrowid, "name": name, "color": color}

    @exposed
    def update_list(self, list_id, name=None, color=None, description=None):
        with db.session() as conn:
            if name is not None:
                conn.execute("UPDATE lists SET name=? WHERE id=?", (name.strip(), int(list_id)))
            if color is not None:
                conn.execute("UPDATE lists SET color=? WHERE id=?", (color, int(list_id)))
            if description is not None:
                conn.execute("UPDATE lists SET description=? WHERE id=?", (description, int(list_id)))
        return True

    @exposed
    def delete_list(self, list_id):
        with db.session() as conn:
            conn.execute("DELETE FROM list_papers WHERE list_id=?", (int(list_id),))
            conn.execute("DELETE FROM lists WHERE id=?", (int(list_id),))
        return True

    @exposed
    def set_paper_list(self, paper_id, list_id, member):
        with db.session() as conn:
            if member:
                conn.execute("INSERT OR IGNORE INTO list_papers(list_id, paper_id, added_at) VALUES (?,?,?)",
                             (int(list_id), int(paper_id), db.now()))
            else:
                conn.execute("DELETE FROM list_papers WHERE list_id=? AND paper_id=?",
                             (int(list_id), int(paper_id)))
        return True

    # -- chats ---------------------------------------------------------------------
    @exposed
    def list_chats(self, paper_id):
        return chats.list_chats(int(paper_id))

    @exposed
    def recent_chats(self):
        return chats.recent_chats()

    @exposed
    def get_chat(self, paper_id, chat_id):
        return chats.load_chat(int(paper_id), chat_id)

    @exposed
    def new_chat(self, paper_id):
        return chats.new_chat(int(paper_id))

    @exposed
    def rename_chat(self, paper_id, chat_id, title):
        data = chats.load_chat(int(paper_id), chat_id)
        data["title"] = (title or "").strip() or data["title"]
        chats.save_chat(int(paper_id), data)
        return True

    @exposed
    def delete_chat(self, paper_id, chat_id):
        chats.delete_chat(int(paper_id), chat_id)
        return True

    @exposed
    def cancel_message(self, req_id):
        ev = self._chat_cancel.get(req_id)
        if ev:
            ev.set()
        return True

    @exposed
    def send_message(self, paper_id, chat, text, req_id, regenerate=False):
        """Envía una pregunta. La respuesta llega por trozos con el evento 'chat_chunk'."""
        paper_id = int(paper_id)
        with db.session() as conn:
            paper = dict(self._paper_row(conn, paper_id))
        if chat and chat.get("id") and chat.get("messages"):
            try:
                data = chats.load_chat(paper_id, chat["id"])
            except OSError:
                data = chat
        else:
            data = chat if chat and chat.get("id") else chats.new_chat(paper_id)
        if regenerate:
            while data["messages"] and data["messages"][-1]["role"] == "model":
                data["messages"].pop()
            if not data["messages"]:
                raise ValueError("No hay ninguna pregunta que repetir")
        else:
            text = (text or "").strip()
            if not text:
                raise ValueError("Escribe una pregunta")
            data["messages"].append(chats.new_message("user", text))
            if len([m for m in data["messages"] if m["role"] == "user"]) == 1:
                data["title"] = chats.auto_title(text)
        chats.save_chat(paper_id, data)  # la pregunta queda guardada aunque falle la respuesta

        cancel = threading.Event()
        self._chat_cancel[req_id] = cancel

        def on_chunk(piece):
            self._emit("chat_chunk", {"req_id": req_id, "text": piece, "reset": piece is None})
        try:
            answer, model = service.chat_stream(paper, data["messages"], on_chunk, cancel=cancel)
        except GeminiError as exc:
            return {"chat": data, "error": str(exc)}
        finally:
            self._chat_cancel.pop(req_id, None)
        if cancel.is_set():
            answer = (answer or "") + "\n\n*(respuesta detenida)*"
        msg = chats.new_message("model", answer or "*(sin respuesta)*")
        msg["model"] = model
        data["messages"].append(msg)
        chats.save_chat(paper_id, data)
        return {"chat": data, "message": msg}

    # -- fragmentos guardados ------------------------------------------------------
    @exposed
    def save_snippet(self, snippet):
        s = snippet or {}
        content = (s.get("content") or "").strip()
        if not content:
            raise ValueError("El fragmento está vacío")
        tags = ", ".join(t.strip() for t in (s.get("tags") or "").split(",") if t.strip())
        values = ((s.get("title") or "").strip() or content[:60], (s.get("kind") or "").strip(), tags,
                  content, (s.get("note") or "").strip())
        with db.session() as conn:
            if s.get("id"):
                conn.execute("UPDATE snippets SET title=?, kind=?, tags=?, content=?, note=?, updated_at=? "
                             "WHERE id=?", values + (db.now(), int(s["id"])))
                return int(s["id"])
            cur = conn.execute(
                "INSERT INTO snippets(title, kind, tags, content, note, paper_id, chat_id, message_id, "
                "created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                values + (s.get("paper_id"), s.get("chat_id"), s.get("message_id"), db.now(), db.now()))
            return cur.lastrowid

    @exposed
    def delete_snippet(self, snippet_id):
        with db.session() as conn:
            conn.execute("DELETE FROM snippets WHERE id=?", (int(snippet_id),))
        return True

    @exposed
    def search_snippets(self, query="", kind="", tag="", paper_id=None):
        return search.search_snippets(query or "", kind or "", tag or "", paper_id)

    @exposed
    def snippet_facets(self):
        kinds, tags = {}, {}
        with db.session() as conn:
            for r in conn.execute("SELECT kind, tags FROM snippets"):
                if r["kind"]:
                    kinds[r["kind"]] = kinds.get(r["kind"], 0) + 1
                for t in (r["tags"] or "").split(","):
                    t = t.strip()
                    if t:
                        tags[t] = tags.get(t, 0) + 1
        return {"kinds": sorted(kinds.items()), "tags": sorted(tags.items())}

    @exposed
    def export_snippets(self, snippet_ids=None):
        rows = search.search_snippets()
        if snippet_ids:
            wanted = {int(i) for i in snippet_ids}
            rows = [r for r in rows if r["id"] in wanted]
        lines = ["# Fragmentos guardados", ""]
        for r in rows:
            lines += [f"## {r['title']}", ""]
            meta = [x for x in (r["kind"], r["tags"], r.get("paper_title")) if x]
            if meta:
                lines += ["*" + " · ".join(meta) + "*", ""]
            lines += [r["content"], ""]
            if r["note"]:
                lines += [f"> Nota: {r['note']}", ""]
        text = "\n".join(lines)
        if self._window is None:
            return text
        kind = getattr(getattr(webview, "FileDialog", None), "SAVE", None) or webview.SAVE_DIALOG
        target = self._window.create_file_dialog(kind, save_filename="fragmentos.md")
        if not target:
            return None
        target = target[0] if isinstance(target, (list, tuple)) else target
        with open(target, "w", encoding="utf-8") as f:
            f.write(text)
        return target
