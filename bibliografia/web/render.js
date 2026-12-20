/* Renderizado de Markdown + ecuaciones (KaTeX) + código resaltado.
 *
 * Gemini escribe la matemática en LaTeX ($...$, $$...$$, \(...\), \[...\]).
 * Si el Markdown se procesa directamente, los guiones bajos y las barras de
 * LaTeX se estropean. Por eso: 1) se apartan los bloques de código, 2) se
 * sacan las fórmulas y se sustituyen por marcadores, 3) se procesa el
 * Markdown, 4) se limpia el HTML y 5) se ponen las fórmulas ya renderizadas.
 *
 * Nota: sin "lookbehind" en las expresiones regulares (Safari de Big Sur no
 * las entiende).
 */
(function () {
  "use strict";

  var CODE_OPEN = "\uE000", CODE_CLOSE = "\uE001";
  var MATH_OPEN = "\uE002", MATH_CLOSE = "\uE003";

  if (window.marked) {
    marked.setOptions({ gfm: true, breaks: false });
  }

  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function balanceFences(text) {
    // Durante la transmisión puede llegar un bloque ``` sin cerrar.
    var count = 0;
    text.split("\n").forEach(function (line) {
      if (/^ {0,3}(```|~~~)/.test(line)) count++;
    });
    return count % 2 === 1 ? text + "\n```" : text;
  }

  function maskCode(text, store) {
    text = text.replace(/^ {0,3}(```+|~~~+)[^\n]*\n[\s\S]*?\n {0,3}\1[ \t]*$/gm, function (m) {
      store.push(m);
      return CODE_OPEN + (store.length - 1) + CODE_CLOSE;
    });
    text = text.replace(/(`+)([^`\n]|[^`\n][^\n]*?[^`\n])\1(?!`)/g, function (m) {
      store.push(m);
      return CODE_OPEN + (store.length - 1) + CODE_CLOSE;
    });
    return text;
  }

  function unmask(text, store) {
    var re = new RegExp(CODE_OPEN + "(\\d+)" + CODE_CLOSE, "g");
    return text.replace(re, function (_, i) { return store[+i]; });
  }

  function extractMath(text, maths) {
    function keep(tex, display) {
      maths.push({ tex: tex, display: display });
      return MATH_OPEN + (maths.length - 1) + MATH_CLOSE;
    }
    text = text.replace(/\$\$([\s\S]+?)\$\$/g, function (m, tex) { return keep(tex, true); });
    text = text.replace(/\\\[([\s\S]+?)\\\]/g, function (m, tex) { return keep(tex, true); });
    text = text.replace(/\\begin\{(equation|align|gather|multline|eqnarray|alignat)(\*?)\}[\s\S]+?\\end\{\1\2\}/g,
      function (m) { return keep(m, true); });
    text = text.replace(/\\\(([\s\S]+?)\\\)/g, function (m, tex) { return keep(tex, false); });
    text = text.replace(/\$([^$\n]+?)\$/g, function (m, tex, offset, whole) {
      // Evita confundir precios ("cuesta $5 y $10") con fórmulas.
      if (/^\s/.test(tex) || /\s$/.test(tex)) return m;
      if (offset > 0 && whole.charAt(offset - 1) === "\\") return m;
      var after = whole.charAt(offset + m.length);
      if (/[0-9]/.test(after)) return m;
      return keep(tex, false);
    });
    return text;
  }

  function renderTex(item) {
    var html;
    try {
      html = katex.renderToString(item.tex.trim(), {
        displayMode: item.display, throwOnError: false, strict: "ignore", trust: false,
        output: "htmlAndMathml"
      });
    } catch (e) {
      html = '<code class="math-error">' + escapeHtml(item.tex) + "</code>";
    }
    return '<span class="math' + (item.display ? " math-block" : "") + '" data-tex="' +
      escapeHtml(item.tex.trim()) + '" data-display="' + (item.display ? "1" : "0") + '">' + html + "</span>";
  }

  function sanitize(html) {
    if (!window.DOMPurify) return escapeHtml(html);
    return DOMPurify.sanitize(html, {
      FORBID_TAGS: ["style", "form", "input", "button", "iframe", "object", "embed"],
      FORBID_ATTR: ["style"]
    });
  }

  function renderMarkdown(src) {
    if (!src) return "";
    var text = balanceFences(String(src).replace(/\r\n/g, "\n"));
    var codes = [], maths = [];
    text = maskCode(text, codes);
    text = extractMath(text, maths);
    text = unmask(text, codes);
    var html = window.marked ? marked.parse(text) : "<p>" + escapeHtml(text) + "</p>";
    html = sanitize(html);
    var re = new RegExp(MATH_OPEN + "(\\d+)" + MATH_CLOSE, "g");
    html = html.replace(re, function (_, i) { return maths[+i] ? renderTex(maths[+i]) : ""; });
    return html;
  }

  /* Resalta el código y añade botones "Copiar" a los bloques. */
  function enhance(container) {
    var blocks = container.querySelectorAll("pre > code");
    for (var i = 0; i < blocks.length; i++) {
      var code = blocks[i];
      if (code.getAttribute("data-done")) continue;
      code.setAttribute("data-done", "1");
      if (window.hljs) {
        try { hljs.highlightElement(code); } catch (e) { /* lenguaje desconocido */ }
      }
      var pre = code.parentNode;
      var lang = (code.className.match(/language-([\w+-]+)/) || [])[1] || "";
      var bar = document.createElement("div");
      bar.className = "code-bar";
      bar.innerHTML = '<span class="code-lang">' + escapeHtml(lang || "código") + '</span>' +
        '<button type="button" class="code-copy">Copiar</button>';
      pre.insertBefore(bar, code);
    }
    var links = container.querySelectorAll("a[href]");
    for (var j = 0; j < links.length; j++) {
      links[j].setAttribute("data-external", "1");
    }
  }

  function renderInto(el, src) {
    el.innerHTML = renderMarkdown(src);
    enhance(el);
  }

  /* --- Convertir una selección del chat de vuelta a Markdown ---------------
   * Así un fragmento guardado conserva sus fórmulas en LaTeX y su código. */
  function expandToMath(range) {
    function mathAncestor(node) {
      while (node && node.nodeType !== 1) node = node.parentNode;
      return node && node.closest ? node.closest(".math") : null;
    }
    var s = mathAncestor(range.startContainer);
    if (s) range.setStartBefore(s);
    var e = mathAncestor(range.endContainer);
    if (e) range.setEndAfter(e);
    return range;
  }

  function nodeToMd(node, ctx) {
    if (node.nodeType === 3) return node.nodeValue;
    if (node.nodeType !== 1 && node.nodeType !== 11) return "";
    var el = node;
    if (el.nodeType === 1) {
      if (el.classList.contains("math")) {
        var tex = el.getAttribute("data-tex") || "";
        return el.getAttribute("data-display") === "1" ? "\n$$" + tex + "$$\n" : "$" + tex + "$";
      }
      if (el.classList.contains("code-bar") || el.classList.contains("msg-actions")) return "";
    }
    var tag = el.nodeType === 1 ? el.tagName.toLowerCase() : "";
    if (tag === "pre") {
      var code = el.querySelector("code");
      var lang = code ? ((code.className.match(/language-([\w+-]+)/) || [])[1] || "") : "";
      var body = (code || el).textContent.replace(/\n$/, "");
      return "\n```" + lang + "\n" + body + "\n```\n";
    }
    var inner = "";
    var list = tag === "ol" ? { ordered: true, n: 0 } : (tag === "ul" ? { ordered: false } : ctx.list);
    for (var c = el.firstChild; c; c = c.nextSibling) {
      inner += nodeToMd(c, { list: list });
    }
    switch (tag) {
      case "strong": case "b": return "**" + inner + "**";
      case "em": case "i": return "*" + inner + "*";
      case "code": return "`" + inner + "`";
      case "br": return "\n";
      case "h1": case "h2": case "h3": case "h4": case "h5": case "h6":
        return "\n" + "######".slice(0, +tag.charAt(1)) + " " + inner.trim() + "\n\n";
      case "p": case "div": return inner.trim() ? inner.trim() + "\n\n" : "";
      case "li":
        if (ctx.list && ctx.list.ordered) { ctx.list.n++; return ctx.list.n + ". " + inner.trim() + "\n"; }
        return "- " + inner.trim() + "\n";
      case "ul": case "ol": return "\n" + inner + "\n";
      case "blockquote": return inner.trim().split("\n").map(function (l) { return "> " + l; }).join("\n") + "\n\n";
      case "a": return "[" + inner + "](" + (el.getAttribute("href") || "") + ")";
      case "tr": return inner + "|\n";
      case "td": case "th": return "| " + inner.trim() + " ";
      default: return inner;
    }
  }

  function selectionToMarkdown(range) {
    range = expandToMath(range.cloneRange());
    var frag = range.cloneContents();
    var md = nodeToMd(frag, { list: null });
    return md.replace(/\n{3,}/g, "\n\n").trim();
  }

  window.Render = {
    markdown: renderMarkdown,
    into: renderInto,
    enhance: enhance,
    escape: escapeHtml,
    selectionToMarkdown: selectionToMarkdown
  };
})();
