/* Interfaz de Bibliografía. JavaScript sencillo (sin frameworks) y compatible
 * con el Safari/WebKit de macOS 11 Big Sur (sin "?.", "??", ".at()", lookbehind…). */
(function () {
  "use strict";

  var esc = Render.escape;
  var I = window.Icon;
  var main = document.getElementById("main");
  var S = {
    state: null,
    nav: { type: "all" },
    history: [],
    lib: { query: "", mode: "quick", sort: "added", status: "", results: null, verdicts: null },
    snip: { q: "", kind: "", tag: "", paperId: null },
    chat: null,
    proc: null,
    diag: null,
    booted: false
  };
  var LIST_COLORS = ["#5b7cfa", "#f06a35", "#22a559", "#d6336c", "#8250df", "#1597b3", "#e09b12", "#6b7280"];
  var SNIPPET_KINDS = ["Definición", "Explicación", "Fórmula", "Derivación", "Resultado", "Método", "Idea",
                       "Analogía", "Pregunta pendiente", "Cita"];
  var STATUS_FILTERS = [["", "Todos", "total"], ["analyzed", "Analizados", "analyzed"],
                        ["pending", "Pendientes", "pending"], ["error", "Con errores", "error"]];

  /* ------------------------------------------------------------------ util */
  function call(name) {
    var args = Array.prototype.slice.call(arguments, 1);
    if (!window.pywebview || !window.pywebview.api || !window.pywebview.api[name]) {
      return Promise.reject(new Error("La conexión con la app aún no está lista"));
    }
    return window.pywebview.api[name].apply(null, args).then(function (r) {
      if (!r || !r.ok) throw new Error((r && r.error) || "Error desconocido");
      return r.data;
    });
  }

  function toast(msg, isErr, ms) {
    var el = document.createElement("div");
    el.className = "toast" + (isErr ? " err" : "");
    el.innerHTML = I(isErr ? "alert" : "checkCircle") + "<span></span>";
    el.querySelector("span").textContent = msg;
    document.getElementById("toasts").appendChild(el);
    setTimeout(function () { el.remove(); }, ms || (isErr ? 7000 : 3500));
    return el;
  }
  function fail(e) { toast(e && e.message ? e.message : String(e), true); }

  function fmtDate(iso, short) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    var today = new Date();
    var time = d.toLocaleTimeString("es", { hour: "2-digit", minute: "2-digit" });
    if (d.toDateString() === today.toDateString()) return (short ? "" : "hoy ") + time;
    return d.toLocaleDateString("es", { day: "numeric", month: "short" }) + (short ? "" : " " + time);
  }
  function fmtSecs(s) {
    if (s === null || s === undefined) return "";
    s = Math.round(s);
    if (s < 60) return s + " s";
    if (s < 3600) return Math.floor(s / 60) + " min" + (s % 60 ? " " + (s % 60) + " s" : "");
    return Math.floor(s / 3600) + " h " + Math.round((s % 3600) / 60) + " min";
  }
  function fmtNum(n) { return (n || 0).toLocaleString("es"); }
  function fmtSize(b) {
    if (!b) return "";
    return b < 1e6 ? Math.max(1, Math.round(b / 1e3)) + " KB" : (b / 1e6).toFixed(1) + " MB";
  }
  function fmtPages(n) { return n ? n + (n === 1 ? " pág." : " págs.") : ""; }

  function debounce(fn, ms) {
    var t;
    return function () {
      var args = arguments, self = this;
      clearTimeout(t);
      t = setTimeout(function () { fn.apply(self, args); }, ms);
    };
  }

  function copyText(text) {
    function fallback() {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); } catch (e) { /* nada */ }
      ta.remove();
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(fallback);
    } else {
      fallback();
    }
    toast("Copiado");
  }

  function listById(id) {
    var lists = (S.state && S.state.lists) || [];
    for (var i = 0; i < lists.length; i++) if (lists[i].id === id) return lists[i];
    return null;
  }
  function rootById(id) {
    var roots = (S.state && S.state.roots) || [];
    for (var i = 0; i < roots.length; i++) if (roots[i].id === id) return roots[i];
    return null;
  }
  function qsa(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  /* ------------------------------------------------------- modales y menús */
  var modalBack = document.getElementById("modal-back");
  var modalBox = document.getElementById("modal");
  var modalResolve = null;

  function closeModal(value) {
    modalBack.classList.add("hidden");
    modalBox.innerHTML = "";
    var r = modalResolve;
    modalResolve = null;
    if (r) r(value);
  }
  modalBack.addEventListener("mousedown", function (e) { if (e.target === modalBack) closeModal(null); });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && !modalBack.classList.contains("hidden")) closeModal(null);
  });

  /* opts: {title, html, ok, cancel, danger, onOpen(box), collect(box) -> value | throws} */
  function modal(opts) {
    if (modalResolve) closeModal(null);
    modalBox.innerHTML = "<h2>" + esc(opts.title || "") + "</h2>" + (opts.html || "") +
      '<div class="buttons">' +
      (opts.cancel === false ? "" : '<button class="btn" data-act="cancel">' + esc(opts.cancel || "Cancelar") + "</button>") +
      '<button class="btn ' + (opts.danger ? "danger" : "primary") + '" data-act="ok">' + esc(opts.ok || "Aceptar") + "</button></div>";
    modalBack.classList.remove("hidden");
    return new Promise(function (resolve) {
      modalResolve = resolve;
      modalBox.querySelector('[data-act="ok"]').onclick = function () {
        var value = true;
        if (opts.collect) {
          try { value = opts.collect(modalBox); } catch (e) { toast(e.message, true); return; }
        }
        closeModal(value);
      };
      var c = modalBox.querySelector('[data-act="cancel"]');
      if (c) c.onclick = function () { closeModal(null); };
      if (opts.onOpen) opts.onOpen(modalBox);
      var first = modalBox.querySelector("input, textarea");
      if (first) setTimeout(function () { first.focus(); }, 30);
      modalBox.onkeydown = function (e) {
        if (e.key === "Enter" && e.target.tagName === "INPUT") {
          e.preventDefault();
          modalBox.querySelector('[data-act="ok"]').click();
        }
      };
    });
  }

  function confirmBox(title, text, okText, danger) {
    return modal({ title: title, html: '<p class="muted">' + esc(text) + "</p>", ok: okText || "Aceptar", danger: danger });
  }

  function promptBox(title, label, value, placeholder) {
    return modal({
      title: title,
      html: '<label class="field">' + esc(label) + '</label><input class="input" id="pb" value="' + esc(value || "") +
        '" placeholder="' + esc(placeholder || "") + '">',
      collect: function (box) {
        var v = box.querySelector("#pb").value.trim();
        if (!v) throw new Error("Escribe algo");
        return v;
      }
    });
  }

  var openMenu = null;
  function menu(x, y, items) {
    closeMenu();
    var el = document.createElement("div");
    el.className = "menu";
    items.forEach(function (it) {
      var d = document.createElement("div");
      d.innerHTML = (it.icon ? I(it.icon) : "") + "<span></span>";
      d.querySelector("span").textContent = it.label;
      if (it.danger) d.className = "danger";
      d.onclick = function () { closeMenu(); it.action(); };
      el.appendChild(d);
    });
    document.body.appendChild(el);
    var w = el.offsetWidth, hgt = el.offsetHeight;
    el.style.left = Math.min(x, window.innerWidth - w - 8) + "px";
    el.style.top = Math.min(y, window.innerHeight - hgt - 8) + "px";
    openMenu = el;
  }
  function closeMenu() { if (openMenu) { openMenu.remove(); openMenu = null; } }
  document.addEventListener("mousedown", function (e) { if (openMenu && !openMenu.contains(e.target)) closeMenu(); });

  /* ------------------------------------------------------------ eventos */
  var handlers = {};
  function on(name, fn) { (handlers[name] = handlers[name] || []).push(fn); }
  window.__emit = function (name, payload) {
    (handlers[name] || []).forEach(function (fn) {
      try { fn(payload); } catch (e) { console.error(e); }
    });
  };

  /* --------------------------------------------------------- barra lateral */
  document.getElementById("logo").innerHTML = I("book");
  document.getElementById("add-root").innerHTML = I("plus");
  document.getElementById("add-list").innerHTML = I("plus");
  document.getElementById("scan-all").innerHTML = I("refresh") + "Escanear";
  document.getElementById("btn-settings").innerHTML = I("sliders") + "Ajustes";
  document.getElementById("job-cancel").innerHTML = I("x");

  function refreshState() {
    return call("get_state").then(function (st) {
      S.state = st;
      renderSidebar();
      renderJob(st.job);
      return st;
    });
  }

  function navItem(type, icon, label, right) {
    return '<div class="nav-item" data-nav="' + type + '">' + I(icon) +
      '<span class="label">' + esc(label) + "</span>" + (right || "") + "</div>";
  }

  function renderSidebar() {
    var st = S.state, c = st.counts;
    var procBadge = "";
    if (c.error) procBadge = '<span class="pill-count red" title="Con errores">' + c.error + "</span>";
    else if (c.pending) procBadge = '<span class="pill-count amber" title="Pendientes">' + c.pending + "</span>";
    document.getElementById("nav-main").innerHTML =
      navItem("all", "library", "Biblioteca", '<span class="count">' + (c.total || "") + "</span>") +
      navItem("processing", "activity", "Procesamiento", procBadge) +
      navItem("chats", "chat", "Conversaciones") +
      navItem("snippets", "bookmark", "Fragmentos", '<span class="count">' + (c.snippets || "") + "</span>");
    document.getElementById("roots").innerHTML = st.roots.length ? st.roots.map(function (r) {
      return '<div class="nav-item" data-nav="root" data-id="' + r.id + '" title="' + esc(r.path) + '">' + I("folder") +
        '<span class="label">' + esc(r.name) + '</span><span class="count hide-on-hover">' + (r.n || "") + "</span>" +
        '<button class="icon-btn more" data-root-menu="' + r.id + '">' + I("more") + "</button></div>";
    }).join("") : '<div class="side-empty">Añade la carpeta donde guardas tus artículos.</div>';
    document.getElementById("lists").innerHTML = st.lists.length ? st.lists.map(function (l) {
      return '<div class="nav-item" data-nav="list" data-id="' + l.id + '" title="' + esc(l.description || "") + '">' +
        '<span class="dot ring" style="background:' + esc(l.color) + '"></span><span class="label">' + esc(l.name) + "</span>" +
        '<span class="count hide-on-hover">' + (l.n || "") + '</span><button class="icon-btn more" data-list-menu="' + l.id + '">' + I("more") + "</button></div>";
    }).join("") : '<div class="side-empty">Crea listas como «Tesis» o «Artículo en preparación».</div>';
    markActiveNav();
  }

  function markActiveNav() {
    qsa("#sidebar .nav-item").forEach(function (it) {
      var t = it.getAttribute("data-nav"), id = +it.getAttribute("data-id");
      it.classList.toggle("active", t === S.nav.type && (!id || id === S.nav.id));
    });
  }

  document.getElementById("sidebar").addEventListener("click", function (e) {
    var rm = e.target.closest("[data-root-menu]");
    if (rm) { e.stopPropagation(); rootMenu(+rm.getAttribute("data-root-menu"), e); return; }
    var lm = e.target.closest("[data-list-menu]");
    if (lm) { e.stopPropagation(); listMenu(+lm.getAttribute("data-list-menu"), e); return; }
    if (e.target.closest("#job-cancel")) { e.stopPropagation(); call("cancel_job").catch(fail); return; }
    if (e.target.closest("#jobbox")) { go({ type: "processing" }, true); return; }
    var nav = e.target.closest("[data-nav]");
    if (!nav) return;
    var type = nav.getAttribute("data-nav");
    var id = +nav.getAttribute("data-id") || null;
    if (type !== S.nav.type || id !== S.nav.id) {
      S.lib.query = ""; S.lib.results = null; S.lib.verdicts = null;
    }
    if (type === "snippets") S.snip.paperId = null;
    go({ type: type, id: id }, true);
  });

  document.getElementById("add-root").onclick = addRoot;
  document.getElementById("add-list").onclick = function () { listDialog(null); };
  document.getElementById("scan-all").onclick = function () {
    call("start_scan", null).then(function () { toast("Buscando artículos nuevos…"); }).catch(fail);
  };

  function addRoot() {
    call("choose_folder").then(function (path) {
      if (!path) return;
      var base = path.replace(/\/+$/, "").split("/").pop();
      return modal({
        title: "Añadir carpeta",
        html: '<p class="muted small">' + esc(path) + '</p><label class="field">Nombre para mostrar</label>' +
          '<input class="input" id="rn" value="' + esc(base) + '">' +
          '<p class="small muted">Se buscarán todos los PDFs de esta carpeta y sus subcarpetas. ' +
          (S.state.settings.organize_on_scan ? "Cada PDF se moverá a una carpeta propia con su mismo nombre (puedes desactivarlo en Ajustes)." : "") + "</p>",
        ok: "Añadir y escanear",
        collect: function (box) { return box.querySelector("#rn").value.trim(); }
      }).then(function (name) {
        if (name === null) return;
        return call("add_root", path, name).then(function () {
          toast("Carpeta añadida. Escaneando…");
          return refreshState();
        });
      });
    }).catch(fail);
  }

  function rootMenu(id, e) {
    var r = rootById(id);
    menu(e.clientX, e.clientY, [
      { label: "Escanear ahora", icon: "refresh", action: function () { call("start_scan", id).catch(fail); } },
      { label: "Renombrar…", icon: "edit", action: function () {
        promptBox("Renombrar carpeta", "Nombre", r.name).then(function (v) {
          if (v) call("rename_root", id, v).then(refreshState).catch(fail);
        });
      } },
      { label: "Quitar de la biblioteca…", icon: "trash", danger: true, action: function () {
        confirmBox("Quitar «" + r.name + "»", "Se quitará de la biblioteca junto con sus análisis. Tus PDFs y chats NO se borran del disco.", "Quitar", true)
          .then(function (ok) {
            if (ok) call("remove_root", id).then(function () { go({ type: "all" }, true); return refreshState(); }).catch(fail);
          });
      } }
    ]);
  }

  function listDialog(list) {
    var color = list ? list.color : LIST_COLORS[(S.state.lists.length) % LIST_COLORS.length];
    return modal({
      title: list ? "Editar lista" : "Nueva lista",
      html: '<label class="field">Nombre</label><input class="input" id="ln" placeholder="p. ej. Tesis" value="' + esc(list ? list.name : "") + '">' +
        '<label class="field">Descripción (opcional)</label><input class="input" id="ld" value="' + esc(list ? list.description : "") + '">' +
        '<label class="field">Color</label><div class="colors">' + LIST_COLORS.map(function (c) {
          return '<span data-c="' + c + '" style="background:' + c + '" class="' + (c === color ? "on" : "") + '"></span>';
        }).join("") + "</div>",
      ok: list ? "Guardar" : "Crear",
      onOpen: function (box) {
        box.querySelector(".colors").onclick = function (e) {
          var sw = e.target.closest("[data-c]");
          if (!sw) return;
          color = sw.getAttribute("data-c");
          qsa(".colors span", box).forEach(function (s) { s.classList.toggle("on", s === sw); });
        };
      },
      collect: function (box) {
        var name = box.querySelector("#ln").value.trim();
        if (!name) throw new Error("La lista necesita un nombre");
        return { name: name, description: box.querySelector("#ld").value.trim(), color: color };
      }
    }).then(function (v) {
      if (!v) return null;
      var p = list ? call("update_list", list.id, v.name, v.color, v.description).then(function () { return list; })
                   : call("create_list", v.name, v.color, v.description);
      return p.then(function (res) { return refreshState().then(function () { return res; }); });
    }).catch(fail);
  }

  function listMenu(id, e) {
    var l = listById(id);
    menu(e.clientX, e.clientY, [
      { label: "Editar…", icon: "edit", action: function () { listDialog(l); } },
      { label: "Eliminar lista…", icon: "trash", danger: true, action: function () {
        confirmBox("Eliminar «" + l.name + "»", "Los artículos no se borran, solo la lista.", "Eliminar", true).then(function (ok) {
          if (ok) call("delete_list", id).then(function () {
            if (S.nav.type === "list" && S.nav.id === id) go({ type: "all" }, true);
            return refreshState();
          }).catch(fail);
        });
      } }
    ]);
  }

  /* ------------------------------------------------------------ trabajos */
  function renderJob(job) {
    if (!job) return;
    S.job = job;
    var box = document.getElementById("jobbox");
    var active = job.running || job.queued > 0;
    box.classList.toggle("hidden", !active);
    if (active) {
      document.getElementById("job-icon").innerHTML = I("loader", "spin");
      document.getElementById("job-label").textContent = job.label || "En cola…";
      var pct = job.total ? Math.round(100 * job.current / job.total) : 0;
      document.getElementById("job-bar").style.width = pct + "%";
      document.getElementById("job-detail").textContent =
        (job.total ? job.current + " de " + job.total + " · " : "") + (job.detail || "");
      document.getElementById("job-step").textContent = job.kind === "process" ? (job.step || "") : "";
    }
    if (S.nav.type === "processing") renderRunCard(job);
  }

  on("job", renderJob);
  on("scan_done", function (r) {
    var parts = [r.found + " PDFs"];
    if (r.new) parts.push(r.new + " nuevos");
    if (r.moved) parts.push(r.moved + " movidos a su carpeta");
    if (r.relinked) parts.push(r.relinked + " reubicados");
    if (r.missing) parts.push(r.missing + " ya no se encuentran");
    toast("Escaneo terminado: " + parts.join(", ") + ".", false, 6000);
    if (r.cloud_only) toast(r.cloud_only + " PDFs están solo en iCloud; se pidió su descarga. Vuelve a escanear en unos minutos.", false, 9000);
    if (r.warnings && r.warnings.length) showWarnings(r.warnings);
  });
  on("processing_done", function (r) {
    if (r.cancelled) { toast("Análisis detenido. " + r.ok + " artículos completados."); return; }
    if (!r.total) return;
    var t;
    if (r.stopped) {
      t = toast("Análisis en pausa: " + r.stopped.title + ". Pulsa para ver el motivo.", true, 12000);
    } else if (r.failed) {
      t = toast(r.ok + " analizados, " + r.failed + " con errores. Pulsa para ver por qué.", true, 10000);
    } else {
      toast(r.ok + " artículos analizados en " + fmtSecs(r.seconds) + ".");
      return;
    }
    t.style.cursor = "pointer";
    t.onclick = function () { go({ type: "processing" }, true); };
  });
  function showWarnings(list) {
    var el = toast(list.length + " avisos del escaneo. Pulsa para verlos.", true, 12000);
    el.style.cursor = "pointer";
    el.onclick = function () {
      el.remove();
      modal({ title: "Avisos del escaneo", cancel: false, ok: "Cerrar",
              html: '<ul class="small">' + list.map(function (w) { return "<li>" + esc(w) + "</li>"; }).join("") + "</ul>" });
    };
  }
  var refreshProcDebounced = debounce(function () { if (S.nav.type === "processing") loadProcessing(); }, 1500);
  on("library_changed", function () {
    refreshState().then(function () {
      if (S.nav.type === "all" || S.nav.type === "root" || S.nav.type === "list") {
        if (!S.lib.query) loadLibraryList(true);
        loadStatusCounts();
      }
      refreshProcDebounced();
    }).catch(function () {});
  });
  on("paper_changed", function (p) {
    if (S.nav.type === "paper" && S.nav.id === p.id && !document.querySelector(".editing")) viewPaper();
    refreshProcDebounced();
  });

  /* -------------------------------------------------------- navegación */
  function go(nav, reset) {
    closeMenu();
    if (reset) S.history = [];
    else if (S.nav) S.history.push(S.nav);
    S.nav = nav;
    markActiveNav();
    render();
  }
  function back() {
    S.nav = S.history.pop() || { type: "all" };
    markActiveNav();
    render();
  }
  function render() {
    var t = S.nav.type;
    if (t === "paper") return viewPaper();
    if (t === "chat") return viewChat();
    if (t === "snippets") return viewSnippets();
    if (t === "chats") return viewRecentChats();
    if (t === "settings") return viewSettings();
    if (t === "processing") return viewProcessing();
    return viewLibrary();
  }
  function backButton() {
    return S.history.length ? '<button class="back" data-back>' + I("back") + "Volver</button>" : "";
  }
  main.addEventListener("click", function (e) {
    if (e.target.closest("[data-back]")) { back(); return; }
    var copy = e.target.closest(".code-copy");
    if (copy) {
      var code = copy.closest("pre").querySelector("code");
      copyText(code ? code.textContent : "");
      return;
    }
    var link = e.target.closest("a[data-external]");
    if (link) {
      e.preventDefault();
      var href = link.getAttribute("href") || "";
      if (/^https:\/\//.test(href)) call("open_url", href).catch(fail);
      return;
    }
    var gp = e.target.closest("[data-goto-paper]");
    if (gp) { e.preventDefault(); go({ type: "paper", id: +gp.getAttribute("data-goto-paper") }); return; }
    var card = e.target.closest(".card[data-paper]");
    if (card && !e.target.closest("button, a")) go({ type: "paper", id: +card.getAttribute("data-paper") });
  });

  /* ---------------------------------------------------------- biblioteca */
  var MODES = {
    quick: { label: "Rápida", icon: "search", hint: "Busca en título, autores, palabras clave, resumen y figuras mientras escribes." },
    fulltext: { label: "Texto exacto", icon: "file", hint: 'Busca palabras dentro del texto completo de los PDFs. Usa comillas para frases exactas: "spin-orbit coupling".' },
    semantic: { label: "Por contenido", icon: "sparkles", hint: "Describe con tus palabras lo que buscas (p. ej. «resultados de conductancia frente a interacción espín-órbita») y pulsa Enter. Usa Gemini." }
  };

  function libraryTitle() {
    if (S.nav.type === "root") { var r = rootById(S.nav.id); return r ? r.name : "Carpeta"; }
    if (S.nav.type === "list") { var l = listById(S.nav.id); return l ? l.name : "Lista"; }
    return "Biblioteca";
  }
  function libraryFilters(withStatus) {
    var f = {};
    if (S.nav.type === "root") f.root_id = S.nav.id;
    if (S.nav.type === "list") f.list_id = S.nav.id;
    if (withStatus !== false && S.lib.status) f.status = S.lib.status;
    return f;
  }

  function viewLibrary() {
    var st = S.state;
    var lst = S.nav.type === "list" ? listById(S.nav.id) : null;
    var root = S.nav.type === "root" ? rootById(S.nav.id) : null;
    var icon = lst ? '<span class="dot" style="width:12px;height:12px;background:' + esc(lst.color) + '"></span>' : "";
    main.innerHTML =
      '<section class="view"><div class="view-header">' +
      "<h1>" + icon + esc(libraryTitle()) + "</h1>" +
      '<div class="sub">' + esc(lst ? (lst.description || "Lista") : root ? root.path : "Todos tus artículos") + "</div>" +
      '<div class="searchbar"><div class="search-field">' + I("search") +
      '<input class="input" id="q" placeholder="Buscar artículos…" value="' + esc(S.lib.query) + '"></div>' +
      '<div class="seg" id="modes">' + Object.keys(MODES).map(function (k) {
        return '<button data-mode="' + k + '" class="' + (k === S.lib.mode ? "on" : "") + '">' + I(MODES[k].icon) + MODES[k].label + "</button>";
      }).join("") + '</div></div><div class="search-hint" id="hint">' + esc(MODES[S.lib.mode].hint) + "</div></div>" +
      '<div class="view-body"><div class="toolbar"><div class="filter-chips" id="status-chips"></div><span class="spacer"></span>' +
      '<span id="toolbar-right"></span></div><div id="results"></div></div></section>';

    var q = document.getElementById("q");
    var runDebounced = debounce(function () { runSearch(false); }, 300);
    q.addEventListener("input", function () {
      S.lib.query = q.value;
      if (!q.value.trim()) { S.lib.results = null; S.lib.verdicts = null; loadLibraryList(); return; }
      if (S.lib.mode !== "semantic") runDebounced();
    });
    q.addEventListener("keydown", function (e) { if (e.key === "Enter") runSearch(true); });
    document.getElementById("modes").onclick = function (e) {
      var b = e.target.closest("[data-mode]");
      if (!b) return;
      S.lib.mode = b.getAttribute("data-mode");
      S.lib.results = null; S.lib.verdicts = null;
      viewLibrary();
      if (S.lib.query.trim() && S.lib.mode !== "semantic") runSearch(false);
      document.getElementById("q").focus();
    };
    document.getElementById("status-chips").onclick = function (e) {
      var c = e.target.closest("[data-status]");
      if (!c) return;
      S.lib.status = c.getAttribute("data-status");
      S.lib.results = null; S.lib.verdicts = null;
      renderStatusChips();
      if (S.lib.query.trim()) runSearch(S.lib.mode === "semantic"); else loadLibraryList();
    };
    if (!st || (!st.roots.length && !st.counts.total)) { renderWelcome(); return; }
    loadStatusCounts();
    if (S.lib.query.trim() && S.lib.results) renderResults(S.lib.results);
    else if (S.lib.query.trim()) runSearch(false);
    else loadLibraryList();
    setTimeout(function () { q.focus(); }, 30);
  }

  function loadStatusCounts() {
    call("status_counts", libraryFilters(false)).then(function (c) {
      S.lib.counts = c;
      renderStatusChips();
    }).catch(function () {});
  }
  function renderStatusChips() {
    var el = document.getElementById("status-chips");
    if (!el) return;
    var c = S.lib.counts || {};
    el.innerHTML = STATUS_FILTERS.map(function (f) {
      var dot = f[0] === "analyzed" ? "var(--green)" : f[0] === "pending" ? "var(--amber)" : f[0] === "error" ? "var(--red)" : "";
      return '<span class="fchip' + (S.lib.status === f[0] ? " on" : "") + '" data-status="' + f[0] + '">' +
        (dot ? '<span class="dot" style="width:7px;height:7px;background:' + dot + '"></span>' : "") + f[1] +
        ' <span class="n">' + (c[f[2]] === undefined ? "" : c[f[2]]) + "</span></span>";
    }).join("");
  }

  function renderWelcome() {
    var st = S.state;
    document.getElementById("results").innerHTML =
      '<div class="empty">' + I("book", "xl") + "<h2>Bienvenido a tu biblioteca</h2>" +
      "<p>" + (st.has_api_key ? "Clave de Gemini configurada." :
        '1. <a href="#" id="w-key">Añade tu clave de la API de Gemini</a> (gratis en Google AI Studio).') + "</p>" +
      '<p>2. <a href="#" id="w-root">Añade la carpeta donde tienes tus artículos</a>.</p>' +
      '<p class="small faint">Los PDFs se organizarán cada uno en su carpeta, se analizarán con Gemini y podrás buscarlos y chatear con ellos.</p></div>';
    var k = document.getElementById("w-key");
    if (k) k.onclick = function (e) { e.preventDefault(); go({ type: "settings" }, true); };
    document.getElementById("w-root").onclick = function (e) { e.preventDefault(); addRoot(); };
  }

  function skeleton(n) {
    var h = "";
    for (var i = 0; i < (n || 4); i++) h += '<div class="skeleton"></div>';
    return h;
  }

  function sortSelect() {
    return '<select id="sort" class="input inline">' +
      [["added", "Añadidos recientemente"], ["title", "Título"], ["year", "Año"], ["authors", "Autores"]].map(function (o) {
        return '<option value="' + o[0] + '"' + (o[0] === S.lib.sort ? " selected" : "") + ">" + o[1] + "</option>";
      }).join("") + "</select>";
  }

  function loadLibraryList(quiet) {
    var results = document.getElementById("results");
    if (!results) return;
    if (!quiet) results.innerHTML = skeleton(5);
    call("get_papers", libraryFilters(), S.lib.sort).then(function (papers) {
      if (S.lib.query.trim()) return;
      var right = document.getElementById("toolbar-right");
      if (!right) return;
      right.innerHTML = sortSelect();
      document.getElementById("sort").onchange = function (e) { S.lib.sort = e.target.value; loadLibraryList(); };
      if (!papers.length) {
        var msg;
        if (S.lib.status === "error") msg = I("checkCircle", "xl") + "<h2>Ningún artículo con errores</h2>";
        else if (S.lib.status === "pending") msg = I("checkCircle", "xl") + "<h2>No queda nada pendiente</h2>";
        else if (S.lib.status) msg = I("clock", "xl") + "<h2>Todavía no hay artículos analizados</h2><p>Mira el progreso en «Procesamiento».</p>";
        else if (S.nav.type === "list") msg = I("list", "xl") + "<h2>Lista vacía</h2><p>Abre un artículo y márcalo en esta lista para añadirlo.</p>";
        else msg = I("folder", "xl") + "<h2>No hay artículos todavía</h2><p>Pulsa «Escanear» para buscar PDFs en tus carpetas.</p>";
        results.innerHTML = '<div class="empty">' + msg + "</div>";
        return;
      }
      results.innerHTML = papers.map(function (p) { return cardHtml(p); }).join("");
    }).catch(function (e) { if (!quiet) fail(e); });
  }

  function runSearch(explicit) {
    var query = S.lib.query.trim();
    if (!query) return;
    var mode = S.lib.mode;
    if (mode === "semantic" && !explicit) return;
    var results = document.getElementById("results");
    var right = document.getElementById("toolbar-right");
    if (mode === "semantic") {
      right.innerHTML = '<span class="row">' + I("loader", "spin") + "Buscando por contenido…</span>";
      results.innerHTML = skeleton(4);
    }
    S.lib.verdicts = null;
    call("search", query, mode, libraryFilters()).then(function (res) {
      if (S.lib.query.trim() !== query || S.lib.mode !== mode) return;
      S.lib.results = res;
      renderResults(res);
    }).catch(function (e) {
      right.innerHTML = "";
      results.innerHTML = "";
      fail(e);
    });
  }

  function renderResults(res) {
    var right = document.getElementById("toolbar-right");
    var results = document.getElementById("results");
    if (!right || !results) return;
    var mode = S.lib.mode;
    right.innerHTML = '<span class="row"><span>' + res.length + " resultados</span>" +
      (mode === "semantic" && res.length ? '<button class="btn sm" id="verify">' + I("sparkles") + "Verificar con Gemini</button>" : "") + "</span>";
    var verify = document.getElementById("verify");
    if (verify) verify.onclick = verifyResults;
    if (!res.length) {
      var st = S.state.counts;
      var extra = mode === "semantic" && st.embedded < st.total
        ? "<p>Aún hay artículos sin preparar para la búsqueda por contenido (" + st.embedded + " de " + st.total + " listos).</p>" : "";
      results.innerHTML = '<div class="empty">' + I("search", "xl") + "<h2>Sin resultados</h2>" + extra +
        (mode === "quick" ? "<p>Prueba «Texto exacto» o «Por contenido».</p>" : "") + "</div>";
      return;
    }
    var list = res.slice();
    var verdicts = S.lib.verdicts;
    if (verdicts) {
      list.sort(function (a, b) {
        var va = verdicts[a.id], vb = verdicts[b.id];
        var ra = va ? (va.relevant ? 0 : 2) : 1, rb = vb ? (vb.relevant ? 0 : 2) : 1;
        return ra - rb;
      });
    }
    results.innerHTML = list.map(function (p) {
      return cardHtml(p, { passages: true, verdict: verdicts ? verdicts[p.id] : null });
    }).join("");
  }

  function verifyResults() {
    var res = (S.lib.results || []).slice(0, 12);
    var btn = document.getElementById("verify");
    if (btn) { btn.disabled = true; btn.innerHTML = I("loader", "spin") + "Verificando…"; }
    var candidates = res.map(function (p) {
      return { id: p.id, title: p.title, summary: p.summary || "", results: p.results || "",
               figures_text: p.figures_text || "", passages: p.passages || [] };
    });
    call("verify_search", S.lib.query, candidates).then(function (verdicts) {
      var map = {};
      verdicts.forEach(function (v) { map[v.paper_id] = v; });
      S.lib.verdicts = map;
      renderResults(S.lib.results);
    }).catch(function (e) {
      if (btn) { btn.disabled = false; btn.innerHTML = I("sparkles") + "Verificar con Gemini"; }
      fail(e);
    });
  }

  function paperStatus(p) {
    if (p.missing) return ["err", "No encontrado"];
    if (p.meta_status === "error" || p.embed_status === "error") return ["err", "Error"];
    var analyzed = (p.meta_status === "done" || p.meta_status === "legacy") && p.embed_status === "done";
    if (analyzed) return p.meta_status === "legacy" ? ["neutral", "Importado"] : ["ok", "Analizado"];
    return ["pending", "Pendiente"];
  }
  function statusPill(p) {
    var s = paperStatus(p);
    return '<span class="status ' + s[0] + '">' + s[1] + "</span>";
  }

  function markSnippet(text) {
    return esc(text).replace(/\u0002/g, "<mark>").replace(/\u0003/g, "</mark>");
  }

  function cardHtml(p, opts) {
    opts = opts || {};
    var lists = (p.lists || []).map(function (id) {
      var l = listById(id);
      return l ? '<span class="chip list"><span class="dot" style="width:7px;height:7px;background:' + esc(l.color) + '"></span>' + esc(l.name) + "</span>" : "";
    }).join("");
    var kws = (p.keywords || "").split(",").map(function (k) { return k.trim(); }).filter(Boolean).slice(0, 5)
      .map(function (k) { return '<span class="chip">' + esc(k) + "</span>"; }).join("");
    var meta = [p.authors, p.year, p.venue].filter(Boolean).map(esc).join(" · ");
    var passages = "";
    if (opts.passages && p.passages) {
      passages = p.passages.map(function (ps) {
        var where = ps.kind === "figure" ? "Figura" : ps.kind === "summary" ? "Resumen" : "pág. " + ps.page;
        return '<div class="passage"><span class="pg">' + where + "</span>" + markSnippet(ps.text) + "</div>";
      }).join("");
      if (p.hits) passages = '<div class="small faint" style="margin-top:6px">' + p.hits + " coincidencias</div>" + passages;
    }
    var verdict = "";
    if (opts.verdict) {
      var v = opts.verdict;
      verdict = '<div class="verdict ' + (v.relevant ? "yes" : "no") + '">' + I(v.relevant ? "checkCircle" : "xCircle") +
        "<div><b>" + (v.relevant ? "Relevante" : "No parece relevante") + '</b> <span class="faint">· confianza ' + esc(v.confidence) +
        "</span><br>" + esc(v.explanation) + "</div></div>";
    }
    var err = "";
    if ((p.meta_status === "error" || p.embed_status === "error") && !p.missing) {
      err = '<div class="card-error">' + I("alert") + "<div><b>" + esc(p.error_title || "Error al analizar") + "</b>" +
        (p.error_step_name ? " <span>· en " + esc(p.error_step_name.toLowerCase()) + "</span>" : "") +
        (p.fail_count > 1 ? " <span>· " + p.fail_count + " intentos</span>" : "") +
        (p.meta_error ? "<br><span>" + esc(p.meta_error) + "</span>" : "") + "</div></div>";
    }
    return '<div class="card" data-paper="' + p.id + '"><div class="card-top"><div class="grow"><h3>' + esc(p.title || p.filename) + "</h3>" +
      (meta ? '<div class="meta">' + meta + "</div>" : "") +
      '<div class="file">' + I("file") + esc(p.filename) + "</div></div>" + statusPill(p) + "</div>" +
      ((lists || kws) ? '<div class="chips">' + lists + kws + "</div>" : "") + err + verdict + passages + "</div>";
  }

  /* ------------------------------------------------------- ficha artículo */
  var PAPER_SECTIONS = [["summary", "Resumen"], ["problem", "Problema que abordan"], ["method", "Método"],
                        ["results", "Resultados"]];

  function viewPaper() {
    var id = S.nav.id;
    if (!document.querySelector(".paper-title")) main.innerHTML = '<section class="view"><div class="view-body narrow">' + skeleton(3) + "</div></section>";
    call("get_paper", id).then(function (p) {
      if (S.nav.type !== "paper" || S.nav.id !== id) return;
      renderPaper(p, false);
    }).catch(function (e) { fail(e); back(); });
  }

  function techDetails(d) {
    if (!d) return "";
    var rows = [];
    function add(k, v) { if (v !== undefined && v !== null && v !== "") rows.push("<dt>" + esc(k) + "</dt><dd>" + esc(String(v)) + "</dd>"); }
    add("Paso", d.step_name || d.step);
    add("Categoría", d.kind);
    add("Código HTTP", d.code);
    add("Estado", d.status);
    add("Modelo", d.model);
    add("Intentos", d.attempts);
    if (d.quota) add("Cuota", [d.quota.quotaId, d.quota.quotaValue ? "límite " + d.quota.quotaValue : ""].filter(Boolean).join(" · "));
    if (d.retry_after) add("Gemini pidió esperar", d.retry_after + " s");
    if (d.usage) {
      add("Tokens", [d.usage.prompt_tokens ? "entrada " + fmtNum(d.usage.prompt_tokens) : "",
                     d.usage.output_tokens ? "salida " + fmtNum(d.usage.output_tokens) : "",
                     d.usage.finish_reason ? "fin: " + d.usage.finish_reason : ""].filter(Boolean).join(" · "));
    }
    add("Excepción", d.exception);
    add("Nota", d.note);
    if (!rows.length && !d.raw) return "";
    return '<details class="tech"><summary>Detalles técnicos</summary><dl class="kv">' + rows.join("") + "</dl>" +
      (d.raw ? "<pre>" + esc(d.raw) + "</pre>" : "") + "</details>";
  }

  function errorAlert(p) {
    if (!(p.meta_status === "error" || p.embed_status === "error")) return "";
    var d = p.error_detail || {};
    return '<div class="alert err">' + I("alert", "lg") + '<div class="grow"><b>' + esc(d.title || "Error al analizar") +
      (d.step_name ? ' <span class="muted" style="font-weight:400">· falló en: ' + esc(d.step_name) + "</span>" : "") + "</b>" +
      "<p>" + esc(p.meta_error || d.message || "") + "</p>" +
      (d.hint ? '<p class="muted">' + esc(d.hint) + "</p>" : "") +
      '<p class="small faint">' + (p.fail_count ? p.fail_count + (p.fail_count === 1 ? " intento fallido" : " intentos fallidos") : "") +
      (p.error_at ? " · último " + fmtDate(p.error_at) : "") + "</p>" + techDetails(d) +
      '<div class="actions"><button class="btn sm" id="p-retry">' + I("retry") + "Reintentar ahora</button>" +
      '<button class="btn sm ghost" id="p-diag">' + I("wifi") + "Diagnóstico de conexión</button></div></div></div>";
  }

  function logHtml(entries, withPaper) {
    if (!entries || !entries.length) return '<p class="small faint" style="margin:0">Sin actividad registrada.</p>';
    return '<ul class="log">' + entries.map(function (e) {
      return '<li><span class="when">' + fmtDate(e.ts) + "</span>" + I(e.ok ? "checkCircle" : "xCircle", e.ok ? "ok" : "err") +
        '<div class="what">' + (withPaper ? '<span class="t" data-goto-paper="' + e.paper_id + '">' + esc(e.title || e.filename || "Artículo") + "</span>" : "") +
        '<span class="m">' + esc(e.step_name || e.step) + " — " + esc(e.message || (e.ok ? "correcto" : "error")) + "</span></div>" +
        '<span class="dur">' + (e.duration ? fmtSecs(e.duration) : "") + "</span></li>";
    }).join("") + "</ul>";
  }

  function renderPaper(p, editing) {
    var st = S.state;
    var listChips = st.lists.map(function (l) {
      var on = p.lists.indexOf(l.id) >= 0;
      return '<span class="chip list click' + (on ? " on" : "") + '" data-toggle-list="' + l.id + '">' +
        (on ? I("check") : '<span class="dot" style="width:7px;height:7px;background:' + esc(l.color) + '"></span>') + esc(l.name) + "</span>";
    }).join("") + '<span class="chip list click" id="new-list-chip">' + I("plus") + "Nueva lista…</span>";

    var fieldsHtml;
    if (editing) {
      fieldsHtml = '<div class="section editing">' +
        [["title", "Título"], ["authors", "Autores"], ["year", "Año"], ["venue", "Revista / repositorio"], ["doi", "DOI"],
         ["keywords", "Palabras clave (separadas por comas)"]].map(function (f) {
          return '<label class="field">' + f[1] + '</label><input class="input" data-f="' + f[0] + '" value="' + esc(p[f[0]] || "") + '">';
        }).join("") +
        PAPER_SECTIONS.map(function (f) {
          return '<label class="field">' + f[1] + '</label><textarea class="input" rows="4" data-f="' + f[0] + '">' + esc(p[f[0]] || "") + "</textarea>";
        }).join("") +
        '<div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" id="edit-cancel">Cancelar</button>' +
        '<button class="btn primary" id="edit-save">Guardar cambios</button></div></div>';
    } else {
      var figs = (p.figures || []).map(function (f) {
        return '<div class="figure-item"><b>' + esc(f.label) + '</b><div class="md">' + Render.markdown(f.description).replace(/^<p>|<\/p>\s*$/g, "") + "</div></div>";
      }).join("");
      fieldsHtml = PAPER_SECTIONS.filter(function (f) { return p[f[0]]; }).map(function (f) {
        return '<div class="section"><h4>' + f[1] + '</h4><div class="md" data-md="' + f[0] + '"></div></div>';
      }).join("") +
        (figs ? '<div class="section"><h4>Figuras y tablas</h4>' + figs + "</div>" : "") +
        (p.keywords ? '<div class="section"><h4>Palabras clave</h4><div class="chips">' + p.keywords.split(",").map(function (k) {
          return k.trim() ? '<span class="chip">' + esc(k.trim()) + "</span>" : "";
        }).join("") + "</div></div>" : "");
      if (!p.summary && !p.problem && p.meta_status !== "legacy" && p.meta_status !== "error") {
        fieldsHtml = '<div class="alert info">' + I("clock", "lg") + '<div class="grow"><b>Pendiente de análisis</b><p>' +
          (st.has_api_key ? "Este artículo está en la cola para analizarse con Gemini." :
            "Añade tu clave de Gemini en Ajustes para analizar este artículo.") + "</p></div></div>" + fieldsHtml;
      }
    }

    var chatsHtml = p.chats.length ? p.chats.map(function (c) {
      return '<div class="chat-link">' + I("chat") + '<span class="t" data-open-chat="' + esc(c.id) + '">' + esc(c.title) + "</span>" +
        '<span class="faint small">' + c.n_messages + " mensajes · " + fmtDate(c.updated_at) + "</span></div>";
    }).join("") : '<p class="faint small" style="margin:0">Aún no hay conversaciones sobre este artículo.</p>';

    var meta = [p.authors, p.year, p.venue].filter(Boolean).map(esc).join(" · ");
    var fileBits = [esc(p.filename), fmtPages(p.n_pages), fmtSize(p.size), p.root_name ? esc(p.root_name) : "",
                    p.has_text ? "" : "PDF escaneado (sin capa de texto)",
                    p.analysis_model ? "analizado con " + esc(p.analysis_model) + (p.analysis_tokens ? " (" + fmtNum(p.analysis_tokens) + " tokens)" : "") : ""]
      .filter(Boolean).join(" · ");
    main.innerHTML = '<section class="view"><div class="view-body narrow">' + backButton() +
      '<div class="row" style="align-items:flex-start"><h1 class="paper-title" style="flex:1">' + esc(p.title || p.filename) + "</h1>" +
      '<div style="margin-top:7px">' + statusPill(p) + "</div></div>" +
      (meta ? '<div class="paper-meta">' + meta + "</div>" : "") +
      (p.doi ? '<div class="small faint">' + esc(p.doi) + "</div>" : "") +
      '<div class="paper-file">' + I("file") + fileBits + "</div>" +
      '<div class="paper-actions">' +
      '<button class="btn primary" id="p-chat">' + I("chat") + (p.chats.length ? "Continuar conversación" : "Chatear con Gemini") + "</button>" +
      (p.chats.length ? '<button class="btn" id="p-newchat">' + I("plus") + "Nueva conversación</button>" : "") +
      '<button class="btn" id="p-open">' + I("open") + "Abrir PDF</button>" +
      '<button class="btn" id="p-reveal">' + I("finder") + "Mostrar en Finder</button>" +
      (editing ? "" : '<button class="btn" id="p-edit">' + I("edit") + "Editar datos</button>") +
      '<button class="btn" id="p-reanalyze">' + I("retry") + "Analizar de nuevo</button>" +
      (p.n_snippets ? '<button class="btn" id="p-snips">' + I("bookmark") + p.n_snippets + " fragmentos</button>" : "") +
      "</div>" + errorAlert(p) +
      '<div class="section"><h4>Listas</h4><div class="chips">' + listChips + "</div></div>" +
      fieldsHtml +
      '<div class="section"><h4>Conversaciones</h4>' + chatsHtml + "</div>" +
      '<div class="section"><h4>Mis notas</h4><textarea class="input" id="p-notes" rows="4" placeholder="Notas personales sobre este artículo (se guardan solas)">' +
      esc(p.user_notes || "") + "</textarea></div>" +
      '<div class="section"><h4>Historial de procesamiento</h4>' + logHtml(p.log, false) + "</div>" +
      "</div></section>";

    qsa("[data-md]", main).forEach(function (el) { Render.into(el, p[el.getAttribute("data-md")]); });

    function byId(x) { return document.getElementById(x); }
    byId("p-chat").onclick = function () { go({ type: "chat", paperId: p.id, chatId: p.chats.length ? p.chats[0].id : null }); };
    if (byId("p-newchat")) byId("p-newchat").onclick = function () { go({ type: "chat", paperId: p.id, chatId: null }); };
    byId("p-open").onclick = function () { call("open_pdf", p.id).catch(fail); };
    byId("p-reveal").onclick = function () { call("reveal", p.id, "pdf").catch(fail); };
    if (byId("p-edit")) byId("p-edit").onclick = function () { renderPaper(p, true); };
    if (byId("p-retry")) byId("p-retry").onclick = function () {
      call("retry_failed", null, [p.id]).then(function () { toast("En cola para reintentar"); go({ type: "processing" }); }).catch(fail);
    };
    if (byId("p-diag")) byId("p-diag").onclick = function () { S.runDiag = true; go({ type: "processing" }); };
    if (byId("p-snips")) byId("p-snips").onclick = function () {
      S.snip = { q: "", kind: "", tag: "", paperId: p.id, paperTitle: p.title };
      go({ type: "snippets" });
    };
    byId("p-reanalyze").onclick = function () {
      confirmBox("Analizar de nuevo", "Se enviará el PDF a Gemini para regenerar resumen, palabras clave y descripciones de figuras. Tus ediciones manuales de esos campos se sobrescribirán.", "Analizar")
        .then(function (ok) { if (ok) call("reanalyze", p.id, "one").then(function () { toast("En cola para analizarse"); }).catch(fail); });
    };
    byId("p-notes").onblur = function (e) {
      if (e.target.value !== (p.user_notes || "")) {
        p.user_notes = e.target.value;
        call("update_paper", p.id, { user_notes: e.target.value }).then(function () { toast("Notas guardadas"); }).catch(fail);
      }
    };
    qsa("[data-toggle-list]", main).forEach(function (chip) {
      chip.onclick = function () {
        var lid = +chip.getAttribute("data-toggle-list");
        var member = p.lists.indexOf(lid) < 0;
        call("set_paper_list", p.id, lid, member).then(function () {
          if (member) p.lists.push(lid); else p.lists.splice(p.lists.indexOf(lid), 1);
          renderPaper(p, editing);
          refreshState();
        }).catch(fail);
      };
    });
    byId("new-list-chip").onclick = function () {
      listDialog(null).then(function (l) {
        if (l && l.id) call("set_paper_list", p.id, l.id, true).then(function () {
          p.lists.push(l.id);
          return refreshState().then(function () { renderPaper(p, editing); });
        }).catch(fail);
      });
    };
    qsa("[data-open-chat]", main).forEach(function (el) {
      el.onclick = function () { go({ type: "chat", paperId: p.id, chatId: el.getAttribute("data-open-chat") }); };
    });
    if (editing) {
      byId("edit-cancel").onclick = function () { renderPaper(p, false); };
      byId("edit-save").onclick = function () {
        var fields = {};
        qsa("[data-f]", main).forEach(function (el) {
          var k = el.getAttribute("data-f");
          if (el.value !== (p[k] || "")) fields[k] = el.value;
        });
        call("update_paper", p.id, fields).then(function () { toast("Cambios guardados"); viewPaper(); }).catch(fail);
      };
    }
  }

  /* ------------------------------------------------------- procesamiento */
  function viewProcessing() {
    main.innerHTML = '<section class="view"><div class="view-header"><h1>Procesamiento</h1>' +
      '<div class="sub">Análisis de los artículos con Gemini: qué falta, qué falló y por qué.</div></div>' +
      '<div class="view-body"><div class="narrow" id="proc">' + skeleton(3) + "</div></div></section>";
    loadProcessing();
    if (S.runDiag) { S.runDiag = false; setTimeout(runDiagnosis, 300); }
  }

  function loadProcessing() {
    return call("get_processing").then(function (d) {
      S.proc = d;
      if (S.nav.type === "processing") renderProcessing(d);
    }).catch(fail);
  }

  function renderProcessing(d) {
    var el = document.getElementById("proc");
    if (!el) return;
    var c = d.counts, total = c.total || 0;
    function pct(n) { return total ? (100 * n / total).toFixed(2) + "%" : "0"; }
    var stats = '<div class="stats">' +
      '<div class="stat click" data-filter=""><div class="label">' + I("library") + 'Total</div><div class="value">' + total + "</div></div>" +
      '<div class="stat ok click" data-filter="analyzed"><div class="label">' + I("checkCircle") + 'Analizados</div><div class="value">' + c.analyzed + "</div></div>" +
      '<div class="stat pending click" data-filter="pending"><div class="label">' + I("clock") + 'Pendientes</div><div class="value">' + c.pending + "</div></div>" +
      '<div class="stat err click" data-filter="error"><div class="label">' + I("alert") + 'Con errores</div><div class="value">' + c.error + "</div></div></div>" +
      '<div class="progress lg" style="margin:14px 0 6px"><div class="seg-ok" style="width:' + pct(c.analyzed) + '"></div>' +
      '<div class="seg-err" style="width:' + pct(c.error) + '"></div><div class="seg-pend" style="width:' + pct(c.pending) + '"></div></div>' +
      '<div class="small faint">' + fmtNum(d.tokens_total) + " tokens usados en análisis · " + d.analyses_today + " análisis hoy · modelo de análisis: " +
      esc(d.models.index_model) + " · límite " + d.limits.rpm_generate + " peticiones/min · espera máxima " + d.limits.request_timeout + " s</div>";

    var groups = d.groups.map(function (g) {
      return '<div class="group"><div class="count">' + g.count + '</div><div class="grow"><b>' + esc(g.title) + "</b>" +
        (g.permanent ? ' <span class="status neutral">no se reintenta solo</span>' : "") + "<p>" + esc(g.hint) + "</p></div>" +
        '<button class="btn sm" data-retry-kind="' + esc(g.kind) + '">' + I("retry") + "Reintentar</button></div>";
    }).join("");

    var failed = d.failed.length ? '<table class="tbl"><thead><tr><th>Artículo</th><th>Causa</th><th>Paso</th><th>Intentos</th><th>Cuándo</th><th></th></tr></thead><tbody>' +
      d.failed.map(function (f) {
        var det = f.error_detail || {};
        return '<tr><td class="t"><a href="#" data-goto-paper="' + f.id + '">' + esc(f.title || f.filename) + "</a>" +
          '<div class="small muted">' + esc(f.meta_error || "") + "</div>" +
          '<div class="small faint">' + [fmtPages(f.n_pages), fmtSize(f.size), f.has_text ? "" : "sin texto"].filter(Boolean).join(" · ") + "</div></td>" +
          "<td>" + esc(det.title || f.error_kind || "") + "</td><td>" + esc(det.step_name || f.error_step || "") + "</td>" +
          '<td class="num">' + (f.fail_count || 1) + '</td><td class="faint">' + fmtDate(f.error_at) + "</td>" +
          '<td><button class="icon-btn" title="Reintentar" data-retry-id="' + f.id + '">' + I("retry") + "</button></td></tr>";
      }).join("") + "</tbody></table>" : "";

    el.innerHTML = stats +
      '<div class="section" id="run-card"></div>' +
      (groups ? '<div class="section"><div class="row"><h3 style="flex:1;margin:0">Errores por causa</h3>' +
        '<button class="btn sm" id="retry-all">' + I("retry") + "Reintentar todos (" + c.error + ")</button></div>" + groups + "</div>" : "") +
      (failed ? '<div class="section"><h3>Artículos con errores</h3>' + failed + "</div>" : "") +
      '<div class="section" id="diag-card"><div class="row"><h3 style="flex:1;margin:0">Diagnóstico de conexión</h3>' +
      '<button class="btn sm" id="diag-run">' + I("wifi") + "Comprobar ahora</button></div>" +
      '<p class="small muted" style="margin:4px 0 0">Comprueba la clave, la conexión con Google, que los modelos configurados existen y que responden (gasta 1 petición de cuota).</p>' +
      '<div id="diag-out"></div></div>' +
      '<div class="section"><div class="row"><h3 style="flex:1;margin:0">Actividad reciente</h3>' +
      (d.log.length ? '<button class="btn sm ghost" id="log-clear">' + I("trash") + "Borrar registro</button>" : "") + "</div>" +
      logHtml(d.log, true) + "</div>";

    renderRunCard(d.job);
    renderDiag();
    qsa("[data-filter]", el).forEach(function (s) {
      s.onclick = function () {
        S.lib.status = s.getAttribute("data-filter");
        S.lib.query = ""; S.lib.results = null;
        go({ type: "all" }, true);
      };
    });
    qsa("[data-retry-kind]", el).forEach(function (b) {
      b.onclick = function () { retry(b.getAttribute("data-retry-kind"), null); };
    });
    qsa("[data-retry-id]", el).forEach(function (b) {
      b.onclick = function () { retry(null, [+b.getAttribute("data-retry-id")]); };
    });
    var ra = document.getElementById("retry-all");
    if (ra) ra.onclick = function () { retry(null, null); };
    document.getElementById("diag-run").onclick = runDiagnosis;
    var lc = document.getElementById("log-clear");
    if (lc) lc.onclick = function () { call("clear_log").then(loadProcessing).catch(fail); };
  }

  function retry(kind, ids) {
    call("retry_failed", kind, ids).then(function (n) {
      toast(n ? n + " artículos en cola para reintentar" : "No hay nada que reintentar");
      loadProcessing();
    }).catch(fail);
  }

  function renderRunCard(job) {
    var el = document.getElementById("run-card");
    if (!el || !job) return;
    var d = S.proc || { pending: 0, counts: {} };
    var html;
    if (job.running && job.kind === "process") {
      var pct = job.total ? Math.round(100 * job.current / job.total) : 0;
      html = '<div class="run-card">' + I("loader", "lg spin") + '<div class="grow">' +
        '<div class="small faint">Analizando ' + Math.min(job.current + 1, job.total) + " de " + job.total + "</div>" +
        '<div class="now">' + esc(job.detail || "") + "</div>" +
        '<div class="step">' + esc(job.step || "") + "</div>" +
        '<div class="progress"><div style="width:' + pct + '%"></div></div>' +
        '<div class="run-meta"><span>Correctos: <b>' + (job.ok || 0) + "</b></span><span>Con error: <b>" + (job.failed || 0) + "</b></span>" +
        (job.eta ? "<span>Tiempo restante aprox.: <b>" + fmtSecs(job.eta) + "</b></span>" : "") + "</div></div>" +
        '<button class="btn sm" id="run-stop">' + I("stop") + "Detener</button></div>";
    } else if (job.running && job.kind === "scan") {
      html = '<div class="run-card">' + I("loader", "lg spin") + '<div class="grow"><div class="now">' + esc(job.label) + "</div>" +
        '<div class="step">' + esc(job.detail || "") + "</div></div></div>";
    } else {
      var last = job.last_run;
      var paused = job.paused;
      html = "";
      if (paused) {
        html += '<div class="alert warn" style="margin-top:0">' + I("pause", "lg") + '<div class="grow"><b>Análisis en pausa: ' + esc(paused.title) + "</b>" +
          "<p>" + esc(paused.message || "") + "</p>" + (paused.hint ? '<p class="muted">' + esc(paused.hint) + "</p>" : "") + techDetails(paused) + "</div></div>";
      }
      html += '<div class="run-card">' + I(d.pending ? "clock" : "checkCircle", "lg") + '<div class="grow">' +
        '<div class="now">' + (d.pending ? d.pending + " artículos pendientes de analizar" : "Todo está al día") + "</div>" +
        '<div class="step">' + (last ? "Última ejecución " + fmtDate(last.finished_at) + ": " + last.ok + " correctos, " + last.failed +
          " con error en " + fmtSecs(last.seconds) + (last.cancelled ? " (detenida)" : "") : "Aún no se ha ejecutado en esta sesión.") + "</div></div>" +
        (d.pending ? '<button class="btn primary" id="run-start">' + I("play") + "Analizar pendientes</button>" : "") + "</div>";
    }
    el.innerHTML = html;
    var stop = document.getElementById("run-stop");
    if (stop) stop.onclick = function () { call("cancel_job").catch(fail); };
    var start = document.getElementById("run-start");
    if (start) start.onclick = function () {
      call("start_processing").then(function () { toast("Analizando…"); }).catch(fail);
    };
  }

  function runDiagnosis() {
    var out = document.getElementById("diag-out");
    var btn = document.getElementById("diag-run");
    if (!out) return;
    if (btn) { btn.disabled = true; btn.innerHTML = I("loader", "spin") + "Comprobando…"; }
    out.innerHTML = "";
    call("diagnose").then(function (checks) {
      S.diag = checks;
      renderDiag();
    }).catch(fail).then(function () {
      var b = document.getElementById("diag-run");
      if (b) { b.disabled = false; b.innerHTML = I("wifi") + "Comprobar ahora"; }
    });
  }
  function renderDiag() {
    var out = document.getElementById("diag-out");
    if (!out || !S.diag) return;
    out.innerHTML = '<ul class="checks">' + S.diag.map(function (c) {
      return "<li>" + I(c.ok ? "checkCircle" : "xCircle", c.ok ? "ok" : "err") + '<div class="grow"><b>' + esc(c.name) + "</b>" +
        (c.ms ? ' <span class="faint small">' + c.ms + " ms</span>" : "") + '<div class="small muted">' + esc(c.message) + "</div>" +
        (c.info && c.info.hint && !c.ok ? '<div class="small">' + esc(c.info.hint) + "</div>" : "") +
        (c.info && !c.ok ? techDetails(c.info) : "") + "</div></li>";
    }).join("") + "</ul>";
  }

  /* ---------------------------------------------------------------- chat */
  function viewChat() {
    var nav = S.nav;
    var token = {};
    S.chatToken = token;
    call("get_paper", nav.paperId).then(function (paper) {
      var p = nav.chatId ? call("get_chat", paper.id, nav.chatId) : call("new_chat", paper.id);
      return p.then(function (chat) {
        if (S.chatToken !== token) return;
        S.chat = { paper: paper, chats: paper.chats, current: chat, streaming: null };
        renderChat();
      });
    }).catch(function (e) { fail(e); back(); });
  }

  function renderChat() {
    var c = S.chat, paper = c.paper, chat = c.current;
    main.innerHTML = '<section class="view"><div class="chat-layout">' +
      '<div class="chat-list">' + backButton() +
      '<button class="btn sm" id="c-new" style="width:100%;justify-content:center;margin:4px 0 12px">' + I("plus") + "Nueva conversación</button>" +
      '<div id="c-list"></div></div>' +
      '<div class="chat-main"><div class="chat-head"><div class="titles">' +
      '<div class="ptitle" id="c-ptitle" title="Ver ficha del artículo">' + I("file") + esc(paper.title || paper.filename) + "</div>" +
      '<div class="ctitle" id="c-title" title="Pulsa para renombrar">' + esc(chat.title) + "</div></div>" +
      '<button class="btn sm" id="c-pdf">' + I("open") + "Abrir PDF</button>" +
      '<button class="btn sm" id="c-folder" title="Los chats se guardan en la carpeta del artículo">' + I("finder") + "Carpeta</button>" +
      '</div><div class="messages" id="msgs"></div>' +
      '<div class="composer"><div class="composer-inner"><textarea id="c-input" rows="1" placeholder="Pregunta sobre el artículo…"></textarea>' +
      '<button class="send-btn" id="c-send" title="Enviar">' + I("send") + '</button><button class="send-btn stop hidden" id="c-stop" title="Detener">' + I("stop") + "</button></div>" +
      '<div class="hint"><kbd>Enter</kbd> enviar · <kbd>Mayús</kbd>+<kbd>Enter</kbd> nueva línea · selecciona texto de una respuesta para guardarlo</div></div>' +
      "</div></div></section>";
    renderChatList();
    renderMessages();

    var input = document.getElementById("c-input");
    input.addEventListener("input", autoGrow);
    input.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMessage(); }
    });
    document.getElementById("c-send").onclick = sendMessage;
    document.getElementById("c-stop").onclick = function () {
      if (S.chat && S.chat.streaming) call("cancel_message", S.chat.streaming.reqId);
    };
    document.getElementById("c-new").onclick = function () {
      call("new_chat", paper.id).then(function (ch) { S.chat.current = ch; renderChat(); }).catch(fail);
    };
    document.getElementById("c-ptitle").onclick = function () { go({ type: "paper", id: paper.id }); };
    document.getElementById("c-pdf").onclick = function () { call("open_pdf", paper.id).catch(fail); };
    document.getElementById("c-folder").onclick = function () { call("reveal", paper.id, "chats").catch(fail); };
    document.getElementById("c-title").onclick = function () {
      if (!chat.messages.length) return;
      promptBox("Renombrar conversación", "Título", chat.title).then(function (v) {
        if (!v) return;
        call("rename_chat", paper.id, chat.id, v).then(function () {
          chat.title = v;
          document.getElementById("c-title").textContent = v;
          refreshChatList();
        }).catch(fail);
      });
    };
    setTimeout(function () { input.focus(); }, 30);
  }

  function autoGrow() {
    var el = document.getElementById("c-input");
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 220) + "px";
  }

  function refreshChatList() {
    return call("list_chats", S.chat.paper.id).then(function (list) {
      S.chat.chats = list;
      renderChatList();
    }).catch(function () {});
  }

  function renderChatList() {
    var c = S.chat;
    var el = document.getElementById("c-list");
    if (!el) return;
    el.innerHTML = c.chats.length ? c.chats.map(function (ch) {
      return '<div class="nav-item' + (ch.id === c.current.id ? " active" : "") + '" data-chat="' + esc(ch.id) + '">' +
        '<span class="label" title="' + esc(fmtDate(ch.updated_at)) + '">' + esc(ch.title) + "</span>" +
        '<button class="icon-btn more" data-chat-menu="' + esc(ch.id) + '">' + I("more") + "</button></div>";
    }).join("") : '<div class="side-empty">Las conversaciones se guardan en la carpeta del artículo.</div>';
    el.onclick = function (e) {
      var m = e.target.closest("[data-chat-menu]");
      if (m) {
        e.stopPropagation();
        var cid = m.getAttribute("data-chat-menu");
        menu(e.clientX, e.clientY, [{ label: "Eliminar conversación…", icon: "trash", danger: true, action: function () {
          confirmBox("Eliminar conversación", "Se borrará el archivo de esta conversación. Los fragmentos que guardaste de ella se conservan.", "Eliminar", true)
            .then(function (ok) {
              if (!ok) return;
              call("delete_chat", c.paper.id, cid).then(function () {
                if (c.current.id === cid) {
                  return call("new_chat", c.paper.id).then(function (ch) { c.current = ch; return refreshChatList().then(renderChat); });
                }
                return refreshChatList();
              }).catch(fail);
            });
        } }]);
        return;
      }
      var item = e.target.closest("[data-chat]");
      if (!item || S.chat.streaming) return;
      call("get_chat", c.paper.id, item.getAttribute("data-chat")).then(function (ch) {
        c.current = ch;
        renderChat();
      }).catch(fail);
    };
  }

  var SUGGESTIONS = ["Resúmeme el artículo en lenguaje sencillo", "¿Cuál es la idea principal y por qué es importante?",
                     "Explícame la figura más importante", "¿Qué aproximaciones y métodos usan?",
                     "¿Qué conceptos necesito dominar para entenderlo?", "Deriva paso a paso la ecuación principal"];

  function renderMessages() {
    var c = S.chat, box = document.getElementById("msgs");
    if (!box) return;
    if (!c.current.messages.length) {
      box.innerHTML = '<div class="suggestions"><div class="hero">' + I("sparkles", "lg") + "</div>" +
        "<h2>¿Qué quieres entender del artículo?</h2>" +
        '<p class="muted">Gemini tiene el PDF completo (texto, ecuaciones y figuras) como contexto.</p><div class="sugg-grid">' +
        SUGGESTIONS.map(function (s) { return '<div class="sugg" data-suggest="' + esc(s) + '">' + esc(s) + "</div>"; }).join("") + "</div></div>";
      qsa("[data-suggest]", box).forEach(function (el) {
        el.onclick = function () {
          document.getElementById("c-input").value = el.getAttribute("data-suggest");
          sendMessage();
        };
      });
      return;
    }
    box.innerHTML = "";
    var msgs = c.current.messages;
    msgs.forEach(function (m, i) { box.appendChild(messageEl(m, i === msgs.length - 1)); });
    box.scrollTop = box.scrollHeight;
  }

  function messageEl(m, isLast) {
    var el = document.createElement("div");
    el.className = "msg " + (m.role === "user" ? "user" : "model");
    el.setAttribute("data-mid", m.id || "");
    el.innerHTML = '<div class="avatar">' + (m.role === "user" ? "Tú" : I("sparkles")) +
      '</div><div class="body"><div class="bubble"></div><div class="msg-actions"></div></div>';
    var bubble = el.querySelector(".bubble");
    if (m.role === "user") bubble.textContent = m.text;
    else { bubble.classList.add("md"); Render.into(bubble, m.text); }
    var actions = el.querySelector(".msg-actions");
    if (m.role === "user") {
      actions.innerHTML = '<button data-a="copy">' + I("copy") + "Copiar</button>";
    } else {
      actions.innerHTML = '<button data-a="save">' + I("bookmark") + "Guardar</button>" +
        '<button data-a="copy">' + I("copy") + "Copiar</button>" +
        (isLast ? '<button data-a="regen">' + I("refresh") + "Regenerar</button>" : "");
    }
    actions.onclick = function (e) {
      var b = e.target.closest("[data-a]");
      if (!b) return;
      var a = b.getAttribute("data-a");
      if (a === "copy") copyText(m.text);
      if (a === "save") snippetDialog({ content: m.text, message_id: m.id });
      if (a === "regen") sendMessage(true);
    };
    return el;
  }

  function setStreaming(on) {
    var send = document.getElementById("c-send"), stop = document.getElementById("c-stop");
    if (send) send.classList.toggle("hidden", on);
    if (stop) stop.classList.toggle("hidden", !on);
  }

  function sendMessage(regenerate) {
    var c = S.chat;
    if (!c || c.streaming) return;
    var input = document.getElementById("c-input");
    var text = regenerate === true ? null : input.value.trim();
    if (regenerate !== true && !text) return;
    if (regenerate === true) {
      while (c.current.messages.length && c.current.messages[c.current.messages.length - 1].role === "model") c.current.messages.pop();
    } else {
      c.current.messages.push({ role: "user", text: text, id: "" });
      input.value = "";
      autoGrow();
    }
    renderMessages();
    var reqId = "r" + Date.now() + Math.floor(Math.random() * 1000);
    var holder = messageEl({ role: "model", text: "" }, false);
    holder.querySelector(".msg-actions").innerHTML = "";
    var bubble = holder.querySelector(".bubble");
    bubble.classList.add("typing");
    var box = document.getElementById("msgs");
    box.appendChild(holder);
    box.scrollTop = box.scrollHeight;
    c.streaming = { reqId: reqId, text: "", bubble: bubble, scheduled: false };
    setStreaming(true);
    var chatForCall = JSON.parse(JSON.stringify(c.current));
    if (regenerate !== true) chatForCall.messages.pop();

    call("send_message", c.paper.id, chatForCall, text, reqId, regenerate === true).then(function (res) {
      if (S.chat !== c) return;
      c.streaming = null;
      setStreaming(false);
      c.current = res.chat;
      renderMessages();
      var t = document.getElementById("c-title");
      if (t) t.textContent = c.current.title;
      if (res.error) {
        var err = document.createElement("div");
        err.className = "msg model error";
        err.innerHTML = '<div class="avatar">' + I("alert") + '</div><div class="body"><div class="bubble">' + esc(res.error) +
          ' <button class="btn sm" id="retry">' + I("retry") + "Reintentar</button></div></div>";
        document.getElementById("msgs").appendChild(err);
        document.getElementById("retry").onclick = function () { sendMessage(true); };
        document.getElementById("msgs").scrollTop = 1e9;
      }
      refreshChatList();
    }).catch(function (e) {
      c.streaming = null;
      setStreaming(false);
      fail(e);
    });
  }

  on("chat_chunk", function (p) {
    var c = S.chat;
    if (!c || !c.streaming || c.streaming.reqId !== p.req_id) return;
    var st = c.streaming;
    if (p.reset) st.text = ""; else st.text += p.text;
    if (st.scheduled) return;
    st.scheduled = true;
    setTimeout(function () {
      st.scheduled = false;
      if (!st.bubble.isConnected) return;
      var box = document.getElementById("msgs");
      var atBottom = box && box.scrollHeight - box.scrollTop - box.clientHeight < 80;
      Render.into(st.bubble, st.text);
      if (box && atBottom) box.scrollTop = box.scrollHeight;
    }, 60);
  });

  /* Guardar una selección del chat como fragmento */
  var selPop = null;
  function hideSelPop() { if (selPop) { selPop.remove(); selPop = null; } }
  document.addEventListener("mouseup", function (e) {
    if (selPop && selPop.contains(e.target)) return;
    setTimeout(function () {
      hideSelPop();
      if (S.nav.type !== "chat") return;
      var sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return;
      var range = sel.getRangeAt(0);
      var node = range.commonAncestorContainer;
      var el = node.nodeType === 1 ? node : node.parentNode;
      var msg = el.closest ? el.closest(".msg") : null;
      var inMsgs = el.closest ? el.closest("#msgs") : null;
      if (!inMsgs) return;
      var md = Render.selectionToMarkdown(range);
      if (!md.trim()) return;
      var rect = range.getBoundingClientRect();
      selPop = document.createElement("div");
      selPop.id = "sel-pop";
      selPop.innerHTML = I("bookmark") + "Guardar selección";
      selPop.style.left = Math.max(8, Math.min(window.innerWidth - 180, rect.left + rect.width / 2 - 75)) + "px";
      selPop.style.top = Math.max(8, rect.top - 40) + "px";
      selPop.onmousedown = function (ev) { ev.preventDefault(); };
      selPop.onclick = function () {
        hideSelPop();
        snippetDialog({ content: md, message_id: msg ? msg.getAttribute("data-mid") : "" });
        sel.removeAllRanges();
      };
      document.body.appendChild(selPop);
    }, 10);
  });

  function snippetDialog(base) {
    var existing = !!base.id;
    var kinds = SNIPPET_KINDS.slice();
    return call("snippet_facets").catch(function () { return { kinds: [], tags: [] }; }).then(function (facets) {
      facets.kinds.forEach(function (k) { if (kinds.indexOf(k[0]) < 0) kinds.push(k[0]); });
      var tagHint = facets.tags.slice(0, 15).map(function (t) { return '<span class="chip click" data-addtag="' + esc(t[0]) + '">#' + esc(t[0]) + "</span>"; }).join("");
      return modal({
        title: existing ? "Editar fragmento" : "Guardar fragmento",
        ok: "Guardar",
        html: '<label class="field">Título</label><input class="input" id="s-title" placeholder="p. ej. Definición de acoplamiento espín-órbita" value="' + esc(base.title || "") + '">' +
          '<div class="grid2"><div><label class="field">Tipo</label><input class="input" id="s-kind" list="s-kinds" placeholder="Definición, Explicación…" value="' + esc(base.kind || "") + '">' +
          '<datalist id="s-kinds">' + kinds.map(function (k) { return '<option value="' + esc(k) + '">'; }).join("") + "</datalist></div>" +
          '<div><label class="field">Etiquetas (separadas por comas)</label><input class="input" id="s-tags" placeholder="tesis, espintrónica" value="' + esc(base.tags || "") + '"></div></div>' +
          '<div class="chips" style="margin-top:8px">' + SNIPPET_KINDS.slice(0, 7).map(function (k) { return '<span class="chip list click" data-kind="' + esc(k) + '">' + esc(k) + "</span>"; }).join("") + "</div>" +
          (tagHint ? '<div class="chips">' + tagHint + "</div>" : "") +
          '<label class="field">Texto (Markdown y LaTeX; puedes editarlo)</label><textarea class="input" id="s-content" rows="6">' + esc(base.content || "") + "</textarea>" +
          '<div class="preview md" id="s-preview"></div>' +
          '<label class="field">Nota personal (opcional)</label><input class="input" id="s-note" value="' + esc(base.note || "") + '">',
        onOpen: function (box) {
          var ta = box.querySelector("#s-content"), pv = box.querySelector("#s-preview");
          function upd() { Render.into(pv, ta.value); }
          ta.addEventListener("input", debounce(upd, 200));
          upd();
          qsa("[data-kind]", box).forEach(function (ch) {
            ch.onclick = function () {
              box.querySelector("#s-kind").value = ch.getAttribute("data-kind");
              var t = box.querySelector("#s-title");
              if (!t.value.trim()) { t.value = ch.getAttribute("data-kind") + " de "; t.focus(); }
            };
          });
          qsa("[data-addtag]", box).forEach(function (ch) {
            ch.onclick = function () {
              var inp = box.querySelector("#s-tags");
              var cur = inp.value.split(",").map(function (s) { return s.trim(); }).filter(Boolean);
              var t = ch.getAttribute("data-addtag");
              if (cur.indexOf(t) < 0) cur.push(t);
              inp.value = cur.join(", ");
            };
          });
        },
        collect: function (box) {
          var content = box.querySelector("#s-content").value.trim();
          if (!content) throw new Error("El fragmento está vacío");
          return {
            id: base.id || null,
            title: box.querySelector("#s-title").value.trim(),
            kind: box.querySelector("#s-kind").value.trim(),
            tags: box.querySelector("#s-tags").value,
            content: content,
            note: box.querySelector("#s-note").value.trim(),
            paper_id: base.paper_id || (S.chat ? S.chat.paper.id : null),
            chat_id: base.chat_id || (S.chat && S.nav.type === "chat" ? S.chat.current.id : null),
            message_id: base.message_id || null
          };
        }
      });
    }).then(function (v) {
      if (!v) return null;
      return call("save_snippet", v).then(function (id) {
        toast(existing ? "Fragmento actualizado" : "Fragmento guardado");
        refreshState();
        return id;
      });
    }).catch(fail);
  }

  /* ------------------------------------------------------------ fragmentos */
  function viewSnippets() {
    var f = S.snip;
    main.innerHTML = '<section class="view"><div class="view-header">' + backButton() +
      '<div class="row"><h1 style="flex:1">Fragmentos guardados</h1><button class="btn sm" id="sn-export">' + I("download") + "Exportar a Markdown…</button></div>" +
      '<div class="sub">' + (f.paperId ? "Solo del artículo: <b>" + esc(f.paperTitle || "") + '</b> · <a href="#" id="sn-allp">ver todos</a>' :
        "Definiciones, explicaciones y fórmulas que guardaste de tus conversaciones.") + "</div>" +
      '<div class="searchbar"><div class="search-field">' + I("search") + '<input class="input" id="sn-q" placeholder="Buscar en títulos, textos, etiquetas y notas…" value="' + esc(f.q) + '"></div></div>' +
      '<div class="filters" id="sn-filters"></div></div><div class="view-body"><div class="narrow" id="sn-list"></div></div></section>';
    var q = document.getElementById("sn-q");
    q.addEventListener("input", debounce(function () { f.q = q.value; loadSnippets(); }, 250));
    document.getElementById("sn-export").onclick = function () {
      call("export_snippets", (S.snipResults || []).map(function (s) { return s.id; })).then(function (path) {
        if (path) toast("Exportado a " + path);
      }).catch(fail);
    };
    var allp = document.getElementById("sn-allp");
    if (allp) allp.onclick = function (e) { e.preventDefault(); f.paperId = null; viewSnippets(); };
    loadFacets();
    loadSnippets();
    setTimeout(function () { q.focus(); }, 30);
  }

  function loadFacets() {
    call("snippet_facets").then(function (facets) {
      var f = S.snip, el = document.getElementById("sn-filters");
      if (!el) return;
      var html = "";
      if (facets.kinds.length) {
        html += '<div class="row wrap"><span class="small faint">Tipo</span>' + facets.kinds.map(function (k) {
          return '<span class="fchip' + (f.kind === k[0] ? " on" : "") + '" data-fkind="' + esc(k[0]) + '">' + esc(k[0]) + ' <span class="n">' + k[1] + "</span></span>";
        }).join("") + "</div>";
      }
      if (facets.tags.length) {
        html += '<div class="row wrap"><span class="small faint">Etiquetas</span>' + facets.tags.map(function (t) {
          return '<span class="fchip' + (f.tag === t[0] ? " on" : "") + '" data-ftag="' + esc(t[0]) + '">#' + esc(t[0]) + ' <span class="n">' + t[1] + "</span></span>";
        }).join("") + "</div>";
      }
      el.innerHTML = html;
      el.onclick = function (e) {
        var k = e.target.closest("[data-fkind]"), t = e.target.closest("[data-ftag]");
        if (k) f.kind = f.kind === k.getAttribute("data-fkind") ? "" : k.getAttribute("data-fkind");
        else if (t) f.tag = f.tag === t.getAttribute("data-ftag") ? "" : t.getAttribute("data-ftag");
        else return;
        loadFacets();
        loadSnippets();
      };
    }).catch(fail);
  }

  function loadSnippets() {
    var f = S.snip;
    call("search_snippets", f.q, f.kind, f.tag, f.paperId).then(function (rows) {
      S.snipResults = rows;
      var el = document.getElementById("sn-list");
      if (!el) return;
      if (!rows.length) {
        el.innerHTML = '<div class="empty">' + I("bookmark", "xl") + "<h2>" + (f.q || f.kind || f.tag ? "Sin resultados" : "Aún no has guardado fragmentos") + "</h2>" +
          "<p>En una conversación, selecciona parte de una respuesta (o usa «Guardar») para guardarla aquí con un título como «Definición de…».</p></div>";
        return;
      }
      el.innerHTML = rows.map(function (s) {
        var tags = (s.tags || "").split(",").map(function (t) { return t.trim(); }).filter(Boolean)
          .map(function (t) { return '<span class="chip">#' + esc(t) + "</span>"; }).join("");
        return '<div class="card snippet" data-snip="' + s.id + '"><div class="card-top"><div class="grow"><h3>' + esc(s.title) + "</h3>" +
          '<div class="meta">' + (s.paper_id ? '<a href="#" data-goto-paper="' + s.paper_id + '">' + esc(s.paper_title || s.paper_filename || "artículo") + "</a> · " : "") +
          fmtDate(s.created_at) + "</div></div>" + (s.kind ? '<span class="status neutral">' + esc(s.kind) + "</span>" : "") + "</div>" +
          (tags ? '<div class="chips">' + tags + "</div>" : "") +
          '<div class="md" data-content></div>' + (s.note ? '<div class="note">' + esc(s.note) + "</div>" : "") +
          '<div class="actions"><button class="btn sm ghost" data-s="expand">' + I("chevronDown") + "Ver todo</button>" +
          '<button class="btn sm" data-s="edit">' + I("edit") + "Editar</button>" +
          (s.chat_id && s.paper_id ? '<button class="btn sm" data-s="chat">' + I("chat") + "Ir a la conversación</button>" : "") +
          '<button class="btn sm" data-s="copy">' + I("copy") + 'Copiar</button><button class="btn sm danger" data-s="del">' + I("trash") + "Eliminar</button></div></div>";
      }).join("");
      qsa("[data-snip]", el).forEach(function (card, i) {
        var content = card.querySelector("[data-content]");
        Render.into(content, rows[i].content);
        if (content.scrollHeight > 200) card.classList.add("collapsed");
        else card.querySelector('[data-s="expand"]').classList.add("hidden");
      });
      el.onclick = function (e) {
        var b = e.target.closest("[data-s]");
        if (!b) return;
        var card = b.closest("[data-snip]");
        var s = rows.filter(function (r) { return r.id === +card.getAttribute("data-snip"); })[0];
        var a = b.getAttribute("data-s");
        if (a === "expand") {
          card.classList.toggle("collapsed");
          b.innerHTML = I("chevronDown") + (card.classList.contains("collapsed") ? "Ver todo" : "Ver menos");
        }
        if (a === "copy") copyText(s.content);
        if (a === "edit") snippetDialog(s).then(function (id) { if (id) { loadFacets(); loadSnippets(); } });
        if (a === "chat") go({ type: "chat", paperId: s.paper_id, chatId: s.chat_id });
        if (a === "del") confirmBox("Eliminar fragmento", "¿Eliminar «" + s.title + "»?", "Eliminar", true).then(function (ok) {
          if (ok) call("delete_snippet", s.id).then(function () { loadFacets(); loadSnippets(); refreshState(); }).catch(fail);
        });
      };
    }).catch(fail);
  }

  /* --------------------------------------------------- conversaciones */
  function viewRecentChats() {
    main.innerHTML = '<section class="view"><div class="view-header"><h1>Conversaciones</h1><div class="sub">Tus chats más recientes con Gemini sobre tus artículos.</div></div>' +
      '<div class="view-body"><div class="narrow" id="rc">' + skeleton(3) + "</div></div></section>";
    call("recent_chats").then(function (rows) {
      var el = document.getElementById("rc");
      if (!el) return;
      if (!rows.length) {
        el.innerHTML = '<div class="empty">' + I("chat", "xl") + "<h2>Sin conversaciones</h2><p>Abre un artículo y pulsa «Chatear con Gemini».</p></div>";
        return;
      }
      el.innerHTML = rows.map(function (r) {
        return '<div class="card" data-rc="' + esc(r.chat_id) + '" data-pid="' + r.paper_id + '"><div class="card-top"><div class="grow"><h3>' + esc(r.title || "Conversación") + "</h3>" +
          '<div class="file">' + I("file") + esc(r.paper_title || r.paper_filename) + "</div></div>" +
          '<span class="faint small">' + r.n_messages + " mensajes · " + fmtDate(r.updated_at) + "</span></div></div>";
      }).join("");
      el.onclick = function (e) {
        var c = e.target.closest("[data-rc]");
        if (c) go({ type: "chat", paperId: +c.getAttribute("data-pid"), chatId: c.getAttribute("data-rc") });
      };
    }).catch(fail);
  }

  /* ------------------------------------------------------------- ajustes */
  var ALIASES = [["gemini-flash-latest", "Gemini Flash (siempre el más reciente)"],
                 ["gemini-flash-lite-latest", "Gemini Flash-Lite (más barato, más cuota gratis)"],
                 ["gemini-pro-latest", "Gemini Pro (más potente, menos cuota gratis)"]];

  function modelOptions(models, current, kind) {
    var opts = [];
    if (kind !== "embed") ALIASES.forEach(function (a) { opts.push([a[0], a[1]]); });
    (models || []).forEach(function (m) {
      if ((kind === "embed" && m.embed) || (kind !== "embed" && m.generate && !/embedding|imagen|veo|tts|aqa/.test(m.name))) {
        if (!opts.some(function (o) { return o[0] === m.name; })) opts.push([m.name, m.display_name + " (" + m.name + ")"]);
      }
    });
    if (current && !opts.some(function (o) { return o[0] === current; })) opts.unshift([current, current]);
    return opts.map(function (o) {
      return '<option value="' + esc(o[0]) + '"' + (o[0] === current ? " selected" : "") + ">" + esc(o[1]) + "</option>";
    }).join("");
  }

  function viewSettings() {
    var st = S.state, s = st.settings;
    function sw(key, label, help) {
      return '<label class="check"><span class="switch"><input type="checkbox" data-set="' + key + '"' + (s[key] ? " checked" : "") +
        '><span></span></span><span>' + label + (help ? '<br><span class="small muted">' + help + "</span>" : "") + "</span></label>";
    }
    function num(key, label, min, step) {
      return '<div><label class="field">' + label + '</label><input class="input" type="number" min="' + min + '" step="' + (step || 1) +
        '" data-set="' + key + '" value="' + s[key] + '"></div>';
    }
    main.innerHTML = '<section class="view"><div class="view-header"><h1>Ajustes</h1></div><div class="view-body"><div class="settings">' +
      '<div class="section"><h3>Clave de la API de Gemini</h3>' +
      '<p class="small muted">' + (st.has_api_key ? "Hay una clave guardada en el Llavero de macOS." : "Todavía no hay clave.") +
      ' Consíguela gratis en <a href="https://aistudio.google.com/apikey" data-external="1">aistudio.google.com/apikey</a>.</p>' +
      '<div class="row"><input class="input" type="password" id="set-key" placeholder="' + (st.has_api_key ? "Pega una clave nueva para cambiarla" : "Pega aquí tu clave (AIza…)") + '">' +
      '<button class="btn primary" id="set-key-save">Guardar</button></div>' +
      '<div class="row" style="margin-top:10px"><button class="btn sm" id="set-test">' + I("wifi") +
      'Probar conexión y cargar modelos</button><span class="small muted" id="set-test-res"></span></div></div>' +

      '<div class="section"><h3>Modelos</h3>' +
      '<p class="small muted">Los nombres terminados en «-latest» siempre apuntan al modelo vigente, así la app sigue funcionando cuando Google retira modelos antiguos. Cada modelo tiene su propia cuota gratuita diaria.</p>' +
      '<label class="field">Modelo para el chat</label><select class="input" data-set="chat_model">' + modelOptions(null, s.chat_model, "chat") + "</select>" +
      '<label class="field">Modelo para analizar artículos (se usa una vez por artículo)</label><select class="input" data-set="index_model">' + modelOptions(null, s.index_model, "index") + "</select>" +
      '<label class="field">Modelo de embeddings (búsqueda por contenido)</label><select class="input" data-set="embed_model">' + modelOptions(null, s.embed_model, "embed") + "</select>" +
      '<label class="field">Idioma de los resúmenes</label><select class="input" data-set="summary_language">' +
      [["same", "El mismo que el artículo"], ["es", "Siempre en español"], ["en", "Siempre en inglés"]].map(function (o) {
        return '<option value="' + o[0] + '"' + (s.summary_language === o[0] ? " selected" : "") + ">" + o[1] + "</option>";
      }).join("") + "</select></div>" +

      '<div class="section"><h3>Escaneo y organización</h3>' +
      sw("organize_on_scan", "Mover cada PDF a una carpeta propia con su mismo nombre", "Carpeta/Artículo.pdf → Carpeta/Artículo/Artículo.pdf. Ahí se guardan también sus chats. Los movimientos quedan registrados en movimientos.log.") +
      sw("scan_on_start", "Buscar PDFs nuevos al abrir la app") +
      sw("auto_process", "Analizar con Gemini automáticamente los artículos nuevos") + "</div>" +

      '<div class="section"><h3>Límites y tiempos de espera</h3>' +
      '<p class="small muted">Pensados para el nivel gratuito. Si tienes la facturación activada en Google AI Studio puedes subirlos. Si ves muchos errores de «límite por minuto», bájalos.</p>' +
      '<div class="grid2">' + num("rpm_generate", "Peticiones por minuto (análisis y chat)", 1) + num("tpm_embed", "Tokens por minuto (embeddings)", 1000, 1000) +
      num("rpm_embed", "Peticiones por minuto (embeddings)", 1) + num("request_timeout", "Espera máxima por respuesta (segundos)", 30, 10) + "</div></div>" +

      '<div class="section"><h3>Mantenimiento</h3>' +
      '<p class="small muted">' + st.counts.total + " artículos · " + st.counts.analyzed + " analizados · " + st.counts.pending + " pendientes · " +
      st.counts.error + " con errores" + (st.counts.missing ? " · " + st.counts.missing + " no encontrados" : "") + ". El detalle está en " +
      '<a href="#" id="go-proc">Procesamiento</a>.</p>' +
      '<div class="paper-actions">' +
      '<button class="btn" data-maint="legacy">' + I("retry") + "Re-analizar los importados del programa antiguo</button>" +
      '<button class="btn" data-maint="embeddings">' + I("refresh") + "Recalcular embeddings</button>" +
      (st.counts.missing ? '<button class="btn danger" data-maint="missing">' + I("trash") + "Olvidar los no encontrados</button>" : "") +
      '</div><p class="small faint">Datos de la app: ' + esc(st.data_dir) + " · versión " + esc(st.version) + "</p></div>" +
      "</div></div></section>";

    document.getElementById("go-proc").onclick = function (e) { e.preventDefault(); go({ type: "processing" }, true); };
    document.getElementById("set-key-save").onclick = function () {
      var v = document.getElementById("set-key").value.trim();
      if (!v) { toast("Pega primero la clave", true); return; }
      call("set_api_key", v).then(function () {
        toast("Clave guardada");
        return refreshState();
      }).then(function () {
        viewSettings();
        testConnection();
      }).catch(fail);
    };
    document.getElementById("set-test").onclick = testConnection;
    qsa("[data-set]", main).forEach(function (el) {
      el.onchange = function () {
        var key = el.getAttribute("data-set"), upd = {};
        upd[key] = el.type === "checkbox" ? el.checked : el.type === "number" ? +el.value : el.value;
        var before = S.state.settings[key];
        call("save_settings", upd).then(function (saved) {
          S.state.settings = saved;
          toast("Ajuste guardado");
          if (key === "embed_model" && before !== upd[key]) {
            confirmBox("Modelo de embeddings cambiado", "Para que la búsqueda por contenido funcione con el nuevo modelo hay que recalcular los embeddings de todos los artículos. ¿Hacerlo ahora?", "Recalcular")
              .then(function (ok) { if (ok) call("reanalyze", null, "embeddings").catch(fail); });
          }
        }).catch(fail);
      };
    });
    qsa("[data-maint]", main).forEach(function (b) {
      b.onclick = function () {
        var m = b.getAttribute("data-maint");
        if (m === "legacy") confirmBox("Re-analizar importados", "Los artículos importados del data.json antiguo se analizarán de nuevo con Gemini para obtener resumen y descripciones de figuras (mejora la búsqueda por contenido). Usa cuota de la API.", "Re-analizar")
          .then(function (ok) { if (ok) call("reanalyze", null, "legacy").catch(fail); });
        if (m === "embeddings") confirmBox("Recalcular embeddings", "Se recalculará la búsqueda por contenido de todos los artículos (usa cuota de embeddings).", "Recalcular")
          .then(function (ok) { if (ok) call("reanalyze", null, "embeddings").catch(fail); });
        if (m === "missing") call("forget_missing").then(function () { toast("Hecho"); return refreshState(); }).then(viewSettings).catch(fail);
      };
    });
    if (st.has_api_key) loadModelsIntoSelects(true);
  }

  function loadModelsIntoSelects(silent) {
    return call("list_models").then(function (models) {
      var s = S.state.settings;
      qsa('select[data-set$="_model"]', main).forEach(function (sel) {
        var key = sel.getAttribute("data-set");
        sel.innerHTML = modelOptions(models, s[key], key === "embed_model" ? "embed" : key === "chat_model" ? "chat" : "index");
      });
      return models;
    }).catch(function (e) { if (!silent) throw e; });
  }

  function testConnection() {
    var res = document.getElementById("set-test-res");
    if (res) res.textContent = " Conectando…";
    loadModelsIntoSelects(false).then(function (models) {
      if (res) res.textContent = " Conexión correcta (" + models.length + " modelos disponibles).";
    }).catch(function (e) {
      if (res) res.textContent = " " + e.message;
    });
  }

  /* --------------------------------------------------------------- inicio */
  function boot() {
    if (S.booted) return;
    S.booted = true;
    refreshState().then(function () {
      render();
    }).catch(function (e) {
      main.innerHTML = '<div class="empty">' + I("alert", "xl") + "<h2>No se pudo iniciar</h2><p>" + esc(e.message) + "</p></div>";
    });
    setInterval(function () {
      call("get_job").then(renderJob).catch(function () {});
    }, 3000);
  }
  window.addEventListener("pywebviewready", boot);
  if (window.pywebview && window.pywebview.api && window.pywebview.api.get_state) boot();
})();
