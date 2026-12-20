/* Interfaz de Bibliografía. JavaScript sencillo (sin frameworks) y compatible
 * con el Safari/WebKit de macOS 11 Big Sur. */
(function () {
  "use strict";

  var esc = Render.escape;
  var main = document.getElementById("main");
  var S = {
    state: null,
    nav: { type: "all" },
    history: [],
    lib: { query: "", mode: "quick", sort: "added", results: null, verdicts: null },
    snip: { q: "", kind: "", tag: "", paperId: null },
    chat: null,
    booted: false
  };
  var LIST_COLORS = ["#5b8def", "#e8590c", "#2b8a3e", "#c2255c", "#7048e8", "#1098ad", "#e67700", "#495057"];
  var SNIPPET_KINDS = ["Definición", "Explicación", "Fórmula", "Derivación", "Resultado", "Método", "Idea",
                       "Analogía", "Pregunta pendiente", "Cita"];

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
    el.textContent = msg;
    document.getElementById("toasts").appendChild(el);
    setTimeout(function () { el.remove(); }, ms || (isErr ? 7000 : 3500));
  }
  function fail(e) { toast(e && e.message ? e.message : String(e), true); }

  function fmtDate(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleDateString("es", { day: "numeric", month: "short", year: "numeric" }) + " " +
      d.toLocaleTimeString("es", { hour: "2-digit", minute: "2-digit" });
  }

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
    modalBox.innerHTML = '<h2>' + esc(opts.title || "") + '</h2>' + (opts.html || "") +
      '<div class="buttons">' +
      (opts.cancel === false ? "" : '<button class="btn" data-act="cancel">' + esc(opts.cancel || "Cancelar") + '</button>') +
      '<button class="btn ' + (opts.danger ? "danger" : "primary") + '" data-act="ok">' + esc(opts.ok || "Aceptar") + '</button></div>';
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
    return modal({ title: title, html: '<p>' + esc(text) + '</p>', ok: okText || "Aceptar", danger: danger });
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
      d.textContent = it.label;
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
  function refreshState() {
    return call("get_state").then(function (st) {
      S.state = st;
      renderSidebar();
      renderJob(st.job);
      return st;
    });
  }

  function renderSidebar() {
    var st = S.state;
    document.getElementById("count-all").textContent = st.counts.total || "";
    document.getElementById("count-snippets").textContent = st.counts.snippets || "";
    var roots = document.getElementById("roots");
    roots.innerHTML = st.roots.length ? st.roots.map(function (r) {
      return '<div class="nav-item" data-nav="root" data-id="' + r.id + '" title="' + esc(r.path) + '">' +
        '<span class="icon">📁</span><span class="label">' + esc(r.name) + '</span>' +
        '<span class="count">' + (r.n || "") + '</span><button class="more" data-root-menu="' + r.id + '">⋯</button></div>';
    }).join("") : '<div class="side-empty">Añade la carpeta donde guardas tus artículos.</div>';
    var lists = document.getElementById("lists");
    lists.innerHTML = st.lists.length ? st.lists.map(function (l) {
      return '<div class="nav-item" data-nav="list" data-id="' + l.id + '" title="' + esc(l.description || "") + '">' +
        '<span class="dot" style="background:' + esc(l.color) + '"></span><span class="label">' + esc(l.name) + '</span>' +
        '<span class="count">' + (l.n || "") + '</span><button class="more" data-list-menu="' + l.id + '">⋯</button></div>';
    }).join("") : '<div class="side-empty">Crea listas como «Tesis» o «Artículo en preparación».</div>';
    markActiveNav();
  }

  function markActiveNav() {
    var items = document.querySelectorAll("#sidebar .nav-item");
    for (var i = 0; i < items.length; i++) {
      var it = items[i], t = it.getAttribute("data-nav"), id = +it.getAttribute("data-id");
      var active = t === S.nav.type && (!id || id === S.nav.id);
      if (S.nav.type === "paper" || S.nav.type === "chat") active = false;
      it.classList.toggle("active", active);
    }
  }

  document.getElementById("sidebar").addEventListener("click", function (e) {
    var rm = e.target.closest("[data-root-menu]");
    if (rm) { e.stopPropagation(); rootMenu(+rm.getAttribute("data-root-menu"), e); return; }
    var lm = e.target.closest("[data-list-menu]");
    if (lm) { e.stopPropagation(); listMenu(+lm.getAttribute("data-list-menu"), e); return; }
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
  document.getElementById("job-cancel").onclick = function () { call("cancel_job").catch(fail); };

  function addRoot() {
    call("choose_folder").then(function (path) {
      if (!path) return;
      var base = path.replace(/\/+$/, "").split("/").pop();
      return modal({
        title: "Añadir carpeta",
        html: '<p class="muted small">' + esc(path) + '</p><label class="field">Nombre para mostrar</label>' +
          '<input class="input" id="rn" value="' + esc(base) + '">' +
          '<p class="small muted">Se buscarán todos los PDFs dentro de esta carpeta y sus subcarpetas. ' +
          (S.state.settings.organize_on_scan ? 'Cada PDF se moverá a una carpeta propia con su mismo nombre (puedes desactivarlo en Ajustes).' : '') + '</p>',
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
      { label: "Escanear ahora", action: function () { call("start_scan", id).catch(fail); } },
      { label: "Renombrar…", action: function () {
        promptBox("Renombrar carpeta", "Nombre", r.name).then(function (v) {
          if (v) call("rename_root", id, v).then(refreshState).catch(fail);
        });
      } },
      { label: "Quitar de la biblioteca…", danger: true, action: function () {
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
        }).join("") + '</div>',
      ok: list ? "Guardar" : "Crear",
      onOpen: function (box) {
        box.querySelector(".colors").onclick = function (e) {
          var sw = e.target.closest("[data-c]");
          if (!sw) return;
          color = sw.getAttribute("data-c");
          var all = box.querySelectorAll(".colors span");
          for (var i = 0; i < all.length; i++) all[i].classList.toggle("on", all[i] === sw);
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
      { label: "Editar…", action: function () { listDialog(l); } },
      { label: "Eliminar lista…", danger: true, action: function () {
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
    var box = document.getElementById("jobbox");
    var active = job.running || job.queued > 0;
    box.classList.toggle("hidden", !active);
    if (!active) return;
    document.getElementById("job-label").textContent = job.label || "En cola…";
    var pct = job.total ? Math.round(100 * job.current / job.total) : 0;
    document.getElementById("job-bar").style.width = pct + "%";
    document.getElementById("job-detail").textContent =
      (job.total ? job.current + " / " + job.total + " · " : "") + (job.detail || "");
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
  function showWarnings(list) {
    var el = document.createElement("div");
    el.className = "toast err";
    el.style.cursor = "pointer";
    el.textContent = list.length + " avisos. Pulsa para verlos.";
    el.onclick = function () {
      el.remove();
      modal({ title: "Avisos", cancel: false, ok: "Cerrar",
              html: '<ul class="small">' + list.map(function (w) { return "<li>" + esc(w) + "</li>"; }).join("") + "</ul>" });
    };
    document.getElementById("toasts").appendChild(el);
    setTimeout(function () { el.remove(); }, 12000);
  }
  var lastErrSig = null;
  function checkJobErrors(job) {
    if (!job || job.running) return;
    var sig = (job.errors || []).join("|");
    if (lastErrSig === null) { lastErrSig = sig; return; }
    if (sig && sig !== lastErrSig) showWarnings(job.errors);
    lastErrSig = sig;
  }
  on("job", checkJobErrors);
  on("library_changed", function () {
    refreshState().then(function (st) {
      if (S.nav.type === "all" || S.nav.type === "root" || S.nav.type === "list") {
        if (!S.lib.query) loadLibraryList(true);
      }
    }).catch(function () {});
  });
  on("paper_changed", function (p) {
    if (S.nav.type === "paper" && S.nav.id === p.id && !document.querySelector(".editing")) viewPaper();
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
    return viewLibrary();
  }
  function backButton() {
    return S.history.length ? '<button class="back" data-back>‹ Volver</button>' : "";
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
    }
  });

  /* ---------------------------------------------------------- biblioteca */
  var MODES = {
    quick: { label: "Rápida", hint: "Busca en título, autores, palabras clave, resumen y figuras mientras escribes." },
    fulltext: { label: "Texto exacto", hint: 'Busca palabras dentro del texto completo de los PDFs. Usa comillas para frases exactas: "spin-orbit coupling".' },
    semantic: { label: "Por contenido (IA)", hint: "Describe con tus palabras lo que buscas, p. ej. «resultados de conductancia frente a interacción espín-órbita», y pulsa Enter. Encuentra artículos aunque no sea su tema principal." }
  };

  function libraryTitle() {
    if (S.nav.type === "root") { var r = rootById(S.nav.id); return r ? "📁 " + r.name : "Carpeta"; }
    if (S.nav.type === "list") { var l = listById(S.nav.id); return l ? l.name : "Lista"; }
    return "Todos los artículos";
  }
  function libraryFilters() {
    var f = {};
    if (S.nav.type === "root") f.root_id = S.nav.id;
    if (S.nav.type === "list") f.list_id = S.nav.id;
    return f;
  }

  function viewLibrary() {
    var st = S.state;
    var lst = S.nav.type === "list" ? listById(S.nav.id) : null;
    main.innerHTML =
      '<section class="view"><div class="view-header">' +
      '<h1>' + (lst ? '<span class="dot" style="background:' + esc(lst.color) + '"></span>' : "") + esc(libraryTitle()) + '</h1>' +
      (lst && lst.description ? '<div class="muted small">' + esc(lst.description) + '</div>' : "") +
      '<div class="searchbar"><input class="input" id="q" placeholder="Buscar artículos…" value="' + esc(S.lib.query) + '">' +
      '<div class="seg" id="modes">' + Object.keys(MODES).map(function (k) {
        return '<button data-mode="' + k + '" class="' + (k === S.lib.mode ? "on" : "") + '">' + MODES[k].label + "</button>";
      }).join("") + '</div></div><div class="search-hint" id="hint">' + esc(MODES[S.lib.mode].hint) + '</div></div>' +
      '<div class="view-body"><div class="toolbar" id="toolbar"></div><div id="results"></div></div></section>';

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
    if (!st || (!st.roots.length && !st.counts.total)) { renderWelcome(); return; }
    if (S.lib.query.trim() && S.lib.results) renderResults(S.lib.results, true);
    else if (S.lib.query.trim()) runSearch(false);
    else loadLibraryList();
    setTimeout(function () { q.focus(); }, 30);
  }

  function renderWelcome() {
    var st = S.state;
    document.getElementById("results").innerHTML =
      '<div class="empty"><h2>Bienvenido 👋</h2><p>Para empezar:</p>' +
      '<p>' + (st.has_api_key ? "✅ Clave de Gemini configurada." :
        '1. <a href="#" id="w-key">Añade tu clave de la API de Gemini</a> (se consigue gratis en Google AI Studio).') + '</p>' +
      '<p>2. <a href="#" id="w-root">Añade la carpeta donde tienes tus artículos</a>.</p>' +
      '<p class="small">Los PDFs se organizarán cada uno en su carpeta, se analizarán con Gemini y podrás buscarlos y chatear con ellos.</p></div>';
    var k = document.getElementById("w-key");
    if (k) k.onclick = function (e) { e.preventDefault(); go({ type: "settings" }, true); };
    document.getElementById("w-root").onclick = function (e) { e.preventDefault(); addRoot(); };
  }

  function loadLibraryList(quiet) {
    var results = document.getElementById("results");
    if (!results) return;
    call("get_papers", libraryFilters(), S.lib.sort).then(function (papers) {
      if (S.lib.query.trim()) return;
      var tb = document.getElementById("toolbar");
      tb.innerHTML = '<span>' + papers.length + ' artículos</span><span class="spacer"></span>' +
        '<label>Ordenar por <select id="sort" class="input" style="width:auto;padding:3px 8px">' +
        [["added", "Añadidos recientemente"], ["title", "Título"], ["year", "Año"], ["authors", "Autores"]].map(function (o) {
          return '<option value="' + o[0] + '"' + (o[0] === S.lib.sort ? " selected" : "") + ">" + o[1] + "</option>";
        }).join("") + "</select></label>";
      document.getElementById("sort").onchange = function (e) { S.lib.sort = e.target.value; loadLibraryList(); };
      if (!papers.length) {
        results.innerHTML = '<div class="empty">' + (S.nav.type === "list"
          ? "<h2>Lista vacía</h2><p>Abre un artículo y márcalo en esta lista para añadirlo.</p>"
          : "<h2>No hay artículos todavía</h2><p>Pulsa «Escanear» para buscar PDFs en tus carpetas.</p>") + "</div>";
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
    var tb = document.getElementById("toolbar");
    if (mode === "semantic") {
      tb.innerHTML = "<span>Buscando por contenido con Gemini…</span>";
      results.innerHTML = "";
    }
    S.lib.verdicts = null;
    call("search", query, mode, libraryFilters()).then(function (res) {
      if (S.lib.query.trim() !== query || S.lib.mode !== mode) return;
      S.lib.results = res;
      renderResults(res, false);
    }).catch(function (e) {
      tb.innerHTML = "";
      fail(e);
    });
  }

  function renderResults(res, fromCache) {
    var tb = document.getElementById("toolbar");
    var results = document.getElementById("results");
    if (!tb || !results) return;
    var mode = S.lib.mode;
    tb.innerHTML = '<span>' + res.length + ' resultados</span><span class="spacer"></span>' +
      (mode === "semantic" && res.length ? '<button class="btn small" id="verify">✔︎ Verificar los mejores con Gemini</button>' : "");
    var verify = document.getElementById("verify");
    if (verify) verify.onclick = verifyResults;
    if (!res.length) {
      var extra = mode === "semantic" && S.state.counts.embedded < S.state.counts.total
        ? "<p>Aún hay artículos sin procesar para la búsqueda por contenido (" + S.state.counts.embedded + " de " + S.state.counts.total + " listos).</p>" : "";
      results.innerHTML = '<div class="empty"><h2>Sin resultados</h2>' + extra +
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
    if (btn) { btn.disabled = true; btn.textContent = "Verificando…"; }
    var candidates = res.map(function (p) {
      return { id: p.id, title: p.title, summary: p.summary || "", results: p.results || "",
               figures_text: p.figures_text || "", passages: p.passages || [] };
    });
    call("verify_search", S.lib.query, candidates).then(function (verdicts) {
      var map = {};
      verdicts.forEach(function (v) { map[v.paper_id] = v; });
      S.lib.verdicts = map;
      renderResults(S.lib.results, true);
    }).catch(function (e) {
      if (btn) { btn.disabled = false; btn.textContent = "✔︎ Verificar los mejores con Gemini"; }
      fail(e);
    });
  }

  function statusBadge(p) {
    if (p.missing) return '<span class="badge err">no encontrado</span>';
    if (p.meta_status === "error") return '<span class="badge err" title="' + esc(p.meta_error || "") + '">error al analizar</span>';
    if (p.meta_status === "pending" || p.meta_status === "force") return '<span class="badge warn">sin analizar</span>';
    if (p.meta_status === "legacy") return '<span class="badge warn" title="Importado del programa anterior">importado</span>';
    return "";
  }

  function markSnippet(text) {
    return esc(text).replace(/\u0002/g, "<mark>").replace(/\u0003/g, "</mark>");
  }

  function cardHtml(p, opts) {
    opts = opts || {};
    var lists = (p.lists || []).map(function (id) {
      var l = listById(id);
      return l ? '<span class="chip list" style="background:' + esc(l.color) + '">' + esc(l.name) + "</span>" : "";
    }).join("");
    var kws = (p.keywords || "").split(",").map(function (k) { return k.trim(); }).filter(Boolean).slice(0, 6)
      .map(function (k) { return '<span class="chip">' + esc(k) + "</span>"; }).join("");
    var meta = [p.authors, p.year, p.venue].filter(Boolean).map(esc).join(" · ");
    var passages = "";
    if (opts.passages && p.passages) {
      passages = p.passages.map(function (ps) {
        var where = ps.kind === "figure" ? "Figura" : ps.kind === "summary" ? "Resumen" : "pág. " + ps.page;
        return '<div class="passage"><span class="pg">' + where + "</span>" + markSnippet(ps.text) + "</div>";
      }).join("");
      if (p.hits) passages = '<div class="small muted" style="margin-top:6px">' + p.hits + " coincidencias</div>" + passages;
    }
    var verdict = "";
    if (opts.verdict) {
      var v = opts.verdict;
      verdict = '<div class="verdict ' + (v.relevant ? "yes" : "no") + '"><b>' + (v.relevant ? "✔︎ Relevante" : "✗ No parece relevante") +
        "</b> (confianza " + esc(v.confidence) + "): " + esc(v.explanation) + "</div>";
    }
    return '<div class="card" data-paper="' + p.id + '"><h3>' + esc(p.title || p.filename) + statusBadge(p) + "</h3>" +
      (meta ? '<div class="meta">' + meta + "</div>" : "") +
      '<div class="file">' + esc(p.filename) + "</div>" +
      ((lists || kws) ? '<div class="chips">' + lists + kws + "</div>" : "") + verdict + passages + "</div>";
  }

  main.addEventListener("click", function (e) {
    var card = e.target.closest(".card[data-paper]");
    if (card && !e.target.closest("button, a")) go({ type: "paper", id: +card.getAttribute("data-paper") });
  });

  /* ------------------------------------------------------- ficha artículo */
  var PAPER_SECTIONS = [["summary", "Resumen"], ["problem", "Problema que abordan"], ["method", "Método"],
                        ["results", "Resultados"]];

  function viewPaper() {
    var id = S.nav.id;
    call("get_paper", id).then(function (p) {
      if (S.nav.type !== "paper" || S.nav.id !== id) return;
      renderPaper(p, false);
    }).catch(function (e) { fail(e); back(); });
  }

  function renderPaper(p, editing) {
    var st = S.state;
    var listChips = st.lists.map(function (l) {
      var on = p.lists.indexOf(l.id) >= 0;
      return '<span class="chip click' + (on ? " on" : "") + '" data-toggle-list="' + l.id + '" style="' +
        (on ? "background:" + esc(l.color) : "") + '">' + (on ? "✓ " : "+ ") + esc(l.name) + "</span>";
    }).join("") + '<span class="chip click" id="new-list-chip">＋ Nueva lista…</span>';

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
        '<div class="buttons" style="display:flex;justify-content:flex-end;margin-top:12px"><button class="btn" id="edit-cancel">Cancelar</button>' +
        '<button class="btn primary" id="edit-save" style="margin-left:8px">Guardar cambios</button></div></div>';
    } else {
      var figs = (p.figures || []).map(function (f) {
        return '<div class="figure-item md"><b>' + esc(f.label) + ":</b> " + Render.markdown(f.description).replace(/^<p>|<\/p>\s*$/g, "") + "</div>";
      }).join("");
      fieldsHtml = PAPER_SECTIONS.filter(function (f) { return p[f[0]]; }).map(function (f) {
        return '<div class="section"><h4>' + f[1] + '</h4><div class="md" data-md="' + f[0] + '"></div></div>';
      }).join("") +
        (figs ? '<div class="section"><h4>Figuras y tablas</h4>' + figs + "</div>" : "") +
        (p.keywords ? '<div class="section"><h4>Palabras clave</h4><div class="chips">' + p.keywords.split(",").map(function (k) {
          return k.trim() ? '<span class="chip">' + esc(k.trim()) + "</span>" : "";
        }).join("") + "</div></div>" : "");
      if (!p.summary && !p.problem && p.meta_status !== "legacy") {
        fieldsHtml = '<div class="section"><p class="muted">' + (p.meta_status === "error"
          ? "No se pudo analizar: " + esc(p.meta_error)
          : st.has_api_key ? "Este artículo está en la cola para analizarse con Gemini." :
            "Añade tu clave de Gemini en Ajustes para analizar este artículo.") + "</p></div>" + fieldsHtml;
      }
    }

    var chatsHtml = p.chats.length ? p.chats.map(function (c) {
      return '<div class="chat-link"><span class="t" data-open-chat="' + esc(c.id) + '">💬 ' + esc(c.title) + "</span>" +
        '<span class="muted small">' + c.n_messages + " mensajes · " + fmtDate(c.updated_at) + "</span></div>";
    }).join("") : '<p class="muted small" style="margin:0">Aún no hay conversaciones sobre este artículo.</p>';

    var meta = [p.authors, p.year, p.venue].filter(Boolean).map(esc).join(" · ");
    main.innerHTML = '<section class="view"><div class="view-body">' + backButton() +
      '<h1 class="paper-title">' + esc(p.title || p.filename) + statusBadge(p) + "</h1>" +
      (meta ? '<div class="muted">' + meta + "</div>" : "") +
      (p.doi ? '<div class="small muted">' + esc(p.doi) + "</div>" : "") +
      '<div class="small muted" style="margin-top:4px">📄 ' + esc(p.filename) + (p.n_pages ? " · " + p.n_pages + " págs." : "") +
      (p.root_name ? " · " + esc(p.root_name) : "") + (p.has_text ? "" : " · PDF escaneado (sin capa de texto)") + "</div>" +
      '<div class="paper-actions">' +
      '<button class="btn primary" id="p-chat">💬 ' + (p.chats.length ? "Continuar conversación" : "Chatear con Gemini") + "</button>" +
      (p.chats.length ? '<button class="btn" id="p-newchat">Nueva conversación</button>' : "") +
      '<button class="btn" id="p-open">Abrir PDF</button>' +
      '<button class="btn" id="p-reveal">Mostrar en Finder</button>' +
      (editing ? "" : '<button class="btn" id="p-edit">Editar datos</button>') +
      '<button class="btn" id="p-reanalyze">Analizar de nuevo</button>' +
      (p.n_snippets ? '<button class="btn" id="p-snips">🔖 ' + p.n_snippets + " fragmentos</button>" : "") +
      "</div>" +
      '<div class="section"><h4>Listas</h4><div class="chips">' + listChips + "</div></div>" +
      fieldsHtml +
      '<div class="section"><h4>Conversaciones</h4>' + chatsHtml + "</div>" +
      '<div class="section"><h4>Mis notas</h4><textarea class="input" id="p-notes" rows="4" placeholder="Notas personales sobre este artículo (se guardan solas)">' +
      esc(p.user_notes || "") + "</textarea></div>" +
      "</div></section>";

    var mds = main.querySelectorAll("[data-md]");
    for (var i = 0; i < mds.length; i++) Render.into(mds[i], p[mds[i].getAttribute("data-md")]);

    function byId(x) { return document.getElementById(x); }
    byId("p-chat").onclick = function () { go({ type: "chat", paperId: p.id, chatId: p.chats.length ? p.chats[0].id : null }); };
    if (byId("p-newchat")) byId("p-newchat").onclick = function () { go({ type: "chat", paperId: p.id, chatId: null }); };
    byId("p-open").onclick = function () { call("open_pdf", p.id).catch(fail); };
    byId("p-reveal").onclick = function () { call("reveal", p.id, "pdf").catch(fail); };
    if (byId("p-edit")) byId("p-edit").onclick = function () { renderPaper(p, true); };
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
    main.querySelectorAll("[data-toggle-list]").forEach(function (chip) {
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
    main.querySelectorAll("[data-open-chat]").forEach(function (el) {
      el.onclick = function () { go({ type: "chat", paperId: p.id, chatId: el.getAttribute("data-open-chat") }); };
    });
    if (editing) {
      byId("edit-cancel").onclick = function () { renderPaper(p, false); };
      byId("edit-save").onclick = function () {
        var fields = {};
        main.querySelectorAll("[data-f]").forEach(function (el) {
          var k = el.getAttribute("data-f");
          if (el.value !== (p[k] || "")) fields[k] = el.value;
        });
        call("update_paper", p.id, fields).then(function () { toast("Cambios guardados"); viewPaper(); }).catch(fail);
      };
    }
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
      '<button class="btn small" id="c-new" style="width:100%;margin:6px 0 10px">＋ Nueva conversación</button>' +
      '<div id="c-list"></div></div>' +
      '<div class="chat-main"><div class="chat-head"><div class="titles">' +
      '<div class="ptitle" id="c-ptitle" title="Ver ficha del artículo" style="cursor:pointer">📄 ' + esc(paper.title || paper.filename) + "</div>" +
      '<div class="ctitle" id="c-title" title="Pulsa para renombrar">' + esc(chat.title) + "</div></div>" +
      '<button class="btn small" id="c-pdf">Abrir PDF</button>' +
      '<button class="btn small" id="c-folder" style="margin-left:6px" title="Los chats se guardan en la carpeta del artículo">Carpeta de chats</button>' +
      '</div><div class="messages" id="msgs"></div>' +
      '<div class="composer"><div class="composer-inner"><textarea class="input" id="c-input" rows="1" placeholder="Pregunta sobre el artículo… (Enter para enviar, Mayús+Enter para salto de línea)"></textarea>' +
      '<button class="btn primary" id="c-send">Enviar</button><button class="btn danger hidden" id="c-stop">Detener</button></div></div>' +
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
        '<span class="label" title="' + esc(fmtDate(ch.updated_at)) + '">' + esc(ch.title) + '</span>' +
        '<button class="more" data-chat-menu="' + esc(ch.id) + '">⋯</button></div>';
    }).join("") : '<div class="side-empty">Las conversaciones se guardan en la carpeta del artículo.</div>';
    el.onclick = function (e) {
      var m = e.target.closest("[data-chat-menu]");
      if (m) {
        e.stopPropagation();
        var cid = m.getAttribute("data-chat-menu");
        menu(e.clientX, e.clientY, [{ label: "Eliminar conversación…", danger: true, action: function () {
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
      if (!item || (S.chat.streaming)) return;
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
      box.innerHTML = '<div class="suggestions"><p class="muted">Gemini tiene el PDF completo (texto, ecuaciones y figuras) como contexto. Puedes empezar con:</p>' +
        SUGGESTIONS.map(function (s) { return '<span class="chip" data-suggest="' + esc(s) + '">' + esc(s) + "</span>"; }).join("") + "</div>";
      box.querySelectorAll("[data-suggest]").forEach(function (el) {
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
    var who = m.role === "user" ? "Tú" : "Gemini";
    el.innerHTML = '<div class="who">' + who + '</div><div class="bubble"></div><div class="msg-actions"></div>';
    var bubble = el.querySelector(".bubble");
    if (m.role === "user") bubble.textContent = m.text;
    else { bubble.classList.add("md"); Render.into(bubble, m.text); }
    var actions = el.querySelector(".msg-actions");
    if (m.role === "user") {
      actions.innerHTML = '<button data-a="copy">Copiar</button>';
    } else {
      actions.innerHTML = '<button data-a="save">🔖 Guardar respuesta</button><button data-a="copy">Copiar</button>' +
        (isLast ? '<button data-a="regen">↻ Regenerar</button>' : "") +
        '<span class="small muted" style="margin-left:6px">Consejo: selecciona una parte del texto para guardar solo eso.</span>';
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
    var box = document.getElementById("msgs");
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
    box = document.getElementById("msgs");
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
        err.innerHTML = '<div class="who">Gemini</div><div class="bubble">⚠︎ ' + esc(res.error) +
          ' <button class="btn small" id="retry">Reintentar</button></div>';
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
      selPop.textContent = "🔖 Guardar selección";
      selPop.style.left = Math.max(8, Math.min(window.innerWidth - 170, rect.left + rect.width / 2 - 70)) + "px";
      selPop.style.top = Math.max(8, rect.top - 36) + "px";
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
      var tagHint = facets.tags.slice(0, 15).map(function (t) { return '<span class="chip click" data-addtag="' + esc(t[0]) + '">' + esc(t[0]) + "</span>"; }).join("");
      return modal({
        title: existing ? "Editar fragmento" : "Guardar fragmento",
        ok: "Guardar",
        html: '<label class="field">Título</label><input class="input" id="s-title" placeholder="p. ej. Definición de acoplamiento espín-órbita" value="' + esc(base.title || "") + '">' +
          '<div class="two-col"><div><label class="field">Tipo</label><input class="input" id="s-kind" list="s-kinds" placeholder="Definición, Explicación…" value="' + esc(base.kind || "") + '">' +
          '<datalist id="s-kinds">' + kinds.map(function (k) { return '<option value="' + esc(k) + '">'; }).join("") + "</datalist></div>" +
          '<div><label class="field">Etiquetas (separadas por comas)</label><input class="input" id="s-tags" placeholder="tesis, espintrónica" value="' + esc(base.tags || "") + '"></div></div>' +
          (tagHint ? '<div class="chips small">' + tagHint + "</div>" : "") +
          '<div class="chips" style="margin-top:8px">' + SNIPPET_KINDS.slice(0, 7).map(function (k) { return '<span class="chip click" data-kind="' + esc(k) + '">' + esc(k) + "</span>"; }).join("") + "</div>" +
          '<label class="field">Texto (Markdown y LaTeX; puedes editarlo)</label><textarea class="input" id="s-content" rows="6">' + esc(base.content || "") + "</textarea>" +
          '<div class="preview md" id="s-preview"></div>' +
          '<label class="field">Nota personal (opcional)</label><input class="input" id="s-note" value="' + esc(base.note || "") + '">',
        onOpen: function (box) {
          var ta = box.querySelector("#s-content"), pv = box.querySelector("#s-preview");
          function upd() { Render.into(pv, ta.value); }
          ta.addEventListener("input", debounce(upd, 200));
          upd();
          box.querySelectorAll("[data-kind]").forEach(function (ch) {
            ch.onclick = function () {
              box.querySelector("#s-kind").value = ch.getAttribute("data-kind");
              var t = box.querySelector("#s-title");
              if (!t.value.trim()) { t.value = ch.getAttribute("data-kind") + " de "; t.focus(); }
            };
          });
          box.querySelectorAll("[data-addtag]").forEach(function (ch) {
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
        toast(existing ? "Fragmento actualizado" : "Fragmento guardado 🔖");
        refreshState();
        return id;
      });
    }).catch(fail);
  }

  /* ------------------------------------------------------------ fragmentos */
  function viewSnippets() {
    var f = S.snip;
    main.innerHTML = '<section class="view"><div class="view-header">' + backButton() +
      '<div class="row"><h1>🔖 Fragmentos guardados</h1><span class="spacer"></span><button class="btn small" id="sn-export">Exportar a Markdown…</button></div>' +
      (f.paperId ? '<div class="small" style="margin-top:4px">Solo del artículo: <b>' + esc(f.paperTitle || "") + '</b> <button class="btn link small" id="sn-allp">ver todos</button></div>' : "") +
      '<div class="searchbar"><input class="input" id="sn-q" placeholder="Buscar en títulos, textos, etiquetas y notas…" value="' + esc(f.q) + '"></div>' +
      '<div class="filters" id="sn-filters"></div></div><div class="view-body" id="sn-list"></div></section>';
    var q = document.getElementById("sn-q");
    q.addEventListener("input", debounce(function () { f.q = q.value; loadSnippets(); }, 250));
    document.getElementById("sn-export").onclick = function () {
      call("export_snippets", (S.snipResults || []).map(function (s) { return s.id; })).then(function (path) {
        if (path) toast("Exportado a " + path);
      }).catch(fail);
    };
    var allp = document.getElementById("sn-allp");
    if (allp) allp.onclick = function () { f.paperId = null; viewSnippets(); };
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
        html += '<div><span class="small muted">Tipo: </span>' + facets.kinds.map(function (k) {
          return '<span class="chip' + (f.kind === k[0] ? " on" : "") + '" data-fkind="' + esc(k[0]) + '">' + esc(k[0]) + " (" + k[1] + ")</span>";
        }).join("") + "</div>";
      }
      if (facets.tags.length) {
        html += '<div><span class="small muted">Etiquetas: </span>' + facets.tags.map(function (t) {
          return '<span class="chip' + (f.tag === t[0] ? " on" : "") + '" data-ftag="' + esc(t[0]) + '">#' + esc(t[0]) + " (" + t[1] + ")</span>";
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
        el.innerHTML = '<div class="empty"><h2>' + (f.q || f.kind || f.tag ? "Sin resultados" : "Aún no has guardado fragmentos") + "</h2>" +
          "<p>En una conversación, selecciona parte de una respuesta (o usa «Guardar respuesta») para guardarla aquí con un título como «Definición de…».</p></div>";
        return;
      }
      el.innerHTML = rows.map(function (s) {
        var tags = (s.tags || "").split(",").map(function (t) { return t.trim(); }).filter(Boolean)
          .map(function (t) { return '<span class="chip">#' + esc(t) + "</span>"; }).join("");
        return '<div class="card snippet" data-snip="' + s.id + '"><h3>' + esc(s.title) +
          (s.kind ? '<span class="badge ok">' + esc(s.kind) + "</span>" : "") + "</h3>" +
          '<div class="meta">' + (s.paper_id ? '📄 <a href="#" data-goto-paper="' + s.paper_id + '">' + esc(s.paper_title || s.paper_filename || "artículo") + "</a> · " : "") +
          fmtDate(s.created_at) + "</div>" + (tags ? '<div class="chips">' + tags + "</div>" : "") +
          '<div class="md" data-content></div>' + (s.note ? '<div class="note">📝 ' + esc(s.note) + "</div>" : "") +
          '<div class="actions"><button class="btn small" data-s="expand">Ver todo</button> <button class="btn small" data-s="edit">Editar</button> ' +
          (s.chat_id && s.paper_id ? '<button class="btn small" data-s="chat">Ir a la conversación</button> ' : "") +
          '<button class="btn small" data-s="copy">Copiar</button> <button class="btn small danger" data-s="del">Eliminar</button></div></div>';
      }).join("");
      var cards = el.querySelectorAll("[data-snip]");
      for (var i = 0; i < cards.length; i++) {
        Render.into(cards[i].querySelector("[data-content]"), rows[i].content);
        if (cards[i].querySelector("[data-content]").scrollHeight > 200) cards[i].classList.add("collapsed");
        else cards[i].querySelector('[data-s="expand"]').classList.add("hidden");
      }
      el.onclick = function (e) {
        var gp = e.target.closest("[data-goto-paper]");
        if (gp) { e.preventDefault(); go({ type: "paper", id: +gp.getAttribute("data-goto-paper") }); return; }
        var b = e.target.closest("[data-s]");
        if (!b) return;
        var card = b.closest("[data-snip]");
        var s = rows.filter(function (r) { return r.id === +card.getAttribute("data-snip"); })[0];
        var a = b.getAttribute("data-s");
        if (a === "expand") { card.classList.toggle("collapsed"); b.textContent = card.classList.contains("collapsed") ? "Ver todo" : "Ver menos"; }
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
    main.innerHTML = '<section class="view"><div class="view-header"><h1>💬 Conversaciones recientes</h1></div><div class="view-body" id="rc"></div></section>';
    call("recent_chats").then(function (rows) {
      var el = document.getElementById("rc");
      if (!el) return;
      if (!rows.length) {
        el.innerHTML = '<div class="empty"><h2>Sin conversaciones</h2><p>Abre un artículo y pulsa «Chatear con Gemini».</p></div>';
        return;
      }
      el.innerHTML = rows.map(function (r) {
        return '<div class="card" data-rc="' + esc(r.chat_id) + '" data-pid="' + r.paper_id + '"><h3>💬 ' + esc(r.title || "Conversación") + "</h3>" +
          '<div class="meta">📄 ' + esc(r.paper_title || r.paper_filename) + " · " + r.n_messages + " mensajes · " + fmtDate(r.updated_at) + "</div></div>";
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
    function check(key, label, help) {
      return '<label class="check"><input type="checkbox" data-set="' + key + '"' + (s[key] ? " checked" : "") + '><span>' + label +
        (help ? '<br><span class="small muted">' + help + "</span>" : "") + "</span></label>";
    }
    main.innerHTML = '<section class="view"><div class="view-header"><h1>⚙︎ Ajustes</h1></div><div class="view-body"><div class="settings">' +
      '<div class="section"><h3>Clave de la API de Gemini</h3>' +
      '<p class="small muted">' + (st.has_api_key ? "✅ Hay una clave guardada (en el Llavero de macOS)." : "Todavía no hay clave.") +
      ' Consíguela gratis en <a href="https://aistudio.google.com/apikey" data-external="1">aistudio.google.com/apikey</a>.</p>' +
      '<div class="row"><input class="input" type="password" id="set-key" placeholder="' + (st.has_api_key ? "Pega una clave nueva para cambiarla" : "Pega aquí tu clave (AIza…)") + '">' +
      '<button class="btn primary" id="set-key-save">Guardar</button></div>' +
      '<div class="row" style="margin-top:8px"><button class="btn small" id="set-test">Probar conexión y cargar modelos</button><span class="small muted" id="set-test-res"></span></div></div>' +

      '<div class="section"><h3>Modelos</h3>' +
      '<p class="small muted">Los nombres terminados en «-latest» siempre apuntan al modelo vigente, así la app sigue funcionando cuando Google retira modelos antiguos.</p>' +
      '<label class="field">Modelo para el chat</label><select class="input" data-set="chat_model">' + modelOptions(null, s.chat_model, "chat") + "</select>" +
      '<label class="field">Modelo para analizar artículos (se usa una vez por artículo)</label><select class="input" data-set="index_model">' + modelOptions(null, s.index_model, "index") + "</select>" +
      '<label class="field">Modelo de embeddings (búsqueda por contenido)</label><select class="input" data-set="embed_model">' + modelOptions(null, s.embed_model, "embed") + "</select>" +
      '<label class="field">Idioma de los resúmenes</label><select class="input" data-set="summary_language">' +
      [["same", "El mismo que el artículo"], ["es", "Siempre en español"], ["en", "Siempre en inglés"]].map(function (o) {
        return '<option value="' + o[0] + '"' + (s.summary_language === o[0] ? " selected" : "") + ">" + o[1] + "</option>";
      }).join("") + "</select></div>" +

      '<div class="section"><h3>Escaneo y organización</h3>' +
      check("organize_on_scan", "Mover cada PDF a una carpeta propia con su mismo nombre", "Carpeta/Artículo.pdf → Carpeta/Artículo/Artículo.pdf. Ahí se guardan también sus chats. Los movimientos quedan registrados en movimientos.log.") +
      check("scan_on_start", "Buscar PDFs nuevos al abrir la app") +
      check("auto_process", "Analizar con Gemini automáticamente los artículos nuevos") +
      '<div class="two-col"><div><label class="field">Peticiones por minuto (generación)</label><input class="input" type="number" min="1" data-set="rpm_generate" value="' + s.rpm_generate + '"></div>' +
      '<div><label class="field">Tokens por minuto (embeddings)</label><input class="input" type="number" min="1000" step="1000" data-set="tpm_embed" value="' + s.tpm_embed + '"></div></div>' +
      '<p class="small muted">Límites pensados para el nivel gratuito. Si tienes facturación activada en Google AI Studio puedes subirlos.</p></div>' +

      '<div class="section"><h3>Mantenimiento</h3>' +
      '<p class="small">' + st.counts.total + " artículos · " + st.counts.analyzed + " analizados · " + st.counts.embedded +
      " listos para búsqueda por contenido" + (st.counts.errors ? " · " + st.counts.errors + " con error" : "") + (st.counts.missing ? " · " + st.counts.missing + " no encontrados" : "") + "</p>" +
      '<div class="paper-actions">' +
      '<button class="btn" data-maint="process">Analizar pendientes ahora</button>' +
      '<button class="btn" data-maint="legacy">Re-analizar los importados del programa antiguo</button>' +
      '<button class="btn" data-maint="embeddings">Recalcular embeddings</button>' +
      (st.counts.missing ? '<button class="btn danger" data-maint="missing">Olvidar los no encontrados</button>' : "") +
      "</div><p class=\"small muted\">Datos de la app: " + esc(st.data_dir) + " · versión " + esc(st.version) + "</p></div>" +
      "</div></div></section>";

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
    main.querySelectorAll("[data-set]").forEach(function (el) {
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
    main.querySelectorAll("[data-maint]").forEach(function (b) {
      b.onclick = function () {
        var m = b.getAttribute("data-maint");
        if (m === "process") call("start_processing").then(function () { toast("Analizando…"); }).catch(fail);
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
      main.querySelectorAll('select[data-set$="_model"]').forEach(function (sel) {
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
      if (res) res.textContent = " ✅ Conexión correcta (" + models.length + " modelos disponibles).";
    }).catch(function (e) {
      if (res) res.textContent = " ❌ " + e.message;
    });
  }

  /* --------------------------------------------------------------- inicio */
  function boot() {
    if (S.booted) return;
    S.booted = true;
    refreshState().then(function (st) {
      checkJobErrors(st.job);
      render();
    }).catch(function (e) {
      main.innerHTML = '<div class="empty"><h2>No se pudo iniciar</h2><p>' + esc(e.message) + "</p></div>";
    });
    setInterval(function () {
      call("get_job").then(renderJob).catch(function () {});
    }, 3000);
  }
  window.addEventListener("pywebviewready", boot);
  if (window.pywebview && window.pywebview.api && window.pywebview.api.get_state) boot();
})();
