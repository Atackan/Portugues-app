/* Treino: storage (localStorage + IndexedDB) and GitHub sync. Exposes globalThis.Sync.
   Settings and the GitHub account live in localStorage on this device only; decks and answer events in IndexedDB.
   Events are never deleted until they appear in a downloaded deck's "eventos_incluidos". */
(function (root) {
  "use strict";

  var K = { conta: "treino.conta", ajustes: "treino.ajustes", api: "treino.api", sync: "treino.ultimaSync" };
  var GITHUB = "https://api.github.com";
  var DECKS = { erros: "flashcards.json", vocab: "vocab.json" };
  var AJUSTES = { nErros: 15, nVocab: 20, novas: 6, antigas: 2 };
  var KEEP_SENT_DAYS = 90;              // telemovel.py lists merged ids for 90 days (JANELA)

  /* ---------- localStorage ---------- */
  function load(k, dflt) {
    try { var v = JSON.parse(root.localStorage.getItem(k)); return v == null ? dflt : v; } catch (e) { return dflt; }
  }
  function save(k, v) { root.localStorage.setItem(k, JSON.stringify(v)); }
  function conta() { return load(K.conta, null); }
  function setConta(c) { save(K.conta, c); }
  function ajustes() { return Object.assign({}, AJUSTES, load(K.ajustes, {})); }
  function setAjustes(a) { save(K.ajustes, a); }
  function ultimaSync() { return load(K.sync, null); }

  // hidden setting for tests: ?api=http://localhost:8765 (only localhost / GitHub accepted), ?api=github resets
  function apiFromUrl(search) {
    var p = new URLSearchParams(search || "");
    if (!p.has("api")) return;
    var v = (p.get("api") || "").replace(/\/+$/, "");
    if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(v)) save(K.api, v);
    else root.localStorage.removeItem(K.api);
  }
  function apiBase() { return load(K.api, null) || GITHUB; }

  /* ---------- IndexedDB ---------- */
  var dbp = null;
  function db() {
    if (dbp) return dbp;
    dbp = new Promise(function (ok, fail) {
      var rq = root.indexedDB.open("treino", 1);
      rq.onupgradeneeded = function () {
        var d = rq.result;
        if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv");
        if (!d.objectStoreNames.contains("eventos")) d.createObjectStore("eventos", { keyPath: "id" });
      };
      rq.onsuccess = function () { ok(rq.result); };
      rq.onerror = function () { fail(rq.error); };
    });
    return dbp;
  }
  function tx(store, mode, fn) {
    return db().then(function (d) {
      return new Promise(function (ok, fail) {
        var t = d.transaction(store, mode), s = t.objectStore(store), out;
        out = fn(s);
        t.oncomplete = function () { ok(out && "result" in out ? out.result : out); };
        t.onerror = function () { fail(t.error); };
        t.onabort = function () { fail(t.error); };
      });
    });
  }
  function kvGet(k) { return tx("kv", "readonly", function (s) { return s.get(k); }); }
  function kvPut(k, v) { return tx("kv", "readwrite", function (s) { s.put(v, k); }); }
  function eventos() { return tx("eventos", "readonly", function (s) { return s.getAll(); }); }

  function decks() {
    return Promise.all([kvGet("deck:erros"), kvGet("deck:vocab")]).then(function (r) {
      return { erros: r[0] || null, vocab: r[1] || null };
    });
  }

  // store a new answer event (unsent); seq keeps the recording order within the same minute
  var seqCounter = 0;
  function addEvento(ev) {
    var rec = Object.assign({}, ev, { seq: Date.now() * 1000 + (seqCounter++ % 1000), enviado: false });
    return tx("eventos", "readwrite", function (s) { s.put(rec); }).then(function () { return rec; });
  }
  function pendentes() {
    return eventos().then(function (all) {
      return all.filter(function (e) { return !e.enviado; }).sort(function (a, b) { return a.seq - b.seq; });
    });
  }

  /* ---------- GitHub ---------- */
  function SyncError(kind, msg) { this.kind = kind; this.message = msg; }
  function headers(c, extra) {
    return Object.assign({ Authorization: "Bearer " + c.token }, extra || {});
  }
  function url(c, path) {
    return apiBase() + "/repos/" + encodeURIComponent(c.owner) + "/" + encodeURIComponent(c.repo) + "/contents/" + path;
  }
  function fail(resp) {
    var s = resp.status;
    if (s === 401) return new SyncError("token", "Token inválido ou expirado (401).");
    if (s === 403) return new SyncError("token", "Sem permissão (403): o token precisa de Contents → Read and write.");
    if (s === 404) return new SyncError("404", "Não encontrado (404): confira usuário, repositório e se deck/ existe.");
    return new SyncError("http", "Erro do GitHub (" + s + ").");
  }
  function net(e) {
    if (e instanceof SyncError) return e;
    return new SyncError("rede", "Sem conexão com o GitHub.");
  }

  function baixarDeck(c, nome) {
    return root.fetch(url(c, "deck/" + DECKS[nome]), {
      headers: headers(c, { Accept: "application/vnd.github.raw+json" }), cache: "no-store"
    }).then(function (r) {
      if (!r.ok) throw fail(r);
      return r.json();
    }).then(function (j) {
      if (!j || !Array.isArray(j.cards)) throw new SyncError("formato", "Arquivo " + DECKS[nome] + " em formato inesperado.");
      return j;
    }, function (e) { throw net(e); });
  }

  function b64(str) {                   // base64 of the UTF-8 bytes
    var bytes = new TextEncoder().encode(str), bin = "", CH = 0x8000;
    for (var i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    return root.btoa(bin);
  }
  function stamp(d) {                   // 2026-12-13T09-40-12 (no ":" so the file name works on Windows)
    function p(n) { return (n < 10 ? "0" : "") + n; }
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "T" +
      p(d.getHours()) + "-" + p(d.getMinutes()) + "-" + p(d.getSeconds());
  }
  function rand(n) {
    var b = new Uint8Array(n), s = "abcdefghijklmnopqrstuvwxyz0123456789";
    root.crypto.getRandomValues(b);
    return Array.prototype.map.call(b, function (x) { return s[x % s.length]; }).join("");
  }

  var subindo = null;                   // one upload at a time
  // upload every unsent event as one new file respostas/<stamp>-<random>.json
  function enviar() {
    if (subindo) return subindo;
    subindo = (function () {
      var c = conta();
      if (!c) return Promise.resolve({ enviados: 0, pendentes: 0 });
      return pendentes().then(function (evs) {
        if (!evs.length) return { enviados: 0, pendentes: 0 };
        var body = {
          dispositivo: "iphone",
          eventos: evs.map(function (e) {
            return { id: e.id, quando: e.quando, deck: e.deck, card_id: e.card_id, r: e.r, frente: e.frente };
          })
        };
        var nome = stamp(new Date()) + "-" + rand(6) + ".json";
        return root.fetch(url(c, "respostas/" + nome), {
          method: "PUT", cache: "no-store",
          headers: headers(c, { Accept: "application/vnd.github+json", "Content-Type": "application/json" }),
          body: JSON.stringify({ message: "respostas iphone " + nome, content: b64(JSON.stringify(body)) })
        }).then(function (r) {
          if (!r.ok) throw fail(r);
          var agora = Logic.localNow();
          return tx("eventos", "readwrite", function (s) {
            evs.forEach(function (e) { s.put(Object.assign({}, e, { enviado: true, enviadoEm: agora, ficheiro: nome })); });
          }).then(function () { return { enviados: evs.length, pendentes: 0, ficheiro: nome }; });
        }, function (e) { throw net(e); });
      });
    })().then(function (r) { subindo = null; return r; }, function (e) { subindo = null; throw e; });
    return subindo;
  }

  // download both decks, store them, drop local events the laptop already merged
  function baixar(cOverride) {
    var c = cOverride || conta();
    if (!c) return Promise.reject(new SyncError("conta", "Configure a conta do GitHub primeiro."));
    return Promise.all([baixarDeck(c, "erros"), baixarDeck(c, "vocab")]).then(function (ds) {
      var incl = new Set((ds[0].eventos_incluidos || []).concat(ds[1].eventos_incluidos || []));
      var gerado = (ds[0].gerado_em || ds[1].gerado_em || Logic.localNow()).slice(0, 10);
      var limite = Logic.addDays(gerado, -KEEP_SENT_DAYS);
      return eventos().then(function (all) {
        var drop = all.filter(function (e) {
          // merged on the laptop, or sent long ago (older than the 90-day window of eventos_incluidos)
          return incl.has(e.id) || (e.enviado && e.quando.slice(0, 10) < limite);
        });
        return db().then(function (d) {
          return new Promise(function (ok, failT) {
            var t = d.transaction(["kv", "eventos"], "readwrite");
            t.objectStore("kv").put(ds[0], "deck:erros");
            t.objectStore("kv").put(ds[1], "deck:vocab");
            drop.forEach(function (e) { t.objectStore("eventos").delete(e.id); });
            t.oncomplete = function () { ok(); };
            t.onerror = function () { failT(t.error); };
          });
        }).then(function () {
          save(K.sync, Logic.localNow());
          return { removidos: drop.length, erros: ds[0].cards.length, vocab: ds[1].cards.length };
        });
      });
    });
  }

  root.Sync = {
    conta: conta, setConta: setConta, ajustes: ajustes, setAjustes: setAjustes, AJUSTES: AJUSTES,
    ultimaSync: ultimaSync, apiFromUrl: apiFromUrl, apiBase: apiBase,
    decks: decks, eventos: eventos, pendentes: pendentes, addEvento: addEvento,
    enviar: enviar, baixar: baixar, SyncError: SyncError
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
