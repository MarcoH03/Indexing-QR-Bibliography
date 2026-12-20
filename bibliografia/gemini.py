"""Conexión con Gemini usando el SDK nuevo de Google (paquete `google-genai`).

El SDK antiguo (`google-generativeai`, `genai.configure`, `GenerativeModel`)
quedó obsoleto y los modelos gemini-1.5 ya no existen. Aquí se usa
`genai.Client`, la API de archivos (para enviar el PDF completo, con sus
figuras) y salida estructurada en JSON.
"""

import json
import os
import re
import threading
import time
import unicodedata
from collections import deque
from datetime import datetime, timedelta, timezone
from typing import List

from pydantic import BaseModel, Field

from contextlib import contextmanager

from . import config, db, diagnostics

try:
    from google import genai
    from google.genai import errors as genai_errors
    from google.genai import types
except ImportError:  # pragma: no cover - se informa en la interfaz
    genai = None
    genai_errors = None
    types = None

MAX_UPLOAD_BYTES = 48 * 1024 * 1024  # la API de archivos acepta PDFs de hasta 50 MB


class GeminiError(Exception):
    """Error con diagnóstico: str(exc) es el mensaje y exc.info el detalle."""

    def __init__(self, info_or_message, **extra):
        if isinstance(info_or_message, dict):
            info = dict(info_or_message)
        else:
            info = diagnostics.make(extra.pop("kind", "unknown"), message=str(info_or_message),
                                    raw=str(info_or_message))
        info.update(extra)
        self.info = info
        super().__init__(info.get("message") or info.get("title") or "Error")


_tls = threading.local()


@contextmanager
def reporting(callback):
    """Mientras dure, los avisos de espera/reintento se envían a `callback(texto)`."""
    previous = getattr(_tls, "reporter", None)
    _tls.reporter = callback
    try:
        yield
    finally:
        _tls.reporter = previous


def report(text):
    callback = getattr(_tls, "reporter", None)
    if callback:
        try:
            callback(text)
        except Exception:  # noqa: BLE001
            pass


def _sleep(seconds, cancel, label):
    end = time.monotonic() + seconds
    while True:
        left = end - time.monotonic()
        if left <= 0:
            return
        if cancel is not None and cancel.is_set():
            raise GeminiError(diagnostics.make("cancelled"))
        report(f"{label} (quedan {int(left) + 1} s)")
        time.sleep(min(1.0, left))


# ---------------------------------------------------------------------------
# Esquemas de salida estructurada
# ---------------------------------------------------------------------------

class FigureInfo(BaseModel):
    label: str = Field(description="Etiqueta, p. ej. 'Fig. 3' o 'Tabla 1'")
    description: str = Field(description="Qué se representa frente a qué (ejes, variables, parámetros, sistema) y qué muestra")


class PaperInfo(BaseModel):
    title: str
    authors: List[str]
    year: str = Field(description="Año de publicación o '' si no aparece")
    venue: str = Field(description="Revista, congreso o repositorio (arXiv...) o ''")
    doi: str = Field(description="DOI o identificador arXiv, o ''")
    language: str = Field(description="Idioma del artículo: 'es', 'en', ...")
    keywords: List[str]
    summary: str
    problem: str
    method: str
    results: str
    figures: List[FigureInfo]


class Verdict(BaseModel):
    paper_id: int
    relevant: bool
    confidence: str = Field(description="alta, media o baja")
    explanation: str


class VerdictList(BaseModel):
    verdicts: List[Verdict]


# ---------------------------------------------------------------------------
# Limitador de ritmo sencillo (el nivel gratuito limita peticiones/minuto)
# ---------------------------------------------------------------------------

