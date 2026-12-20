"""Punto de entrada: abre la ventana de la aplicación."""

import os
import sys


def main():
    try:
        import webview
    except ImportError:
        print("Falta pywebview. Instala las dependencias con: pip install -r requirements.txt")
        sys.exit(1)

    from . import config

    if config.frozen():
        # Dentro de la .app no hay terminal: los mensajes van a un archivo de registro.
        log = open(os.path.join(config.data_dir(), "registro.log"), "a", buffering=1, encoding="utf-8")
        sys.stdout = sys.stderr = log

    from .api import Api

    api = Api()
    window = webview.create_window(
        "Bibliografía",
        url=os.path.join(config.web_dir(), "index.html"),
        js_api=api,
        width=1320,
        height=860,
        min_size=(960, 620),
        text_select=True,
        zoomable=True,
    )
    api._window = window

    def started():
        window.events.loaded.wait(20)
        api.on_start()

    webview.start(started, debug=os.environ.get("BIBLIO_DEBUG") == "1", private_mode=True)


if __name__ == "__main__":
    main()
