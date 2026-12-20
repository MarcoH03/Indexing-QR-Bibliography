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

from . import config, db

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
    pass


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

    def wait(self, kind, rpm, tokens=0, tpm=0):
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
            time.sleep(min(sleep_for, 5))


_limiter = RateLimiter()
_upload_lock = threading.Lock()


def _ascii(text):
    return unicodedata.normalize("NFKD", text or "").encode("ascii", "ignore").decode() or "articulo"


def _retry_delay(exc):
    """Lee el 'retryDelay' que Gemini incluye en los errores 429."""
    try:
        text = json.dumps(getattr(exc, "details", None) or {})
    except (TypeError, ValueError):
        text = str(exc)
    m = re.search(r'"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"', text)
    return float(m.group(1)) if m else None


def friendly_error(exc):
    code = getattr(exc, "code", None)
    msg = getattr(exc, "message", None) or str(exc)
    if code in (401, 403) or "API key not valid" in msg or "API_KEY_INVALID" in msg:
        return "La clave de la API de Gemini no es válida o no tiene permisos. Revísala en Ajustes."
    if code == 404:
        return f"Modelo o archivo no encontrado ({msg}). Elige otro modelo en Ajustes."
    if code == 429:
        return "Se alcanzó el límite de uso de la API de Gemini (cuota). Espera un poco o revisa tu plan."
    if code in (500, 502, 503, 504):
        return "Los servidores de Gemini están saturados ahora mismo. Inténtalo de nuevo en un momento."
    return f"Error de Gemini: {msg}"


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
            raise GeminiError("Falta el paquete google-genai. Reinstala la app.")
        key = config.get_api_key()
        if not key:
            raise GeminiError("No hay clave de la API de Gemini. Añádela en Ajustes.")
        if self._client is None or self._client_key != key:
            self._client = genai.Client(api_key=key)
            self._client_key = key
        return self._client

    def available(self):
        return genai is not None and bool(config.get_api_key())

    def _call(self, kind, fn, tokens=0, attempts=6, cancel=None):
        s = self.settings
        rpm = int(s.get("rpm_embed" if kind == "embed" else "rpm_generate") or 0)
        tpm = int(s.get("tpm_embed") or 0) if kind == "embed" else 0
        delay = 4.0
        for attempt in range(attempts):
            if cancel is not None and cancel.is_set():
                raise GeminiError("Cancelado")
            _limiter.wait(kind, rpm, tokens, tpm)
            try:
                return fn()
            except Exception as exc:  # noqa: BLE001
                code = getattr(exc, "code", None)
                retryable = code in (429, 500, 502, 503, 504) or isinstance(exc, (ConnectionError, TimeoutError))
                if genai_errors is not None and isinstance(exc, genai_errors.APIError) and not retryable:
                    raise GeminiError(friendly_error(exc)) from exc
                if not retryable or attempt == attempts - 1:
                    if genai_errors is not None and isinstance(exc, genai_errors.APIError):
                        raise GeminiError(friendly_error(exc)) from exc
                    raise GeminiError(f"Error de conexión con Gemini: {exc}") from exc
                wait = _retry_delay(exc) or delay
                end = time.monotonic() + min(wait, 120)
                while time.monotonic() < end:
                    if cancel is not None and cancel.is_set():
                        raise GeminiError("Cancelado")
                    time.sleep(0.5)
                delay = min(delay * 2, 90)

    def list_models(self):
        client = self.client()
        result = []
        for m in self._call("meta", lambda: list(client.models.list())):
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

    # -- archivos --------------------------------------------------------------
    def ensure_file(self, paper_id, cancel=None):
        """Sube el PDF a la API de archivos (dura 48 h) y reutiliza la subida."""
        with db.session() as conn:
            row = conn.execute("SELECT path, filename, file_uri, file_name, file_expires FROM papers WHERE id=?",
                               (paper_id,)).fetchone()
        if row is None:
            raise GeminiError("Artículo no encontrado")
        if row["file_uri"] and row["file_expires"]:
            try:
                expires = datetime.fromisoformat(row["file_expires"])
                if expires - datetime.now(timezone.utc) > timedelta(hours=2):
                    return row["file_uri"]
            except ValueError:
                pass
        path = row["path"]
        if not path or not os.path.exists(path):
            raise GeminiError("No se encuentra el PDF en el disco. Vuelve a escanear la carpeta.")
        if os.path.getsize(path) > MAX_UPLOAD_BYTES:
            return None
        client = self.client()
        with _upload_lock:
            def upload():
                with open(path, "rb") as f:
                    return client.files.upload(file=f, config={
                        "mime_type": "application/pdf",
                        "display_name": _ascii(row["filename"])[:120]})
            uploaded = self._call("meta", upload, cancel=cancel)
            for _ in range(60):
                state = str(getattr(uploaded, "state", "") or "")
                if "PROCESSING" not in state:
                    break
                time.sleep(2)
                uploaded = self._call("meta", lambda: client.files.get(name=uploaded.name))
            if "FAILED" in str(getattr(uploaded, "state", "")):
                raise GeminiError("Gemini no pudo procesar el PDF.")
        expires = uploaded.expiration_time or (datetime.now(timezone.utc) + timedelta(hours=47))
        if expires.tzinfo is None:
            expires = expires.replace(tzinfo=timezone.utc)
        with db.session() as conn:
            conn.execute("UPDATE papers SET file_uri=?, file_name=?, file_expires=? WHERE id=?",
                         (uploaded.uri, uploaded.name, expires.isoformat(), paper_id))
        return uploaded.uri

    def invalidate_file(self, paper_id):
        with db.session() as conn:
            conn.execute("UPDATE papers SET file_uri=NULL, file_name=NULL, file_expires=NULL WHERE id=?",
                         (paper_id,))

    def with_file_retry(self, paper_id, fn):
        """Si Gemini ya no tiene el PDF subido (caducó), lo vuelve a subir y reintenta."""
        try:
            return fn()
        except GeminiError as exc:
            cause = exc.__cause__
            code = getattr(cause, "code", None)
            text = str(getattr(cause, "message", "") or exc)
            if code in (400, 403, 404) and "file" in text.lower():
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
        return self.with_file_retry(paper_id, lambda: self._analyze_paper(paper_id, cancel))

    def _analyze_paper(self, paper_id, cancel=None):
        s = self.settings
        lang = s.get("summary_language", "same")
        lang_rule = {
            "es": "Escribe todos los campos de texto en español.",
            "en": "Write every text field in English.",
        }.get(lang, "Escribe los campos de texto en el mismo idioma que el artículo.")
        prompt = (
            "Analiza el artículo científico adjunto (incluidas sus figuras y tablas) y rellena el esquema.\n"
            "- authors: lista de autores.\n"
            "- keywords: entre 10 y 25 términos: fenómenos físicos, sistemas y materiales, modelos, técnicas "
            "teóricas o experimentales, magnitudes calculadas o medidas. Incluye temas secundarios, no solo el principal.\n"
            "- summary: resumen de 4-6 frases.\n"
            "- problem: el problema científico que intentan resolver.\n"
            "- method: cómo lo abordan (modelo, aproximaciones, técnicas, parámetros).\n"
            "- results: resultados principales Y secundarios, concretos (tendencias, valores, dependencias).\n"
            "- figures: una entrada por CADA figura y tabla. Describe qué magnitud se representa frente a cuál "
            "(p. ej. 'conductancia G frente al acoplamiento espín-órbita de Rashba α para distintos flujos'), "
            "qué parámetros varían y qué se concluye. Esto se usará para buscar artículos por su contenido.\n"
            "Sé específico y técnico. Usa notación LaTeX entre $...$ si hace falta. " + lang_rule
        )
        parts = self._paper_parts(paper_id, cancel=cancel) + [types.Part.from_text(text=prompt)]
        client = self.client()
        model = s.get("index_model") or config.DEFAULT_SETTINGS["index_model"]
        cfg = types.GenerateContentConfig(
            response_mime_type="application/json",
            response_schema=PaperInfo,
            temperature=0.2,
        )
        response = self._call("generate", lambda: client.models.generate_content(
            model=model, contents=[types.Content(role="user", parts=parts)], config=cfg), cancel=cancel)
        info = getattr(response, "parsed", None)
        if info is None:
            try:
                info = PaperInfo.model_validate_json(response.text or "")
            except Exception as exc:  # noqa: BLE001
                raise GeminiError(f"Gemini devolvió una respuesta que no se pudo interpretar: {exc}")
        if isinstance(info, dict):
            info = PaperInfo.model_validate(info)
        return info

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

        text = self._call("generate", run, attempts=3, cancel=cancel)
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
            resp = self._call("embed", run, tokens=tokens, cancel=cancel)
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
            model=model, contents=prompt, config=cfg))
        parsed = getattr(resp, "parsed", None)
        if parsed is None:
            parsed = VerdictList.model_validate_json(resp.text or "{}")
        return [v.model_dump() for v in parsed.verdicts]


service = GeminiService()