class RateLimiter:
    def __init__(self):
        self.lock = threading.Lock()
        self.calls = {}

    def wait(self, kind, rpm, tokens=0, tpm=0, cancel=None):
        if rpm <= 0 and tpm <= 0:
            return
        while True:
            with self.lock:
                q = self.calls.setdefault(kind, deque())
                t = time.monotonic()
                while q and t - q[0][0] > 60:
                    q.popleft()
                used_tokens = sum(n for _, n in q)
                ok_rpm = rpm <= 0 or len(q) < rpm
                ok_tpm = tpm <= 0 or not q or used_tokens + tokens <= tpm
                if ok_rpm and ok_tpm:
                    q.append((t, tokens))
                    return
                sleep_for = max(0.5, 60 - (t - q[0][0]) + 0.1)
            limit = f"{rpm} peticiones/min" if not ok_rpm else f"{tpm} tokens/min"
            _sleep(min(sleep_for, 5), cancel, f"Esperando turno: límite configurado de {limit}")


_limiter = RateLimiter()
_upload_lock = threading.Lock()


def _ascii(text):
    return unicodedata.normalize("NFKD", text or "").encode("ascii", "ignore").decode() or "articulo"


def _usage(response, model):
    meta = getattr(response, "usage_metadata", None)
    usage = {"model": model}
    if meta is not None:
        usage.update(
            prompt_tokens=getattr(meta, "prompt_token_count", None),
            output_tokens=getattr(meta, "candidates_token_count", None),
            thinking_tokens=getattr(meta, "thoughts_token_count", None),
            total_tokens=getattr(meta, "total_token_count", None),
        )
    cands = getattr(response, "candidates", None) or []
    if cands:
        usage["finish_reason"] = str(getattr(cands[0], "finish_reason", "") or "").replace("FinishReason.", "")
    return usage


