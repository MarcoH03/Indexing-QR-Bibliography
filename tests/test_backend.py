"""Pruebas del motor sin interfaz ni red (Gemini simulado).

    python -m unittest discover -s tests
"""

import json
import os
import shutil
import sys
import tempfile
import threading
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

TMP = tempfile.mkdtemp(prefix="biblio-test-")
os.environ["BIBLIO_DATA_DIR"] = os.path.join(TMP, "data")
os.environ["GEMINI_API_KEY"] = "test-key"

import numpy as np  # noqa: E402
import pymupdf  # noqa: E402

from bibliografia import api as api_mod, chats, db, diagnostics, gemini, processing, scanner, search  # noqa: E402

VOCAB = ["conductancia", "espín", "órbita", "rashba", "anillo", "cuántico", "superconductor",
         "grafeno", "fonón", "láser", "aharonov", "bohm", "flujo", "temperatura"]


def fake_vector(text):
    t = text.lower()
    v = np.array([t.count(w) for w in VOCAB], dtype=np.float32) + 0.01
    return list(v)


class FakeService(gemini.GeminiService):
    def available(self):
        return True

    fail_next = None  # diagnóstico que debe devolver el próximo análisis

    def prepare_file(self, paper_id, cancel=None):
        return {"uri": "https://fake/files/1", "uploaded": True, "size": 1000, "seconds": 0.1}

    def embed(self, texts, task_type, cancel=None):
        return [fake_vector(t) for t in texts]

    def analyze_paper(self, paper_id, cancel=None):
        if self.fail_next:
            info, self.fail_next = self.fail_next, None
            raise gemini.GeminiError(info)
        with db.session() as conn:
            row = conn.execute("SELECT filename FROM papers WHERE id=?", (paper_id,)).fetchone()
        return gemini.PaperInfo(
            title="Título de " + row["filename"], authors=["A. Uno", "B. Dos"], year="2020", venue="PRB",
            doi="", language="es", keywords=["anillos cuánticos"], summary="Resumen.",
            problem="P", method="M", results="R",
            figures=[gemini.FigureInfo(label="Fig. 2", description="conductancia frente a rashba espín órbita")]
            if "anillo" in row["filename"] else [])

    def chat_stream(self, paper, messages, on_chunk, cancel=None):
        on_chunk(None)
        for piece in ["La respuesta ", "es $E=mc^2$."]:
            on_chunk(piece)
        return "La respuesta es $E=mc^2$.", "modelo-falso"


def make_pdf(path, pages):
    doc = pymupdf.open()
    for text in pages:
        page = doc.new_page()
        page.insert_text((72, 72), text, fontsize=11)
    doc.save(path)
    doc.close()


class BackendTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        fake = FakeService()
        processing.service = fake
        api_mod.service = fake
        cls.lib = os.path.join(TMP, "Bibliografía")
        os.makedirs(os.path.join(cls.lib, "Tema A"))
        long_text = "conductancia en anillo cuantico con espin orbita rashba. " * 30
        make_pdf(os.path.join(cls.lib, "Tema A", "anillo rashba.pdf"), [long_text, "otra pagina flujo aharonov bohm " * 20])
        make_pdf(os.path.join(cls.lib, "grafeno fonones.pdf"), ["grafeno fonon temperatura " * 40])
        already = os.path.join(cls.lib, "ya organizado")
        os.makedirs(already)
        make_pdf(os.path.join(already, "ya organizado.pdf"), ["laser superconductor " * 40])
        with open(os.path.join(cls.lib, "data.json"), "w") as f:
            json.dump([{"PDF_Name": "grafeno fonones.pdf", "Title": " Fonones en grafeno ",
                        "Authors": "X", "Keywords": "grafeno", "Problem": "p", "Method": "m",
                        "Results": "r"}], f)
        cls.api = api_mod.Api()

    def wait_jobs(self):
        import time
        for _ in range(200):
            snap = self.api._jobs.snapshot()
            if not snap["running"] and snap["queued"] == 0 and self.api._jobs.q.unfinished_tasks == 0:
                time.sleep(0.2)
                snap = self.api._jobs.snapshot()
                if not snap["running"] and snap["queued"] == 0:
                    return snap
            time.sleep(0.1)
        self.fail("los trabajos no terminaron")

    def test_full_flow(self):
        r = self.api.add_root(self.lib, "QR")
        self.assertTrue(r["ok"], r)
        self.wait_jobs()
        # 1) organización en carpetas propias
        self.assertTrue(os.path.exists(os.path.join(self.lib, "Tema A", "anillo rashba", "anillo rashba.pdf")))
        self.assertTrue(os.path.exists(os.path.join(self.lib, "grafeno fonones", "grafeno fonones.pdf")))
        self.assertTrue(os.path.exists(os.path.join(self.lib, "ya organizado", "ya organizado.pdf")))
        self.assertFalse(os.path.exists(os.path.join(self.lib, "ya organizado", "ya organizado", "ya organizado.pdf")))

        papers = self.api.get_papers()["data"]
        self.assertEqual(len(papers), 3)
        by_file = {p["filename"]: p for p in papers}
        legacy = by_file["grafeno fonones.pdf"]
        self.assertEqual(legacy["title"], "Fonones en grafeno")
        self.assertEqual(legacy["meta_status"], "legacy")
        self.assertEqual(by_file["anillo rashba.pdf"]["meta_status"], "done")
        self.assertTrue(all(p["embed_status"] == "done" for p in papers))

        # 2) re-escanear no duplica ni vuelve a mover
        self.api.start_scan()
        self.wait_jobs()
        self.assertEqual(len(self.api.get_papers()["data"]), 3)

        # 3) mover un archivo a mano: se re-enlaza por su huella
        src = os.path.join(self.lib, "grafeno fonones")
        dst_parent = os.path.join(self.lib, "Tema A")
        shutil.move(src, os.path.join(dst_parent, "grafeno fonones"))
        self.api.start_scan()
        self.wait_jobs()
        papers = self.api.get_papers()["data"]
        self.assertEqual(len(papers), 3)
        self.assertIn(os.path.join("Tema A", "grafeno fonones"), [p for p in papers if p["filename"] == "grafeno fonones.pdf"][0]["path"])

        # 4) búsquedas
        quick = self.api.search("fonones", "quick")["data"]
        self.assertEqual(quick[0]["filename"], "grafeno fonones.pdf")
        full = self.api.search('"aharonov bohm"', "fulltext")["data"]
        self.assertEqual(full[0]["filename"], "anillo rashba.pdf")
        self.assertEqual(full[0]["passages"][0]["page"], 2)
        sem = self.api.search("conductancia vs espín órbita rashba", "semantic")["data"]
        self.assertEqual(sem[0]["filename"], "anillo rashba.pdf")
        self.assertTrue(any(p["kind"] == "figure" for p in sem[0]["passages"]) or sem[0]["passages"])

        # 5) listas
        lst = self.api.create_list("Tesis")["data"]
        pid = by_file["anillo rashba.pdf"]["id"]
        self.api.set_paper_list(pid, lst["id"], True)
        in_list = self.api.get_papers({"list_id": lst["id"]})["data"]
        self.assertEqual([p["id"] for p in in_list], [pid])

        # 6) chat guardado en la carpeta del artículo
        chat = self.api.new_chat(pid)["data"]
        res = self.api.send_message(pid, chat, "¿Qué es la interacción espín-órbita?", "r1")["data"]
        self.assertEqual(res["message"]["text"], "La respuesta es $E=mc^2$.")
        chat_dir = os.path.join(self.lib, "Tema A", "anillo rashba", "chats")
        files = sorted(os.listdir(chat_dir))
        self.assertEqual(len(files), 2)  # .json y .md
        res2 = self.api.send_message(pid, res["chat"], "Otra pregunta", "r2")["data"]
        self.assertEqual(len(res2["chat"]["messages"]), 4)
        listed = self.api.list_chats(pid)["data"]
        self.assertEqual(listed[0]["n_messages"], 4)
        self.assertEqual(listed[0]["title"], "¿Qué es la interacción espín-órbita?")
        regen = self.api.send_message(pid, res2["chat"], None, "r3", True)["data"]
        self.assertEqual(len(regen["chat"]["messages"]), 4)
        self.assertEqual(len(self.api.recent_chats()["data"]), 1)

        # 7) fragmentos
        sid = self.api.save_snippet({"title": "Definición de espín-órbita", "kind": "Definición",
                                     "tags": "tesis, espín", "content": "Es el acoplamiento $\\vec L\\cdot\\vec S$",
                                     "paper_id": pid, "chat_id": chat["id"], "message_id": "m1"})["data"]
        self.assertTrue(sid)
        self.assertEqual(len(self.api.search_snippets("espin")["data"]), 1)
        self.assertEqual(len(self.api.search_snippets("", "Definición")["data"]), 1)
        self.assertEqual(len(self.api.search_snippets("", "", "tesis")["data"]), 1)
        self.assertEqual(len(self.api.search_snippets("", "", "tes")["data"]), 0)
        facets = self.api.snippet_facets()["data"]
        self.assertIn(["Definición", 1], [list(k) for k in facets["kinds"]])

        # 8) edición de metadatos
        self.api.update_paper(pid, {"title": "Nuevo título", "keywords": "x"})
        self.assertEqual(self.api.get_paper(pid)["data"]["title"], "Nuevo título")
        self.assertEqual(self.api.get_paper(pid)["data"]["embed_status"], "pending")

        state = self.api.get_state()["data"]
        self.assertEqual(state["counts"]["total"], 3)

    def test_failures_are_diagnosed(self):
        fake = processing.service
        lib = os.path.join(TMP, "Fallos")
        os.makedirs(lib)
        for name in ("uno", "dos", "tres"):
            make_pdf(os.path.join(lib, name + ".pdf"), [name + " texto de prueba " * 30])
        settings_before = dict(api_mod.config.load_settings())
        api_mod.config.save_settings({"auto_process": False})
        root = None
        try:
            root = self.api.add_root(lib, "Fallos")["data"]
            self.wait_jobs()
            ids = [p["id"] for p in self.api.get_papers({"root_id": root["id"]})["data"]]
            counts = self.api.status_counts({"root_id": root["id"]})["data"]
            self.assertEqual(counts["pending"], 3)

            # 1) un PDF que Gemini rechaza: se registra la causa y se sigue con el resto
            fake.fail_next = diagnostics.make("blocked", message="Bloqueado por recitación", raw="finish_reason=RECITATION")
            self.api._jobs.submit("process", ids)
            self.wait_jobs()
            counts = self.api.status_counts({"root_id": root["id"]})["data"]
            self.assertEqual((counts["error"], counts["analyzed"]), (1, 2))
            failed = self.api.get_papers({"root_id": root["id"], "status": "error"})["data"]
            self.assertEqual(len(failed), 1)
            paper = self.api.get_paper(failed[0]["id"])["data"]
            self.assertEqual(paper["error_kind"], "blocked")
            self.assertEqual(paper["error_step"], "analysis")
            self.assertEqual(paper["error_detail"]["raw"], "finish_reason=RECITATION")
            self.assertTrue(any(not e["ok"] for e in paper["log"]))
            proc = self.api.get_processing()["data"]
            self.assertEqual(proc["groups"][0]["kind"], "blocked")
            self.assertEqual(proc["job"]["last_run"]["failed"], 1)

            # 2) reintentar: ahora funciona y el error desaparece
            self.assertEqual(self.api.retry_failed("blocked")["data"], 1)
            self.wait_jobs()
            paper = self.api.get_paper(failed[0]["id"])["data"]
            self.assertEqual((paper["meta_status"], paper["error_kind"]), ("done", ""))

            # 3) cuota diaria agotada: se pausa el proceso con el motivo
            self.api.reanalyze(None, "legacy")
            self.wait_jobs()
            with db.session() as conn:
                conn.execute("UPDATE papers SET meta_status='pending', embed_status='pending' WHERE root_id=?",
                             (root["id"],))
            fake.fail_next = diagnostics.make("quota_day", raw="GenerateRequestsPerDay")
            self.api._jobs.submit("process", None)
            self.wait_jobs()
            job = self.api.get_job()["data"]
            self.assertEqual(job["paused"]["kind"], "quota_day")
            self.assertEqual(job["last_run"]["ok"], 0)
        finally:
            api_mod.config.save_settings({"auto_process": settings_before["auto_process"]})
            if root:
                self.api.remove_root(root["id"])

    def test_classify(self):
        class FakeAPIError(Exception):
            def __init__(self, code, message, details):
                super().__init__(message)
                self.code, self.message, self.details, self.status = code, message, details, None
        day = FakeAPIError(429, "Quota exceeded", {"error": {"details": [
            {"violations": [{"quotaId": "GenerateRequestsPerDayPerProjectPerModel-FreeTier", "quotaValue": "20"}]},
            {"retryDelay": "41s"}]}})
        info = diagnostics.classify(day, model="gemini-x")
        self.assertEqual(info["kind"], "quota_day")
        self.assertTrue(info["stop"])
        self.assertIn("20", info["message"])
        minute = FakeAPIError(429, "Quota exceeded", {"error": {"details": [{"retryDelay": "12s"}]}})
        info = diagnostics.classify(minute)
        self.assertEqual((info["kind"], info["retry_after"]), ("rate_limit", 12.0))
        self.assertEqual(diagnostics.classify(FakeAPIError(400, "API key not valid", {}))["kind"], "auth")
        self.assertEqual(diagnostics.classify(FakeAPIError(404, "models/x is not found", {}))["kind"], "model")
        self.assertEqual(diagnostics.classify(FakeAPIError(400, "The input token count exceeds the maximum", {}))["kind"], "tokens")
        self.assertEqual(diagnostics.classify(FakeAPIError(503, "overloaded", {}))["kind"], "server")

        class ConnectError(Exception):
            pass

        class ReadTimeout(Exception):
            pass
        self.assertEqual(diagnostics.classify(ConnectError("boom"))["kind"], "network")
        self.assertEqual(diagnostics.classify(ReadTimeout("slow"))["kind"], "timeout")

    def test_call_retries_then_reports(self):
        svc = gemini.GeminiService()
        calls = []

        class Err(Exception):
            code, message, details, status = 503, "overloaded", {}, None

        def fn():
            calls.append(1)
            if len(calls) < 2:
                raise Err()
            return "ok"
        gemini.GeminiService.ATTEMPTS = dict(gemini.GeminiService.ATTEMPTS)
        old_sleep = gemini._sleep
        gemini._sleep = lambda *a, **k: None
        try:
            self.assertEqual(svc._call("meta", fn), "ok")
            calls.clear()

            def always():
                raise Err()
            with self.assertRaises(gemini.GeminiError) as ctx:
                svc._call("meta", always)
            self.assertEqual(ctx.exception.info["kind"], "server")
            self.assertEqual(ctx.exception.info["attempts"], 4)
        finally:
            gemini._sleep = old_sleep

    def test_fts_query_is_safe(self):
        self.assertEqual(db.fts_query('spin-orbit "Rashba coupling" AND ('),
                         '"Rashba coupling" "spin"* "orbit"* "AND"*')
        self.assertIsNone(db.fts_query('"" ()'))

    def test_chunks(self):
        pages = [(1, "Intro " * 500), (2, "Resultados " * 300), (3, "References\n[1] A. B.")]
        chunks = scanner.make_chunks(pages)
        self.assertTrue(chunks)
        self.assertFalse(any("[1] A. B." in c for _, c in chunks))


if __name__ == "__main__":
    unittest.main()
