/* Treino: storage (localStorage + IndexedDB) and GitHub sync. Exposes globalThis.Sync.
   Settings and the GitHub account live in localStorage on this device only; decks and answer events in IndexedDB.
   Events are never deleted until they appear in a downloaded deck's "eventos_incluidos". */
(function (root) {
  "use strict";

  var K = { conta: "treino.conta", ajustes: "treino.ajustes", api: "treino.api", sync: "treino.ultimaSync" };
  var GITHUB = "https://api.github.com";
  var DECKS = { erros: "flashcards.json", vocab: "vocab.json", sombra: "sombra.json", fala: "fala.json",
    exercicios: "exercicios.json", semana: "semana.json" };
  var EXTRA = { fala: "temas", exercicios: "folhas", semana: "partes" };   // optional decks: their list field
  var AJUSTES = { nErros: 15, nVocab: 20, novas: 6, antigas: 2, nSombra: 8, novasSombra: 3 };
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
      var rq = root.indexedDB.open("treino", 2);
      rq.onupgradeneeded = function () {
        var d = rq.result;
        if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv");
        if (!d.objectStoreNames.contains("eventos")) d.createObjectStore("eventos", { keyPath: "id" });
        if (!d.objectStoreNames.contains("audio")) d.createObjectStore("audio");   // card id → {md5, bytes}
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
    return Promise.all([kvGet("deck:erros"), kvGet("deck:vocab"), kvGet("deck:sombra"), kvGet("deck:fala"),
      kvGet("deck:exercicios"), kvGet("deck:semana")]).then(function (r) {
      return { erros: r[0] || null, vocab: r[1] || null, sombra: r[2] || null, fala: r[3] || null,
        exercicios: r[4] || null, semana: r[5] || null };
    });
  }

  /* ---------- exercise answers: kv "ex:<sheet file>" = {slot id: {texto, base, enviado}} ----------
     base = the sheet's answer when you started typing (the laptop refuses to overwrite an answer changed there since).
     A slot leaves this store once the downloaded sheet shows the same text (the laptop wrote it in). */
  function exGet(arquivo) { return kvGet("ex:" + arquivo).then(function (v) { return v || {}; }); }
  function exPut(arquivo, v) { return kvPut("ex:" + arquivo, v); }
  // drop slots the laptop already has (same text) or that were corrected; returns the cleaned map
  function exLimpar(folha) {
    return exGet(folha.arquivo).then(function (loc) {
      var deck = {};
      folha.blocos.forEach(function (b) { b.partes.forEach(function (p) { if (p.tipo === "slot") deck[p.id] = p; }); });
      var mudou = false;
      Object.keys(loc).forEach(function (id) {
        var p = deck[id], txt = p ? (p.prefixo ? p.prefixo + "\n" + p.resposta : p.resposta) : null;
        if (!p || p.correcao || (loc[id].enviado && norm(txt) === norm(loc[id].texto))) { delete loc[id]; mudou = true; }
      });
      return (mudou ? exPut(folha.arquivo, loc) : Promise.resolve()).then(function () { return loc; });
    });
  }
  function norm(s) { return String(s || "").trim().split("\n").map(function (x) { return x.replace(/\s+$/, ""); }).join("\n"); }
  function exPendentes() {
    return tx("kv", "readonly", function (s) { return s.getAllKeys(); }).then(function (keys) {
      return Promise.all(keys.filter(function (k) { return String(k).indexOf("ex:") === 0; }).map(function (k) {
        return kvGet(k).then(function (v) {
          return Object.keys(v || {}).filter(function (id) { return !v[id].enviado; }).length;
        });
      }));
    }).then(function (ns) { return ns.reduce(function (a, b) { return a + b; }, 0); });
  }
  var subindoEx = null;
  // one file per sheet with unsent answers: respostas/exercicios/<stamp>-<rand>.json {arquivo, semana, slots}
  function enviarExercicios() {
    if (subindoEx) return subindoEx;
    var c = conta();
    if (!c) return Promise.resolve(0);
    subindoEx = tx("kv", "readonly", function (s) { return s.getAllKeys(); }).then(function (keys) {
      var n = 0;
      return keys.filter(function (k) { return String(k).indexOf("ex:") === 0; }).reduce(function (p, k) {
        return p.then(function () { return kvGet(k); }).then(function (loc) {
          var ids = Object.keys(loc || {}).filter(function (id) { return !loc[id].enviado; });
          if (!ids.length) return;
          var arquivo = k.slice(3), slots = {};
          ids.forEach(function (id) { slots[id] = { texto: loc[id].texto, base: loc[id].base }; });
          var body = { dispositivo: "iphone", quando: Logic.localNow(), arquivo: arquivo, slots: slots };
          var nome = stamp(new Date()) + "-" + rand(6) + ".json";
          return put(c, "respostas/exercicios/" + nome, b64(JSON.stringify(body)), "exercicios iphone " + nome).then(function () {
            return kvGet(k).then(function (now) {   // mark only what was sent and not edited meanwhile
              ids.forEach(function (id) { if (now[id] && now[id].texto === slots[id].texto) now[id].enviado = true; });
              n += ids.length;
              return kvPut(k, now);
            });
          });
        });
      }, Promise.resolve()).then(function () { return n; });
    }).then(function (n) { subindoEx = null; return n; }, function (e) { subindoEx = null; throw e; });
    return subindoEx;
  }

  /* ---------- Fala 4/3/2 sessions: kept in kv "fala:<id>" until uploaded ----------
     {id, meta: {...}, takes: [{r: 1|3, ext, bytes: ArrayBuffer}]} → respostas/fala/<stamp>-<rand>_r1.<ext>, _r3.<ext>,
     then <stamp>-<rand>.json last (the laptop takes a session in only when its JSON is there). */
  function falaGuardar(rec) { return kvPut("fala:" + rec.id, rec); }
  function falasPendentes() {
    return tx("kv", "readonly", function (s) { return s.getAllKeys(); }).then(function (keys) {
      return keys.filter(function (k) { return String(k).indexOf("fala:") === 0; });
    });
  }
  function b64bytes(buf) {
    var bytes = new Uint8Array(buf), bin = "", CH = 0x8000;
    for (var i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    return root.btoa(bin);
  }
  function put(c, path, b64content, msg) {
    return root.fetch(url(c, path), {
      method: "PUT", cache: "no-store",
      headers: headers(c, { Accept: "application/vnd.github+json", "Content-Type": "application/json" }),
      body: JSON.stringify({ message: msg, content: b64content })
    }).then(function (r) {
      // 422 = the file is already there: a retry after a half-finished upload (names are unique per session)
      if (!r.ok && r.status !== 422) throw fail(r);
    }, function (e) { throw net(e); });
  }
  var subindoFala = null;
  function enviarFalas() {
    if (subindoFala) return subindoFala;
    var c = conta();
    if (!c) return Promise.resolve(0);
    subindoFala = falasPendentes().then(function (keys) {
      var n = 0;
      return keys.reduce(function (p, k) {
        return p.then(function () { return kvGet(k); }).then(function (rec) {
          if (!rec) return;
          var base = "respostas/fala/" + (rec.nome || (stamp(new Date()) + "-" + rand(6)));
          var chain = rec.nome ? Promise.resolve() : kvPut(k, Object.assign(rec, { nome: base.split("/").pop() }));
          (rec.takes || []).forEach(function (t) {
            chain = chain.then(function () {
              return put(c, base + "_r" + t.r + "." + t.ext, b64bytes(t.bytes), "fala iphone " + base.split("/").pop() + " r" + t.r);
            });
          });
          return chain.then(function () {
            var meta = Object.assign({}, rec.meta, { gravacoes: (rec.takes || []).map(function (t) { return "r" + t.r + "." + t.ext; }) });
            return put(c, base + ".json", b64(JSON.stringify(meta)), "fala iphone " + base.split("/").pop());
          }).then(function () {
            n++;
            return tx("kv", "readwrite", function (s) { s.delete(k); });
          });
        });
      }, Promise.resolve()).then(function () { return n; });
    }).then(function (n) { subindoFala = null; return n; }, function (e) { subindoFala = null; throw e; });
    return subindoFala;
  }

  /* ---------- shadowing audio ----------
     store "audio": card id -> {md5, bytes: ArrayBuffer}; kv "audio:index": {card id: md5} of the stored clips,
     kept in the same transaction as each put/delete so it never disagrees with the store. */
  function audioIndex() { return kvGet("audio:index").then(function (m) { return m || {}; }); }
  // ids whose stored clip matches the deck's md5
  function audioOk(deck) {
    return audioIndex().then(function (idx) {
      var ok = new Set();
      ((deck && deck.cards) || []).forEach(function (c) { if (c.md5 && idx[c.id] === c.md5) ok.add(c.id); });
      return ok;
    });
  }
  // one transaction over "audio" + "kv": fn(audioStore) changes clips, upd(index) the same ids in the index
  function audioTx(fn, upd) {
    return db().then(function (d) {
      return new Promise(function (ok, failT) {
        var t = d.transaction(["audio", "kv"], "readwrite"), kv = t.objectStore("kv");
        fn(t.objectStore("audio"));
        var rq = kv.get("audio:index");
        rq.onsuccess = function () { var m = rq.result || {}; upd(m); kv.put(m, "audio:index"); };
        t.oncomplete = function () { ok(); };
        t.onerror = function () { failT(t.error); };
        t.onabort = function () { failT(t.error); };
      });
    });
  }
  // an MP3 Blob for one clip (an explicit type: iOS needs it to play a blob URL), or null
  function audioBlob(id) {
    return tx("audio", "readonly", function (s) { return s.get(id); }).then(function (v) {
      return v && v.bytes ? new Blob([v.bytes], { type: "audio/mpeg" }) : null;
    });
  }
  var baixandoAudio = null;
  // download the clips that are missing or changed (4 at a time) and delete clips that left the deck;
  // progress(done, total) after each clip. Resolves {baixados, falhas, total}; rejects on a token error.
  function baixarAudios(progress) {
    if (baixandoAudio) return baixandoAudio;
    baixandoAudio = Promise.all([kvGet("deck:sombra"), audioIndex()]).then(function (r) {
      var deck = r[0], idx = r[1], c = conta();
      if (!deck || !c) return { baixados: 0, falhas: 0, total: 0 };
      var ids = new Set(deck.cards.map(function (x) { return x.id; }));
      var old = Object.keys(idx).filter(function (k) { return !ids.has(k); });
      var todo = deck.cards.filter(function (x) { return x.audio && x.md5 && idx[x.id] !== x.md5; });
      var done = 0, falhas = 0, i = 0, parar = null;
      var limpar = old.length ? audioTx(function (s) { old.forEach(function (k) { s.delete(k); }); },
        function (m) { old.forEach(function (k) { delete m[k]; }); }) : Promise.resolve();
      function next() {
        if (parar || i >= todo.length) return Promise.resolve();
        var card = todo[i++];
        return root.fetch(url(c, card.audio.split("/").map(encodeURIComponent).join("/")), {
          headers: headers(c, { Accept: "application/vnd.github.raw+json" }), cache: "no-store"
        }).then(function (resp) {
          if (!resp.ok) throw fail(resp);
          return resp.arrayBuffer();
        }).then(function (buf) {
          return audioTx(function (s) { s.put({ md5: card.md5, bytes: buf }, card.id); },
            function (m) { m[card.id] = card.md5; });
        }).then(function () { done++; }, function (e) {
          falhas++;
          if (e instanceof SyncError && e.kind === "token") parar = e;   // no point going on
        }).then(function () {
          if (progress) progress(done, todo.length);
          return next();
        });
      }
      return Promise.all([limpar, next(), next(), next(), next()]).then(function () {
        if (parar) throw parar;
        return { baixados: done, falhas: falhas, total: todo.length };
      });
    }).then(function (r) { baixandoAudio = null; return r; }, function (e) { baixandoAudio = null; throw e; });
    return baixandoAudio;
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

  function baixarDeck(c, nome, opcional) {
    return root.fetch(url(c, "deck/" + DECKS[nome]), {
      headers: headers(c, { Accept: "application/vnd.github.raw+json" }), cache: "no-store"
    }).then(function (r) {
      if (opcional && r.status === 404) return { cards: [], temas: [], folhas: [], partes: [], eventos_incluidos: [], vazio: true };   // not exported yet
      if (!r.ok) throw fail(r);
      return r.json();
    }).then(function (j) {
      if (!j || !Array.isArray(j[EXTRA[nome] || "cards"])) throw new SyncError("formato", "Arquivo " + DECKS[nome] + " em formato inesperado.");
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
            return { id: e.id, quando: e.quando, deck: e.deck, card_id: e.card_id, r: e.r, frente: e.frente || "" };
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

  // download the three decks (shadowing optional), store them, drop local events the laptop already merged
  function baixar(cOverride) {
    var c = cOverride || conta();
    if (!c) return Promise.reject(new SyncError("conta", "Configure a conta do GitHub primeiro."));
    return Promise.all([baixarDeck(c, "erros"), baixarDeck(c, "vocab"), baixarDeck(c, "sombra", true),
      baixarDeck(c, "fala", true), baixarDeck(c, "exercicios", true), baixarDeck(c, "semana", true)]).then(function (ds) {
      var incl = new Set((ds[0].eventos_incluidos || []).concat(ds[1].eventos_incluidos || [], ds[2].eventos_incluidos || []));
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
            t.objectStore("kv").put(ds[2], "deck:sombra");
            t.objectStore("kv").put(ds[3], "deck:fala");
            t.objectStore("kv").put(ds[4], "deck:exercicios");
            t.objectStore("kv").put(ds[5], "deck:semana");
            drop.forEach(function (e) { t.objectStore("eventos").delete(e.id); });
            t.oncomplete = function () { ok(); };
            t.onerror = function () { failT(t.error); };
          });
        }).then(function () {
          save(K.sync, Logic.localNow());
          return { removidos: drop.length, erros: ds[0].cards.length, vocab: ds[1].cards.length, sombra: ds[2].cards.length };
        });
      });
    });
  }

  root.Sync = {
    conta: conta, setConta: setConta, ajustes: ajustes, setAjustes: setAjustes, AJUSTES: AJUSTES,
    ultimaSync: ultimaSync, apiFromUrl: apiFromUrl, apiBase: apiBase,
    decks: decks, eventos: eventos, pendentes: pendentes, addEvento: addEvento,
    enviar: enviar, baixar: baixar, SyncError: SyncError,
    audioOk: audioOk, audioBlob: audioBlob, baixarAudios: baixarAudios,
    falaGuardar: falaGuardar, falasPendentes: falasPendentes, enviarFalas: enviarFalas,
    exGet: exGet, exPut: exPut, exLimpar: exLimpar, exPendentes: exPendentes, enviarExercicios: enviarExercicios
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
