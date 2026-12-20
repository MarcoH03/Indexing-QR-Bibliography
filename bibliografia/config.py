"""Rutas de la aplicación, ajustes y almacenamiento de la clave de la API."""

import json
import os
import platform
import subprocess
import sys
import threading

APP_ID = "BibliografiaQR"
IS_MAC = platform.system() == "Darwin"

# Valores por defecto. Los nombres de modelo "-latest" son alias que Google
# mantiene apuntando al modelo vigente, así la app no se rompe cuando un
# modelo concreto se retira. En Ajustes se puede elegir cualquier otro.
DEFAULT_SETTINGS = {
    "chat_model": "gemini-flash-latest",
    "index_model": "gemini-flash-lite-latest",
    "embed_model": "gemini-embedding-001",
    "embed_dim": 768,
    "organize_on_scan": True,
    "summary_language": "same",  # same | es | en
    "rpm_generate": 8,  # peticiones por minuto para generación (nivel gratuito)
    "rpm_embed": 60,
    "tpm_embed": 25000,  # tokens por minuto para embeddings (nivel gratuito ~30k)
    "request_timeout": 300,  # segundos máximos de espera por respuesta de Gemini
    "auto_process": True,  # analizar con Gemini automáticamente tras escanear
    "scan_on_start": True,  # buscar PDFs nuevos al abrir la app
    "theme": "auto",
}

_lock = threading.Lock()


def data_dir():
    """Carpeta donde se guarda la base de datos y los ajustes."""
    override = os.environ.get("BIBLIO_DATA_DIR")
    if override:
        path = override
    elif IS_MAC:
        path = os.path.expanduser(f"~/Library/Application Support/{APP_ID}")
    else:
        path = os.path.expanduser(f"~/.{APP_ID.lower()}")
    os.makedirs(path, exist_ok=True)
    return path


def db_path():
    return os.path.join(data_dir(), "biblioteca.db")


def moves_log_path():
    return os.path.join(data_dir(), "movimientos.log")


def settings_path():
    return os.path.join(data_dir(), "ajustes.json")


def resource_dir():
    """Carpeta del paquete (funciona en desarrollo y dentro de la .app)."""
    return os.path.dirname(os.path.abspath(__file__))


def web_dir():
    return os.path.join(resource_dir(), "web")


def load_settings():
    with _lock:
        settings = dict(DEFAULT_SETTINGS)
        try:
            with open(settings_path(), "r", encoding="utf-8") as f:
                stored = json.load(f)
            if isinstance(stored, dict):
                settings.update(stored)
        except (OSError, ValueError):
            pass
        return settings


def save_settings(updates):
    current = load_settings()
    for key, value in updates.items():
        if key in DEFAULT_SETTINGS or key == "api_key_fallback":
            current[key] = value
    with _lock:
        tmp = settings_path() + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(current, f, indent=2, ensure_ascii=False)
        os.replace(tmp, settings_path())
        try:
            os.chmod(settings_path(), 0o600)
        except OSError:
            pass
    return current


# ---------------------------------------------------------------------------
# Clave de la API: Llavero de macOS (o archivo de ajustes en otros sistemas).
# Una app abierta desde el Finder no hereda las variables de la terminal, por
# eso la clave se guarda en el Llavero en vez de depender de GEMINI_API_KEY.
# ---------------------------------------------------------------------------

_KEYCHAIN_SERVICE = APP_ID
_KEYCHAIN_ACCOUNT = "gemini-api-key"


def get_api_key():
    for var in ("GEMINI_API_KEY", "GOOGLE_API_KEY"):
        value = os.environ.get(var)
        if value:
            return value.strip()
    if IS_MAC:
        try:
            out = subprocess.run(
                ["security", "find-generic-password", "-s", _KEYCHAIN_SERVICE,
                 "-a", _KEYCHAIN_ACCOUNT, "-w"],
                capture_output=True, text=True, timeout=10,
            )
            if out.returncode == 0 and out.stdout.strip():
                return out.stdout.strip()
        except (OSError, subprocess.SubprocessError):
            pass
    key = load_settings().get("api_key_fallback")
    return key.strip() if key else None


def set_api_key(key):
    key = (key or "").strip()
    if IS_MAC:
        try:
            if key:
                out = subprocess.run(
                    ["security", "add-generic-password", "-U", "-s", _KEYCHAIN_SERVICE,
                     "-a", _KEYCHAIN_ACCOUNT, "-w", key],
                    capture_output=True, text=True, timeout=10,
                )
            else:
                out = subprocess.run(
                    ["security", "delete-generic-password", "-s", _KEYCHAIN_SERVICE,
                     "-a", _KEYCHAIN_ACCOUNT],
                    capture_output=True, text=True, timeout=10,
                )
            if out.returncode == 0 or not key:
                save_settings({"api_key_fallback": None})
                return "llavero"
        except (OSError, subprocess.SubprocessError):
            pass
    save_settings({"api_key_fallback": key or None})
    return "archivo"


def frozen():
    return getattr(sys, "frozen", False)
