"""Clasificación de errores: convierte un fallo técnico en una causa comprensible.

Cada error queda descrito con un diccionario:
    kind      categoría (ver KINDS)
    title     nombre corto de la causa
    message   explicación para mostrar
    hint      qué puede hacer el usuario
    stop      True si el problema afecta a todos los artículos (hay que pausar)
    code, status, raw, quota, retry_after, model ...  detalles técnicos
"""

import json
import re

KINDS = {
    "quota_day": ("Cuota diaria agotada",
                  "Se agotó la cuota gratuita diaria de este modelo. Se reinicia cada día a medianoche "
                  "(hora del Pacífico, unas horas después de la medianoche en América). Puedes esperar, elegir "
                  "otro modelo en Ajustes (cada modelo tiene su propia cuota) o activar la facturación en Google AI Studio.",
                  True),
    "rate_limit": ("Límite de peticiones por minuto",
                   "Gemini pidió esperar porque se enviaron demasiadas peticiones o tokens en un minuto. La app "
                   "reintenta sola. Si pasa a menudo, baja «Peticiones por minuto» o «Tokens por minuto» en Ajustes.",
                   False),
    "tokens": ("Artículo demasiado largo",
               "El artículo supera el número máximo de tokens que acepta el modelo. Prueba con un modelo con más "
               "contexto (Flash o Pro) en Ajustes.",
               False),
    "too_large": ("PDF demasiado grande",
                  "El archivo supera el tamaño que acepta Gemini (50 MB). Se intentará con el texto extraído.",
                  False),
    "auth": ("Clave de la API no válida",
             "La clave fue rechazada o no tiene permisos para la API de Gemini. Genera una nueva en "
             "aistudio.google.com/apikey y pégala en Ajustes.",
             True),
    "model": ("Modelo no disponible",
              "El modelo elegido no existe o ya no está disponible para tu clave. Elige otro en Ajustes "
              "(los terminados en «-latest» siempre apuntan al vigente).",
              True),
    "region": ("Gemini no disponible en tu ubicación",
               "Google no ofrece la API de Gemini en el país desde el que te conectas.",
               True),
    "network": ("Sin conexión con Google",
                "No se pudo conectar con los servidores de Gemini. Revisa tu conexión a internet, VPN o proxy.",
                False),
    "timeout": ("Tiempo de espera agotado",
                "Gemini tardó demasiado en responder (o la conexión es muy lenta para subir el PDF). Se puede "
                "reintentar; si se repite, aumenta el tiempo de espera en Ajustes.",
                False),
    "server": ("Servidores de Gemini saturados",
               "Google devolvió un error interno o de sobrecarga (500/503). Suele resolverse solo al cabo de un rato.",
               False),
    "blocked": ("Respuesta bloqueada por Gemini",
                "Gemini se negó a responder (filtro de seguridad o de «recitación» al copiar texto literal del "
                "artículo). Se reintentó pidiendo redactar con otras palabras.",
                False),
    "truncated": ("Respuesta cortada",
                  "La respuesta superó el máximo de tokens de salida y quedó incompleta (artículo con muchas figuras).",
                  False),
    "parse": ("Respuesta con formato inválido",
              "Gemini respondió, pero no en el formato esperado. Suele funcionar al reintentar.",
              False),
    "pdf": ("Problema con el PDF",
            "El PDF no se encuentra en el disco, está protegido o dañado, o Gemini no pudo procesarlo.",
            False),
    "bad_request": ("Petición rechazada",
                    "Gemini rechazó la petición. Mira el detalle técnico para más información.",
                    False),
    "cancelled": ("Cancelado", "El proceso se detuvo a petición tuya.", False),
    "unknown": ("Error desconocido", "Ocurrió un error inesperado. Mira el detalle técnico.", False),
}

# Errores que no se arreglan reintentando el mismo artículo (no se reintentan solos).
PERMANENT = {"pdf", "too_large", "tokens"}


