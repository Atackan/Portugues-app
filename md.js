/* Treino: a small Markdown renderer for the exercise sheets and the week page (Obsidian flavour, the parts the vault
   uses): headings, ---, paragraphs (a single newline is a line break, as in Obsidian), - / 1. lists, | tables |,
   > quotes and > [!type] callouts, <details><summary>, `code`, ***bold italic***, **bold**, *italic*.
   Underscores are left alone on purpose: "___" is a gap in the exercises. Everything is HTML-escaped first.
   Exposes globalThis.Md.render(md) → HTML string. */
(function (root) {
  "use strict";

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function inline(s) {
    var codes = [];
    s = esc(s).replace(/`([^`]+)`/g, function (_, c) { codes.push(c); return "\u0000" + (codes.length - 1) + "\u0000"; });
    s = s.replace(/\*\*\*([^*\n]+?)\*\*\*/g, "<b><i>$1</i></b>")
      .replace(/\*\*(?=\S)([^\n]+?)\*\*(?!\*)/g, "<b>$1</b>")   // may hold *italic* inside
      .replace(/(^|[^*\w])\*([^*\n]+?)\*(?!\w)/g, "$1<i>$2</i>")
      .replace(/~~([^~\n]+)~~/g, "<s>$1</s>")
      .replace(/&lt;br\s*\/?&gt;/g, "<br>");
    return s.replace(/\u0000(\d+)\u0000/g, function (_, i) { return "<code>" + codes[+i] + "</code>"; });
  }
  var CALLOUT = { check: "🔎", example: "📌", tip: "💡", note: "📝", warning: "⚠️", info: "ℹ️" };

  function render(md) {
    var lines = String(md || "").replace(/\r\n/g, "\n").split("\n"), out = [], i = 0;
    function para(buf) { if (buf.length) out.push("<p>" + buf.map(inline).join("<br>") + "</p>"); }
    while (i < lines.length) {
      var l = lines[i], t = l.trim();
      if (!t) { i++; continue; }
      var h = /^(#{1,6})\s+(.*)$/.exec(t);
      if (h) { var lv = Math.min(6, h[1].length + 1); out.push("<h" + lv + ">" + inline(h[2]) + "</h" + lv + ">"); i++; continue; }
      if (/^(-{3,}|\*{3,})$/.test(t)) { out.push("<hr>"); i++; continue; }
      if (/^<details/.test(t)) {
        var sm = /<summary>(.*?)<\/summary>/.exec(t), body = [];
        i++;
        while (i < lines.length && !/^<\/details>/.test(lines[i].trim())) { body.push(lines[i]); i++; }
        i++;
        out.push('<details class="md-det"><summary>' + inline(sm ? sm[1] : "Mostrar") + "</summary>" + render(body.join("\n")) + "</details>");
        continue;
      }
      if (t.charAt(0) === ">") {
        var q = [];
        while (i < lines.length && lines[i].trim().charAt(0) === ">") { q.push(lines[i].trim().replace(/^>\s?/, "")); i++; }
        var co = /^\[!(\w+)\][-+]?\s*(.*)$/.exec(q[0] || "");
        if (co) {
          var kind = co[1].toLowerCase();
          out.push('<div class="md-callout ' + esc(kind) + '"><div class="md-ct">' + (CALLOUT[kind] && co[2].indexOf(CALLOUT[kind]) < 0 ? CALLOUT[kind] + " " : "") +
            inline(co[2] || kind) + "</div>" + render(q.slice(1).join("\n")) + "</div>");
        } else out.push("<blockquote>" + render(q.join("\n")) + "</blockquote>");
        continue;
      }
      if (t.charAt(0) === "|") {
        var rows = [];
        while (i < lines.length && lines[i].trim().charAt(0) === "|") { rows.push(lines[i].trim()); i++; }
        var cells = function (r) { return r.replace(/^\||\|$/g, "").split("|").map(function (c) { return c.trim(); }); };
        var hasHead = rows.length > 1 && /^\|?\s*:?-{2,}/.test(rows[1]);
        var html = '<div class="md-tw"><table>';
        if (hasHead) html += "<thead><tr>" + cells(rows[0]).map(function (c) { return "<th>" + inline(c) + "</th>"; }).join("") + "</tr></thead>";
        html += "<tbody>" + rows.slice(hasHead ? 2 : 0).map(function (r) {
          return "<tr>" + cells(r).map(function (c) { return "<td>" + inline(c) + "</td>"; }).join("") + "</tr>";
        }).join("") + "</tbody></table></div>";
        out.push(html);
        continue;
      }
      var li = /^([-*+]|\d+[.)])\s+/;
      if (li.test(t)) {
        var ordered = /^\d/.test(t), items = [];
        while (i < lines.length && lines[i].trim() && (li.test(lines[i].trim()) || /^\s{2,}\S/.test(lines[i]))) {
          var s = lines[i].trim();
          if (li.test(s)) items.push(s.replace(li, "")); else items[items.length - 1] += "\n" + s;
          i++;
        }
        var start = ordered ? parseInt(t, 10) : 1;
        out.push((ordered ? "<ol" + (start !== 1 ? ' start="' + start + '"' : "") + ">" : "<ul>") +
          items.map(function (x) { return "<li>" + x.split("\n").map(inline).join("<br>") + "</li>"; }).join("") +
          (ordered ? "</ol>" : "</ul>"));
        continue;
      }
      var buf = [];
      while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|>|\||<details|-{3,}$)/.test(lines[i].trim()) &&
             !(buf.length && li.test(lines[i].trim()))) {
        buf.push(lines[i].trim()); i++;
      }
      if (!buf.length) { buf.push(t); i++; }
      para(buf);
    }
    return out.join("");
  }
  root.Md = { render: render, inline: inline };
})(typeof globalThis !== "undefined" ? globalThis : this);
