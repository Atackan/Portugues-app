/* Treino: pure logic (no DOM). Mirrors scripts/flashcards.py and scripts/vocab.py exactly.
   Every function that needs "today" or randomness takes them as parameters (today = "YYYY-MM-DD",
   rng = function returning a number in [0, 1)), so tests can be deterministic.
   Loaded as a classic script; exposes globalThis.Logic. */
(function (root) {
  "use strict";

  var INTERVAL = { 1: 0, 2: 1, 3: 3, 4: 7, 5: 21, 6: 60 };
  var SCENE = "🎬 ";               // "🎬 " (emoji = 2 UTF-16 units, + space)
  var GONE = { conhecido: true, removido: true };
  var RATINGS = { erros: ["1", "2", "3"], vocab: ["1", "2", "3", "k", "d"], sombra: ["1", "2", "3"] };
  var DECKS = ["erros", "vocab", "sombra"];

  /* ---------- dates ---------- */
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function isoDate(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function localToday(now) { return isoDate(now || new Date()); }
  function localNow(now) {              // "YYYY-MM-DDTHH:MM", device local time
    var d = now || new Date();
    return isoDate(d) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }
  function addDays(iso, n) {            // date arithmetic in UTC: no DST surprises
    var p = iso.split("-");
    var t = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2] + n));
    return t.getUTCFullYear() + "-" + pad(t.getUTCMonth() + 1) + "-" + pad(t.getUTCDate());
  }
  function ddmm(iso) { return iso ? iso.slice(8, 10) + "/" + iso.slice(5, 7) : ""; }

  /* ---------- helpers ---------- */
  function int(s) { var v = parseInt(s, 10); return isNaN(v) ? 0 : v; }   // Python int(x or 0)
  function shuffle(a, rng) {            // Fisher-Yates, in place
    rng = rng || Math.random;
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(rng() * (i + 1));
      var t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  }
  function byItem(cards) {
    var m = new Map();
    cards.forEach(function (c) {
      if (!m.has(c.item)) m.set(c.item, []);
      m.get(c.item).push(c);
    });
    return m;
  }
  function cloneCards(cards) { return cards.map(function (c) { return Object.assign({}, c); }); }
  function minDate(list) {
    var m = null;
    list.forEach(function (d) { if (d && (m === null || d < m)) m = d; });
    return m;
  }
  function seededRng(seed) {            // mulberry32, for tests
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function uuid() {
    var c = root.crypto;
    if (c && c.randomUUID) return c.randomUUID();
    var b = new Uint8Array(16);
    if (c && c.getRandomValues) c.getRandomValues(b);
    else for (var i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    var h = Array.prototype.map.call(b, function (x) { return (x < 16 ? "0" : "") + x.toString(16); }).join("");
    return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
  }

  /* ---------- flashcards.py ---------- */
  // pattern_weakness(): failure rate per pattern (higher = weaker)
  function weak(cards) {
    var f = new Map(), a = new Map(), out = new Map();
    cards.forEach(function (c) {
      f.set(c.padrao, (f.get(c.padrao) || 0) + int(c.falhas));
      a.set(c.padrao, (a.get(c.padrao) || 0) + int(c.acertos));
    });
    f.forEach(function (fv, p) { out.set(p, (fv + 1) / (fv + a.get(p) + 2)); });
    return out;
  }
  function weakest(cards, k) {          // [[padrao, rate], ...] sorted weakest first (stable, like Python)
    var w = [];
    weak(cards).forEach(function (v, p) { w.push([p, v]); });
    w.sort(function (x, y) { return y[1] - x[1]; });
    return w.slice(0, k || 3);
  }

  // flashcards.rate(): "1" box 1 + falhas + pull 2 same-pattern cards to today; "2" same box; "3" box+1
  function rateErros(cards, c, r, today) {
    var box = int(c.caixa);
    if (r === "1") {
      box = 1;
      c.falhas = String(int(c.falhas) + 1);
      var same = cards.filter(function (x) {
        return x.padrao === c.padrao && x.id !== c.id && x.proxima > today;
      });
      same.sort(function (x, y) { return int(x.caixa) - int(y.caixa); });   // stable: deck order on ties
      same.slice(0, 2).forEach(function (x) { x.proxima = today; });
    } else if (r === "3") {
      box = Math.min(box + 1, 6);
      c.acertos = String(int(c.acertos) + 1);
    }
    c.caixa = String(box);
    c.proxima = addDays(today, INTERVAL[box]);
  }

  // flashcards.study() selection
  function buildErros(cards, opts) {
    opts = opts || {};
    var today = opts.today || localToday(), n = opts.n == null ? 15 : opts.n;
    var w = weak(cards);
    var wk = function (p) { return w.has(p) ? w.get(p) : 0.5; };
    var due = cards.filter(function (c) { return c.proxima <= today; });
    shuffle(due, opts.rng);
    due.sort(function (a, b) {
      return (int(a.caixa) - int(b.caixa)) || (int(b.falhas) - int(a.falhas)) || (wk(b.padrao) - wk(a.padrao));
    });
    return {
      queue: due.slice(0, n), due: due.length,
      next: minDate(cards.map(function (c) { return c.proxima; }))
    };
  }

  /* ---------- vocab.py ---------- */
  // vocab.rate(): k/d → whole item conhecido/removido; else activate lacuna/dormente cards, then the box rule
  function rateVocab(cards, items, c, r, today) {
    items = items || byItem(cards);
    var mine = items.get(c.item) || [c];
    if (r === "k" || r === "d") {
      mine.forEach(function (x) { x.estado = r === "k" ? "conhecido" : "removido"; });
      return;
    }
    if (c.estado === "novo") {          // first time: the produzir card of a lesson item starts tomorrow
      mine.forEach(function (x) {
        if (x.tipo === "lacuna" && x.estado === "novo") { x.estado = "ativo"; x.proxima = addDays(today, 1); }
      });
      c.estado = "ativo";
    }
    if (c.tipo === "explicar" && (r === "1" || r === "2")) {   // an old item you lost: produzir card on
      mine.forEach(function (x) {
        if (x.estado === "dormente") { x.estado = "ativo"; x.proxima = addDays(today, 1); }
      });
    }
    var box = int(c.caixa);
    if (r === "1") { box = 1; c.falhas = String(int(c.falhas) + 1); }
    else if (r === "3") { box = Math.min(box + 1, 6); c.acertos = String(int(c.acertos) + 1); }
    c.caixa = String(box);
    c.proxima = addDays(today, INTERVAL[box]);
  }

  // vocab.study() selection
  function buildVocab(cards, opts) {
    opts = opts || {};
    var today = opts.today || localToday();
    var n = opts.n == null ? 20 : opts.n, novas = opts.novas == null ? 6 : opts.novas,
        antigas = opts.antigas == null ? 2 : opts.antigas;
    var due = cards.filter(function (c) { return c.estado === "ativo" && c.proxima <= today; });
    shuffle(due, opts.rng);
    due.sort(function (a, b) { return (int(a.caixa) - int(b.caixa)) || (int(b.falhas) - int(a.falhas)); });
    var queue = due.slice(0, n);
    var fresh = cards.filter(function (c) { return c.tipo === "explicar" && c.estado === "novo"; });
    var lesson = fresh.filter(function (c) { return c.aula; });
    lesson.sort(function (a, b) { return a.aula < b.aula ? 1 : (a.aula > b.aula ? -1 : 0); });  // newest first, stable
    var old = shuffle(fresh.filter(function (c) { return !c.aula; }), opts.rng);
    var picked = lesson.slice(0, novas).concat(old.slice(0, antigas));
    picked.forEach(function (c, j) { queue.splice(Math.min(queue.length, 2 + 4 * j), 0, c); });
    return {
      queue: queue, due: due.length, reviews: queue.length - picked.length, novos: picked.length,
      next: minDate(cards.filter(function (c) { return c.estado === "ativo"; }).map(function (c) { return c.proxima; }))
    };
  }
  function freshLeft(cards) {
    return cards.filter(function (c) { return c.tipo === "explicar" && c.estado === "novo"; }).length;
  }

  // vocab.gap() / vocab.filled()
  function gap(s) { return s.split(" → ")[0].replace(/\[.*?\]/g, "_____"); }
  function filledParts(s) {             // [{t: text, m: true if it was an [answer]}]
    var parts = s.split(" → "), last = parts[parts.length - 1], out = [], re = /\[(.*?)\]/g, k = 0, m;
    while ((m = re.exec(last)) !== null) {
      if (m.index > k) out.push({ t: last.slice(k, m.index), m: false });
      out.push({ t: m[1], m: true });
      k = m.index + m[0].length;
    }
    if (k < last.length) out.push({ t: last.slice(k), m: false });
    return out;
  }
  function filled(s) {                  // same text as Python's filled(): [x] → «x»
    return filledParts(s).map(function (p) { return p.m ? "«" + p.t + "»" : p.t; }).join("");
  }
  // sentence rotation: random among the item's sentences not shown yet this session, else any
  function pickSentence(c, shown, rng) {
    var frs = c.frases || [], seen = shown.get(c.item) || [];
    var unseen = frs.filter(function (s) { return seen.indexOf(s) < 0; });
    var pool = unseen.length ? unseen : frs;
    var ex = pool.length ? pool[Math.floor((rng || Math.random)() * pool.length)] : "";
    seen.push(ex);
    shown.set(c.item, seen);
    return ex;
  }

  /* ---------- sombra.py (shadowing clips; phone only) ---------- */
  // sombra.rate(): a new clip becomes ativo; "1" box 1 + falhas; "2" same box; "3" box+1 + acertos
  function rateSombra(c, r, today) {
    if (c.estado === "novo") c.estado = "ativo";
    var box = int(c.caixa) || 1;
    if (r === "1") { box = 1; c.falhas = String(int(c.falhas) + 1); }
    else if (r === "3") { box = Math.min(box + 1, 6); c.acertos = String(int(c.acertos) + 1); }
    c.caixa = String(box);
    c.proxima = addDays(today, INTERVAL[box]);
  }
  // session: due clips (lowest box, most failed first) + up to `novas` new clips (⭐ first, newest lesson first,
  // then in lesson order), new ones spread through the reviews. opts.ok(card) = false skips a clip (audio missing).
  function buildSombra(cards, opts) {
    opts = opts || {};
    var today = opts.today || localToday(), n = opts.n == null ? 8 : opts.n, novas = opts.novas == null ? 3 : opts.novas;
    var ok = opts.ok || function () { return true; };
    var due = cards.filter(function (c) { return c.estado === "ativo" && c.proxima <= today && ok(c); });
    shuffle(due, opts.rng);
    due.sort(function (a, b) { return (int(a.caixa) - int(b.caixa)) || (int(b.falhas) - int(a.falhas)); });
    var queue = due.slice(0, n);
    var fresh = cards.filter(function (c) { return c.estado === "novo" && ok(c); });
    fresh.sort(function (a, b) {
      return ((b.estrela === "1") - (a.estrela === "1")) || (a.aula < b.aula ? 1 : (a.aula > b.aula ? -1 : 0)) ||
        (a.tempo < b.tempo ? -1 : (a.tempo > b.tempo ? 1 : 0));
    });
    var picked = fresh.slice(0, novas);
    picked.forEach(function (c, j) { queue.splice(Math.min(queue.length, 1 + 3 * j), 0, c); });
    return {
      queue: queue, due: due.length, reviews: queue.length - picked.length, novos: picked.length,
      left: cards.filter(function (c) { return c.estado === "novo"; }).length,
      next: minDate(cards.filter(function (c) { return c.estado === "ativo"; }).map(function (c) { return c.proxima; }))
    };
  }

  /* ---------- sessions (study() loops) ---------- */
  function Session(deck, cards, opts) {
    opts = opts || {};
    this.deck = deck;
    this.cards = cards;                 // the live card list; rate() changes it in place
    this.items = deck === "vocab" ? byItem(cards) : null;
    this.rng = opts.rng || Math.random;
    var b = deck === "erros" ? buildErros(cards, opts) : (deck === "vocab" ? buildVocab(cards, opts) : buildSombra(cards, opts));
    this.build = b;
    this.queue = b.queue;
    this.i = 0;                         // index of the current card
    this.requeued = new Set();
    this.shown = new Map();
    this.score = [];
    this.events = [];
    this.view = null;
    this._advance();
  }
  Session.prototype._advance = function () {
    this.view = null;
    while (this.i < this.queue.length) {
      var c = this.queue[this.i];
      if (this.deck === "vocab" && GONE[c.estado]) { this.i++; continue; }   // k/d on the item's other card
      this.view = this.deck === "erros" ? this._viewErros(c) : (this.deck === "vocab" ? this._viewVocab(c) : this._viewSombra(c));
      return;
    }
  };
  Session.prototype._viewErros = function (c) {
    var exerc = c.tempo === "exerc";
    return {
      card: c, tipo: c.tipo, again: this.requeued.has(c.id), padrao: c.padrao || "geral",
      origem: (exerc ? "exercícios " : "aula ") + ddmm(c.aula) + (exerc ? "" : " · " + c.tempo.slice(0, 5)),
      frente: c.frente
    };
  };
  Session.prototype._viewVocab = function (c) {
    var tag = c.estado === "novo" ? "🆕 novo" : (this.requeued.has(c.id) ? "🔁 de novo" : "");
    var v = { card: c, tipo: c.tipo, tag: tag, origem: c.aula ? "aula " + ddmm(c.aula) : "lista antiga" };
    var ex = pickSentence(c, this.shown, this.rng);   // Python picks for every card (explicar: "")
    if (c.tipo === "lacuna") {
      var cena = ex.indexOf(SCENE) === 0;
      v.kind = cena ? "🎬 O que você diz?" : "✏️ Complete a frase";
      v.text = gap(cena ? ex.slice(SCENE.length).trim() : ex);
      v.sentence = ex;
      v.answer = filledParts(ex);       // Python: filled(ex)
      v.frente = gap(ex);
    } else {
      v.kind = "🧠 Explique em voz alta (significado + um exemplo seu)";
      v.text = c.item;
      v.frente = c.item;
    }
    return v;
  };
  Session.prototype._viewSombra = function (c) {
    return {
      card: c, again: this.requeued.has(c.id), novo: c.estado === "novo", estrela: c.estrela === "1",
      origem: "aula " + ddmm(c.aula) + (c.tutor ? " · " + c.tutor : "") + (c.tempo ? " · " + c.tempo : ""),
      frente: c.frase
    };
  };
  Session.prototype.current = function () { return this.view; };
  Session.prototype.position = function () { return { n: Math.min(this.i + 1, this.queue.length), total: this.queue.length }; };
  Session.prototype.done = function () { return this.view === null; };
  // answer the current card; quando = "YYYY-MM-DDTHH:MM" (its date is the rate() day, as in telemovel.py)
  Session.prototype.answer = function (r, quando) {
    var v = this.view;
    if (!v || RATINGS[this.deck].indexOf(r) < 0) return null;
    var c = v.card, day = quando.slice(0, 10);
    this.i++;
    if (this.deck === "erros") rateErros(this.cards, c, r, day);
    else if (this.deck === "vocab") rateVocab(this.cards, this.items, c, r, day);
    else rateSombra(c, r, day);
    if (r !== "k" && r !== "d") {
      if (r === "1" && !this.requeued.has(c.id)) {   // ask again later in this session
        this.requeued.add(c.id);
        this.queue.splice(Math.min(this.i + 3, this.queue.length), 0, c);
      }
      this.score.push(+r);
    }
    var ev = { id: uuid(), quando: quando, deck: this.deck, card_id: c.id, r: r, frente: v.frente };
    this.events.push(ev);
    this._advance();
    return ev;
  };
  Session.prototype.tally = function () {
    var s = { 3: 0, 2: 0, 1: 0 };
    this.score.forEach(function (x) { s[x]++; });
    return s;
  };

  /* ---------- local state = downloaded deck + replay of local events ---------- */
  // decks = {erros: deckJson, vocab: deckJson, sombra: deckJson or null}; events = [{id, quando, deck, card_id, r, seq}]
  function replay(decks, events) {
    var incl = new Set();
    DECKS.forEach(function (d) {
      ((decks[d] && decks[d].eventos_incluidos) || []).forEach(function (id) { incl.add(id); });
    });
    var st = {
      erros: cloneCards((decks.erros && decks.erros.cards) || []),
      vocab: cloneCards((decks.vocab && decks.vocab.cards) || []),
      sombra: cloneCards((decks.sombra && decks.sombra.cards) || []),
      applied: 0, skipped: 0, included: 0
    };
    var fById = new Map(st.erros.map(function (c) { return [c.id, c]; }));
    var vById = new Map(st.vocab.map(function (c) { return [c.id, c]; }));
    var sById = new Map(st.sombra.map(function (c) { return [c.id, c]; }));
    var maps = { erros: fById, vocab: vById, sombra: sById };
    var items = byItem(st.vocab);
    var evs = events.filter(function (e) {
      if (incl.has(e.id)) { st.included++; return false; }
      return true;
    });
    evs.sort(function (a, b) {          // quando order; same minute keeps recording order
      return a.quando < b.quando ? -1 : (a.quando > b.quando ? 1 : ((a.seq || 0) - (b.seq || 0)));
    });
    evs.forEach(function (e) {
      var ok = RATINGS[e.deck] && RATINGS[e.deck].indexOf(e.r) >= 0 && /^\d{4}-\d\d-\d\d/.test(e.quando || "");
      var c = ok ? maps[e.deck].get(e.card_id) : null;
      if (!c) { st.skipped++; return; }  // card no longer exists (deck rebuilt) or bad event: skipped, as in Python
      if (e.deck === "erros") rateErros(st.erros, c, e.r, e.quando.slice(0, 10));
      else if (e.deck === "vocab") rateVocab(st.vocab, items, c, e.r, e.quando.slice(0, 10));
      else rateSombra(c, e.r, e.quando.slice(0, 10));
      st.applied++;
    });
    return st;
  }

  root.Logic = {
    INTERVAL: INTERVAL, SCENE: SCENE, RATINGS: RATINGS, DECKS: DECKS,
    rateSombra: rateSombra, buildSombra: buildSombra,
    localToday: localToday, localNow: localNow, addDays: addDays, ddmm: ddmm,
    shuffle: shuffle, seededRng: seededRng, uuid: uuid, byItem: byItem, cloneCards: cloneCards,
    weak: weak, weakest: weakest, rateErros: rateErros, buildErros: buildErros,
    rateVocab: rateVocab, buildVocab: buildVocab, freshLeft: freshLeft,
    gap: gap, filled: filled, filledParts: filledParts, pickSentence: pickSentence,
    Session: Session, replay: replay
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
