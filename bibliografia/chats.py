"""Conversaciones guardadas dentro de la carpeta de cada artículo.

Cada chat es un archivo JSON (el que usa la app) acompañado de una copia en
Markdown que se puede leer con cualquier editor:

    Carpeta/Articulo/Articulo.pdf
    Carpeta/Articulo/chats/chat-20261220-153012.json
    Carpeta/Articulo/chats/chat-20261220-153012.md
"""

import json
import os
import re
import secrets
from datetime import datetime

from . import db
from .scanner import chats_dir_for

_ID = re.compile(r"^chat-[0-9]{8}-[0-9]{6}(-[0-9a-f]{4})?$")


def _paper(paper_id):
    with db.session() as conn:
        row = conn.execute("SELECT id, path, title, filename, authors, sha256 FROM papers WHERE id=?",
                           (paper_id,)).fetchone()
    if row is None:
        raise ValueError("Artículo no encontrado")
    return dict(row)


def _dir(paper):
    return chats_dir_for(paper["path"])


def _file(paper, chat_id):
    if not _ID.match(chat_id or ""):
        raise ValueError("Identificador de chat no válido")
    return os.path.join(_dir(paper), chat_id + ".json")


def list_chats(paper_id):
    paper = _paper(paper_id)
    folder = _dir(paper)
    chats = []
    if os.path.isdir(folder):
        for name in os.listdir(folder):
            if name.endswith(".json") and _ID.match(name[:-5]):
                try:
                    with open(os.path.join(folder, name), "r", encoding="utf-8") as f:
                        data = json.load(f)
                except (OSError, ValueError):
                    continue
                chats.append({
                    "id": data.get("id", name[:-5]),
                    "title": data.get("title") or "Conversación",
                    "updated_at": data.get("updated_at", ""),
                    "n_messages": len(data.get("messages", [])),
                })
    chats.sort(key=lambda c: c["updated_at"], reverse=True)
    return chats


def new_chat(paper_id):
    paper = _paper(paper_id)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    chat_id = f"chat-{stamp}"
    if os.path.exists(_file(paper, chat_id)):
        chat_id += "-" + secrets.token_hex(2)
    data = {
        "id": chat_id,
        "paper_id": paper_id,
        "paper_sha256": paper["sha256"],
        "paper_title": paper["title"],
        "title": "Nueva conversación",
        "created_at": db.now(),
        "updated_at": db.now(),
        "messages": [],
    }
    return data


def load_chat(paper_id, chat_id):
    paper = _paper(paper_id)
    with open(_file(paper, chat_id), "r", encoding="utf-8") as f:
        return json.load(f)


def save_chat(paper_id, data):
    paper = _paper(paper_id)
    folder = _dir(paper)
    os.makedirs(folder, exist_ok=True)
    data["updated_at"] = db.now()
    path = _file(paper, data["id"])
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)
    try:
        with open(path[:-5] + ".md", "w", encoding="utf-8") as f:
            f.write(to_markdown(data, paper))
    except OSError:
        pass
    with db.session() as conn:
        conn.execute("INSERT OR REPLACE INTO chats_index(chat_id, paper_id, title, n_messages, updated_at) "
                     "VALUES (?,?,?,?,?)",
                     (data["id"], paper_id, data.get("title"), len(data["messages"]), data["updated_at"]))
    return data


def delete_chat(paper_id, chat_id):
    paper = _paper(paper_id)
    path = _file(paper, chat_id)
    for p in (path, path[:-5] + ".md"):
        if os.path.exists(p):
            os.remove(p)
    with db.session() as conn:
        conn.execute("DELETE FROM chats_index WHERE chat_id=? AND paper_id=?", (chat_id, paper_id))


def new_message(role, text):
    return {"id": "m" + secrets.token_hex(4), "role": role, "text": text, "ts": db.now()}


def auto_title(text):
    text = re.sub(r"\s+", " ", text).strip()
    return (text[:60] + "…") if len(text) > 60 else (text or "Conversación")


def to_markdown(data, paper):
    lines = [f"# {data.get('title', 'Conversación')}", "",
             f"Artículo: **{paper.get('title') or paper.get('filename')}**", ""]
    for m in data.get("messages", []):
        who = "Yo" if m["role"] == "user" else "Gemini"
        lines += [f"### {who} — {m.get('ts', '')[:16].replace('T', ' ')}", "", m["text"], ""]
    return "\n".join(lines)


def recent_chats(limit=30):
    with db.session() as conn:
        rows = conn.execute(
            "SELECT c.*, p.title AS paper_title, p.filename AS paper_filename FROM chats_index c "
            "JOIN papers p ON p.id = c.paper_id ORDER BY c.updated_at DESC LIMIT ?", (limit,)).fetchall()
    return [dict(r) for r in rows]