def _response_problem(response):
    """Detecta respuestas bloqueadas, cortadas o vacías (no lanzan excepción)."""
    feedback = getattr(response, "prompt_feedback", None)
    block = getattr(feedback, "block_reason", None) if feedback else None
    if block:
        return diagnostics.make("blocked", raw=f"block_reason={block} {getattr(feedback, 'block_reason_message', '') or ''}")
    cands = getattr(response, "candidates", None) or []
    if not cands:
        return diagnostics.make("parse", message="Gemini devolvió una respuesta vacía.", raw="sin candidatos")
    reason = str(getattr(cands[0], "finish_reason", "") or "").replace("FinishReason.", "")
    if reason in ("MAX_TOKENS",):
        return diagnostics.make("truncated", raw=f"finish_reason={reason}")
    if reason in ("SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "OTHER", "LANGUAGE"):
        msg = ("Gemini bloqueó la respuesta por «recitación» (copiaba texto literal del artículo)."
               if reason == "RECITATION" else f"Gemini bloqueó la respuesta (motivo: {reason}).")
        return diagnostics.make("blocked", message=msg, raw=f"finish_reason={reason}")
    return None


class GeminiService:
    def __init__(self):
        self._client = None
        self._client_key = None

    # -- configuración -------------------------------------------------------
    @property
    def settings(self):
        return config.load_settings()

    def client(self):
        if genai is None:
            raise GeminiError(diagnostics.make("unknown", message="Falta el paquete google-genai. Reinstala la app."))
        key = config.get_api_key()
        if not key:
            raise GeminiError(diagnostics.make("auth", message="No hay clave de la API de Gemini. Añádela en Ajustes."))
        timeout = int(self.settings.get("request_timeout") or 300)
        signature = (key, timeout)
        if self._client is None or self._client_key != signature:
            # Sin límite de tiempo, una conexión que se corta deja la petición colgada para siempre.
            self._client = genai.Client(api_key=key, http_options=types.HttpOptions(timeout=timeout * 1000))
            self._client_key = signature
        return self._client

    def available(self):
        return genai is not None and bool(config.get_api_key())

    # Cuántas veces se intenta cada tipo de error antes de darlo por perdido.
    ATTEMPTS = {"rate_limit": 6, "server": 4, "network": 3, "timeout": 2}

    def _call(self, kind, fn, tokens=0, cancel=None, model=None):
        """Ejecuta una petición con límite de ritmo, reintentos y diagnóstico."""
        s = self.settings
        counts = {}
        delay = 5.0
        while True:
            if cancel is not None and cancel.is_set():
                raise GeminiError(diagnostics.make("cancelled"))
            if kind == "generate":
                _limiter.wait(kind, int(s.get("rpm_generate") or 0), cancel=cancel)
            elif kind == "embed":
                _limiter.wait(kind, int(s.get("rpm_embed") or 0), tokens, int(s.get("tpm_embed") or 0), cancel=cancel)
            try:
                return fn()
            except GeminiError:
                raise
            except Exception as exc:  # noqa: BLE001
                info = diagnostics.classify(exc, model=model)
                k = info["kind"]
                counts[k] = counts.get(k, 0) + 1
                info["attempts"] = counts[k]
                limit = self.ATTEMPTS.get(k, 1)
                if counts[k] >= limit:
                    if k in ("rate_limit", "network") and limit > 1:
                        info["stop"] = True  # persiste tras varios reintentos: afecta a todo
                    raise GeminiError(info) from exc
                wait = min(info.get("retry_after") or delay, 120)
                _sleep(wait, cancel, f"{info['title']} — reintento {counts[k]}/{limit - 1}")
                delay = min(delay * 2, 90)

    def list_models(self):
        client = self.client()
        result = []
        for m in self._call("meta", lambda: list(client.models.list())):  # noqa: B023
            name = (m.name or "").replace("models/", "")
            actions = m.supported_actions or []
            result.append({
                "name": name,
                "display_name": m.display_name or name,
                "generate": "generateContent" in actions,
                "embed": "embedContent" in actions or "batchEmbedContents" in actions,
                "input_tokens": m.input_token_limit,
            })
        result.sort(key=lambda r: r["name"])
        return result

    def ping(self, model):
        """Petición mínima para comprobar que el modelo responde (gasta 1 petición de cuota)."""
        client = self.client()
        resp = self._call("generate", lambda: client.models.generate_content(
            model=model, contents="Responde solo con la palabra: OK",
            config=types.GenerateContentConfig(max_output_tokens=1024, temperature=0)), model=model)
        return (resp.text or "").strip()[:40] or "(vacío)"

    # -- archivos --------------------------------------------------------------
    def prepare_file(self, paper_id, cancel=None):
        """Sube el PDF a la API de archivos (dura 48 h) y reutiliza la subida.

        Devuelve {"uri", "uploaded", "size", "seconds"}. uri es None si el PDF es
        demasiado grande y hay que usar el texto extraído."""
        with db.session() as conn:
            row = conn.execute("SELECT path, filename, file_uri, file_name, file_expires FROM papers WHERE id=?",
                               (paper_id,)).fetchone()
        if row is None:
            raise GeminiError(diagnostics.make("pdf", message="Artículo no encontrado en la base de datos"))
        path = row["path"]
        if row["file_uri"] and row["file_expires"]:
            try:
                expires = datetime.fromisoformat(row["file_expires"])
                if expires - datetime.now(timezone.utc) > timedelta(hours=2):
                    return {"uri": row["file_uri"], "uploaded": False, "size": 0, "seconds": 0}
            except ValueError:
                pass
        if not path or not os.path.exists(path):
            raise GeminiError(diagnostics.make(
                "pdf", message="No se encuentra el PDF en el disco (¿se movió o borró?). Vuelve a escanear la carpeta.",
                raw=path or ""))
        size = os.path.getsize(path)
        if size > MAX_UPLOAD_BYTES:
            return {"uri": None, "uploaded": False, "size": size, "seconds": 0}
        client = self.client()
        t0 = time.monotonic()
        upload_timeout = max(600, int(self.settings.get("request_timeout") or 300)) * 1000
        with _upload_lock:
            report(f"Subiendo PDF ({size / 1e6:.1f} MB)")

            def upload():
                with open(path, "rb") as f:
                    return client.files.upload(file=f, config={
                        "mime_type": "application/pdf",
                        "display_name": _ascii(row["filename"])[:120],
                        "http_options": {"timeout": upload_timeout}})
            uploaded = self._call("meta", upload, cancel=cancel)
            for i in range(90):
                state = str(getattr(uploaded, "state", "") or "")
                if "PROCESSING" not in state:
                    break
                _sleep(2, cancel, "Gemini está procesando el PDF")
                uploaded = self._call("meta", lambda: client.files.get(name=uploaded.name))  # noqa: B023
            state = str(getattr(uploaded, "state", ""))
            if "FAILED" in state or "PROCESSING" in state:
                err = getattr(uploaded, "error", None)
                raise GeminiError(diagnostics.make(
                    "pdf", message="Gemini no pudo procesar el PDF (¿protegido con contraseña o dañado?).",
                    raw=f"estado={state} {err or ''}"))
        expires = uploaded.expiration_time or (datetime.now(timezone.utc) + timedelta(hours=47))
        if expires.tzinfo is None:
            expires = expires.replace(tzinfo=timezone.utc)
        with db.session() as conn:
            conn.execute("UPDATE papers SET file_uri=?, file_name=?, file_expires=? WHERE id=?",
                         (uploaded.uri, uploaded.name, expires.isoformat(), paper_id))
        return {"uri": uploaded.uri, "uploaded": True, "size": size, "seconds": round(time.monotonic() - t0, 1)}

    def ensure_file(self, paper_id, cancel=None):
        return self.prepare_file(paper_id, cancel=cancel)["uri"]

    def invalidate_file(self, paper_id):
        with db.session() as conn:
            conn.execute("UPDATE papers SET file_uri=NULL, file_name=NULL, file_expires=NULL WHERE id=?",
                         (paper_id,))

    def with_file_retry(self, paper_id, fn):
        """Si Gemini ya no tiene el PDF subido (caducó), lo vuelve a subir y reintenta."""
        try:
            return fn()
        except GeminiError as exc:
            info = exc.info
            text = (info.get("raw") or "").lower()
            if info.get("code") in (400, 403, 404) and "file" in text:
                report("El PDF subido caducó; se vuelve a subir")
                self.invalidate_file(paper_id)
                return fn()
            raise

    def _paper_parts(self, paper_id, cancel=None, max_text_chars=400000):
        """Partes que representan el artículo: el PDF completo (con figuras)
        o, si es demasiado grande, su texto."""
        uri = self.ensure_file(paper_id, cancel=cancel)
        if uri:
            return [types.Part.from_uri(file_uri=uri, mime_type="application/pdf")]
        with db.session() as conn:
            rows = conn.execute("SELECT page, text FROM pages WHERE paper_id=? ORDER BY page",
                                (paper_id,)).fetchall()
        text = "\n".join(f"[Página {r['page']}]\n{r['text']}" for r in rows)[:max_text_chars]
        return [types.Part.from_text(text="Texto del artículo (PDF demasiado grande para adjuntarlo):\n" + text)]

    # -- análisis de un artículo ---------------------------------------------
    def analyze_paper(self, paper_id, cancel=None):
        """Devuelve (PaperInfo, uso) donde uso tiene tokens, modelo y motivo de fin."""
        return self.with_file_retry(paper_id, lambda: self._analyze_paper(paper_id, cancel))

    def _analysis_prompt(self, extra=""):
        lang = self.settings.get("summary_language", "same")
        lang_rule = {
            "es": "Escribe todos los campos de texto en español.",
            "en": "Write every text field in English.",
        }.get(lang, "Escribe los campos de texto en el mismo idioma que el artículo.")
        return (
            "Analiza el artículo científico adjunto (incluidas sus figuras y tablas) y rellena el esquema.\n"
            "- authors: lista de autores.\n"
            "- keywords: entre 10 y 25 términos: fenómenos físicos, sistemas y materiales, modelos, técnicas "
            "teóricas o experimentales, magnitudes calculadas o medidas. Incluye temas secundarios, no solo el principal.\n"
            "- summary: resumen de 4-6 frases.\n"
            "- problem: el problema científico que intentan resolver.\n"
            "- method: cómo lo abordan (modelo, aproximaciones, técnicas, parámetros).\n"
            "- results: resultados principales Y secundarios, concretos (tendencias, valores, dependencias).\n"
            "- figures: una entrada por CADA figura y tabla, de 1 a 3 frases. Describe qué magnitud se representa "
            "frente a cuál (p. ej. 'conductancia G frente al acoplamiento espín-órbita de Rashba α para distintos "
            "flujos'), qué parámetros varían y qué se concluye. Esto se usará para buscar artículos por su contenido.\n"
            "Redacta con tus propias palabras (no copies párrafos literales). Sé específico y técnico. "
            "Usa notación LaTeX entre $...$ si hace falta. " + lang_rule + extra
        )

    def _analyze_paper(self, paper_id, cancel=None):
        s = self.settings
        client = self.client()
        model = s.get("index_model") or config.DEFAULT_SETTINGS["index_model"]
        parts = self._paper_parts(paper_id, cancel=cancel)
        extra = ""
        last = None
        for attempt in range(3):
            report(f"Analizando con {model}" + (f" (intento {attempt + 1})" if attempt else ""))
            cfg = types.GenerateContentConfig(
                response_mime_type="application/json",
                response_schema=PaperInfo,
                temperature=0.2 if attempt == 0 else 0.6,
                max_output_tokens=24000,
            )
            contents = [types.Content(role="user", parts=parts + [types.Part.from_text(text=self._analysis_prompt(extra))])]
            response = self._call("generate", lambda: client.models.generate_content(  # noqa: B023
                model=model, contents=contents, config=cfg), cancel=cancel, model=model)
            usage = _usage(response, model)
            problem = _response_problem(response)
            if problem is None:
                info = getattr(response, "parsed", None)
                try:
                    if info is None:
                        info = PaperInfo.model_validate_json(response.text or "")
                    elif isinstance(info, dict):
                        info = PaperInfo.model_validate(info)
                    return info, usage
                except Exception as exc:  # noqa: BLE001
                    problem = diagnostics.make("parse", raw=f"{exc}; texto: {(response.text or '')[:400]}")
            problem.update(usage=usage, model=model)
            last = problem
            if problem["kind"] == "blocked":
                extra = (" IMPORTANTE: no reproduzcas texto literal del artículo; resume y parafrasea todo "
                         "con tus propias palabras.")
            elif problem["kind"] == "truncated":
                extra = " Sé breve: cada campo como máximo 4 frases y cada figura 1 frase."
            elif problem["kind"] != "parse":
                break
        raise GeminiError(last)

    # -- chat ------------------------------------------------------------------
    CHAT_SYSTEM = (
        "Eres un asistente de investigación en física que ayuda a un estudiante a entender a fondo un "
        "artículo científico (adjunto como PDF, con sus figuras). Eres paciente, riguroso y claro. "
        "Responde en el idioma en que te escriban. Cuando te refieras al artículo, cita la sección, "
        "ecuación, página o figura correspondiente. Si algo no está en el artículo, dilo y explica con "
        "tu propio conocimiento, indicándolo.\n"
        "Formato: usa Markdown (títulos cortos, listas, **negritas**). Escribe TODA la matemática en LaTeX: "
        "$...$ para fórmulas en línea y $$...$$ en su propia línea para ecuaciones destacadas. No pongas "
        "las fórmulas dentro de bloques de código. Usa bloques ```lenguaje para código."
    )

    def chat_stream(self, paper, messages, on_chunk, cancel=None):
        """Envía la conversación (con el PDF como contexto) y transmite la respuesta."""
        return self.with_file_retry(paper["id"], lambda: self._chat_stream(paper, messages, on_chunk, cancel))

    def _chat_stream(self, paper, messages, on_chunk, cancel=None):
        client = self.client()
        s = self.settings
        model = s.get("chat_model") or config.DEFAULT_SETTINGS["chat_model"]
        header = (
            f"Este es el artículo que estoy estudiando: «{paper.get('title') or paper.get('filename')}»"
            + (f" de {paper['authors']}" if paper.get("authors") else "")
            + ". Úsalo como contexto principal para responder a mis preguntas."
        )
        contents = [
            types.Content(role="user", parts=self._paper_parts(paper["id"], cancel=cancel)
                          + [types.Part.from_text(text=header)]),
            types.Content(role="model", parts=[types.Part.from_text(
                text="Entendido. He leído el artículo completo, incluidas las figuras. ¿Qué quieres saber?")]),
        ]
        for m in messages:
            role = "model" if m["role"] == "model" else "user"
            contents.append(types.Content(role=role, parts=[types.Part.from_text(text=m["text"])]))
        cfg = types.GenerateContentConfig(system_instruction=self.CHAT_SYSTEM)

        def run():
            pieces = []
            on_chunk(None)  # reinicia el texto mostrado si hay un reintento
            for chunk in client.models.generate_content_stream(model=model, contents=contents, config=cfg):
                if cancel is not None and cancel.is_set():
                    break
                text = getattr(chunk, "text", None)
                if text:
                    pieces.append(text)
                    on_chunk(text)
            return "".join(pieces)

        text = self._call("generate", run, cancel=cancel, model=model)
        return text, model

    # -- embeddings ------------------------------------------------------------
    def embed(self, texts, task_type, cancel=None):
        client = self.client()
        s = self.settings
        model = s.get("embed_model") or config.DEFAULT_SETTINGS["embed_model"]
        dim = int(s.get("embed_dim") or 768)
        vectors = []
        batch = 20
        for start in range(0, len(texts), batch):
            part = [t[:7000] for t in texts[start:start + batch]]
            tokens = sum(len(t) for t in part) // 4 + 1

            def run(part=part):
                cfg = types.EmbedContentConfig(task_type=task_type, output_dimensionality=dim)
                return client.models.embed_content(model=model, contents=part, config=cfg)
            report(f"Calculando embeddings ({min(start + batch, len(texts))}/{len(texts)} fragmentos)")
            resp = self._call("embed", run, tokens=tokens, cancel=cancel, model=model)
            vectors.extend(e.values for e in resp.embeddings)
        return vectors

    # -- verificación de búsquedas ---------------------------------------------
    def verify_candidates(self, query, candidates):
        client = self.client()
        model = self.settings.get("chat_model") or config.DEFAULT_SETTINGS["chat_model"]
        blocks = []
        for c in candidates:
            passages = "\n".join(f"  - (pág. {p['page']}) {p['text'][:700]}" for p in c.get("passages", []))
            blocks.append(
                f"[paper_id={c['id']}] {c.get('title','')}\nResumen: {c.get('summary','')[:1200]}\n"
                f"Resultados: {c.get('results','')[:1200]}\nFiguras: {c.get('figures_text','')[:1500]}\n"
                f"Pasajes:\n{passages}")
        prompt = (
            f"Búsqueda del usuario: «{query}»\n\n"
            "Para cada artículo candidato, decide si REALMENTE contiene lo que se busca (aunque no sea el tema "
            "principal del artículo). Explica en una o dos frases dónde aparece (sección, figura, página).\n\n"
            + "\n\n".join(blocks))
        cfg = types.GenerateContentConfig(response_mime_type="application/json",
                                          response_schema=VerdictList, temperature=0.1)
        resp = self._call("generate", lambda: client.models.generate_content(
            model=model, contents=prompt, config=cfg), model=model)
        parsed = getattr(resp, "parsed", None)
        if parsed is None:
            parsed = VerdictList.model_validate_json(resp.text or "{}")
        return [v.model_dump() for v in parsed.verdicts]


service = GeminiService()