def make(kind, raw="", **extra):
    title, hint, stop = KINDS.get(kind, KINDS["unknown"])
    info = {"kind": kind, "title": title, "message": title, "hint": hint, "stop": stop, "raw": str(raw)[:1500]}
    info.update({k: v for k, v in extra.items() if v is not None})
    if extra.get("message"):
        info["message"] = extra["message"]
    return info


def _details_text(exc):
    details = getattr(exc, "details", None)
    try:
        return json.dumps(details, ensure_ascii=False) if details else ""
    except (TypeError, ValueError):
        return str(details)


def _quota(text):
    quota = {}
    for key in ("quotaId", "quotaMetric", "quotaValue"):
        m = re.search(r'"%s"\s*:\s*"([^"]+)"' % key, text)
        if m:
            quota[key] = m.group(1)
    m = re.search(r'"model"\s*:\s*"([^"]+)"', text)
    if m:
        quota["model"] = m.group(1)
    return quota or None


def _retry_after(text):
    m = re.search(r'"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"', text)
    if m:
        return float(m.group(1))
    m = re.search(r"retry in (\d+(?:\.\d+)?)\s*s", text, re.IGNORECASE)
    return float(m.group(1)) if m else None


_NETWORK_NAMES = ("ConnectError", "ConnectionError", "NetworkError", "RemoteProtocolError", "ProtocolError",
                  "TransportError", "SSLError", "ProxyError", "ConnectionReset", "gaierror",
                  "ServerDisconnected", "ClientConnectorError")


def classify(exc, model=None):
    """Devuelve el diccionario de diagnóstico para una excepción."""
    names = [c.__name__ for c in type(exc).__mro__]
    code = getattr(exc, "code", None)
    status = getattr(exc, "status", None)
    message = getattr(exc, "message", None) or str(exc)
    details = _details_text(exc)
    text = f"{message} {details}"
    low = text.lower()
    base = {"code": code, "status": status, "model": model, "exception": names[0]}

    if code is None:
        if any("Timeout" in n for n in names) or isinstance(exc, TimeoutError):
            return make("timeout", message or names[0], **base)
        if any(n in names for n in _NETWORK_NAMES) or isinstance(exc, ConnectionError):
            return make("network", f"{names[0]}: {message}", **base)
        if isinstance(exc, OSError):
            return make("network", f"{names[0]}: {message}", **base)
        return make("unknown", f"{names[0]}: {message}", **base)

    if code == 429:
        quota = _quota(details)
        per_day = "perday" in low.replace("_", "").replace(" ", "") or "per day" in low or "daily" in low
        kind = "quota_day" if per_day else "rate_limit"
        info = make(kind, message, quota=quota, retry_after=_retry_after(text), **base)
        if quota and quota.get("quotaValue"):
            info["message"] = (f"{info['title']} (límite: {quota['quotaValue']}"
                               f"{' para ' + quota['model'] if quota.get('model') else ''}).")
        return info
    if code in (401, 403) or "api_key_invalid" in low or "api key not valid" in low or "permission_denied" in low:
        if "file" in low and "api key" not in low:
            return make("pdf", message, **base)
        return make("auth", message, **base)
    if "location is not supported" in low or "user location" in low:
        return make("region", message, **base)
    if code == 404:
        if "file" in low and "model" not in low:
            return make("pdf", message, **base)
        return make("model", message, **base)
    if code == 413 or "too large" in low or "payload size" in low:
        return make("too_large", message, **base)
    if code == 400 and "token" in low and ("exceed" in low or "maximum" in low or "limit" in low):
        return make("tokens", message, **base)
    if code in (408, 504) or "deadline" in low:
        return make("timeout", message, **base)
    if code >= 500:
        return make("server", message, **base)
    if code == 400 and ("pdf" in low or "document" in low or "file" in low):
        return make("pdf", message, **base)
    return make("bad_request", message, **base)
