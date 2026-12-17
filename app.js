/* Treino: UI. Screens: setup, início, ajustes, cartão (erros / vocab / sombra), fim. Logic in logic.js, storage in sync.js. */
(function () {
  "use strict";
  var L = window.Logic, S = window.Sync;
  var main = document.getElementById("app");
  var params = new URLSearchParams(location.search);

  var st = {
    screen: "", cards: { erros: [], vocab: [], sombra: [] }, decks: { erros: null, vocab: null, sombra: null }, pend: 0,
    session: null, flipped: false, end: null, busy: false, syncMsg: "", syncErr: false, saving: Promise.resolve(),
    replay: null,
    audioOk: new Set(), audioProg: null,   // shadowing clips stored on this device; download progress [done, total]
    sb: null,                              // shadowing card state (see sombraReset)
    fala: null, falaPend: 0,               // Fala 4/3/2 session (see falaStart); sessions waiting to be uploaded
    ex: null, exPend: 0                    // open exercise sheet (see exAbrir); exercise answers waiting to be uploaded
  };
  window.__treino = st;                 // read-only view for debugging and tests (does nothing by itself)

  /* ---------- helpers ---------- */
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function rich(s) { return esc(s).replace(/\*([^*\n]+)\*/g, "<em>$1</em>"); }   // *x* in the notes → italics
  function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }
  var WORDS = ["zero", "um", "dois", "três", "quatro", "cinco", "seis", "sete", "oito", "nove", "dez", "onze", "doze",
    "treze", "catorze", "quinze", "dezesseis", "dezessete", "dezoito", "dezenove", "vinte"];
  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  function words(n) { return n < WORDS.length ? WORDS[n] : String(n); }
  function stampHuman(q) { return q ? q.slice(8, 10) + "/" + q.slice(5, 7) + " " + q.slice(11, 16) : ""; }
  function deckName(d) { return d === "erros" ? "Erros" : (d === "vocab" ? "Vocabulário" : "Shadowing"); }
  function opts(deck) {
    var a = S.ajustes();
    if (deck === "sombra") {
      return { n: a.nSombra, novas: a.novasSombra, today: L.localToday(), ok: function (c) { return st.audioOk.has(c.id); } };
    }
    return deck === "erros" ? { n: a.nErros, today: L.localToday() }
      : { n: a.nVocab, novas: a.novas, antigas: a.antigas, today: L.localToday() };
  }
  function render(html, cls) {
    main.className = "app" + (cls ? " " + cls : "");
    main.innerHTML = html;
    window.scrollTo(0, 0);
  }

  // mark the words of the reference that were not in what you said (only when most words stayed the same)
  function diffMark(said, ref) {
    function norm(w) { return w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""); }
    var have = new Set(said.split(/\s+/).map(norm));
    var toks = ref.split(/(\s+)/), flags = [], words = 0, fresh = 0;
    toks.forEach(function (t, i) {
      var w = norm(t);
      flags[i] = !/^\s*$/.test(t) && w !== "" && !have.has(w);
      if (w) { words++; if (flags[i]) fresh++; }
    });
    if (!fresh || fresh / words > 0.6) return esc(ref);
    var out = "", open = false;
    toks.forEach(function (t, i) {
      var space = /^\s+$/.test(t);
      if (flags[i] && !open) { out += "<mark>"; open = true; }
      if (!flags[i] && !space && open) { out += "</mark>"; open = false; }
      if (space && open && !flags[i + 1]) { out += "</mark>"; open = false; }
      out += esc(t);
    });
    return out + (open ? "</mark>" : "");
  }

  /* ---------- state ---------- */
  function refresh() {
    return Promise.all([S.decks(), S.eventos()]).then(function (r) {
      st.decks = r[0];
      var rp = L.replay(r[0], r[1]);
      st.cards.erros = rp.erros;
      st.cards.vocab = rp.vocab;
      st.cards.sombra = rp.sombra;
      st.replay = { applied: rp.applied, skipped: rp.skipped, included: rp.included };
      st.pend = r[1].filter(function (e) { return !e.enviado; }).length;
      return Promise.all([S.audioOk(r[0].sombra), extraPend()]).then(function (x) { st.audioOk = x[0]; });
    });
  }
  function counts() {
    return {
      erros: L.buildErros(st.cards.erros, opts("erros")),
      vocab: L.buildVocab(st.cards.vocab, opts("vocab")),
      sombra: L.buildSombra(st.cards.sombra, opts("sombra"))
    };
  }

  /* ---------- sync ---------- */
  function upload() {                   // answers first, then Fala sessions waiting on this device
    return S.enviar().then(function (r) {
      return S.pendentes().then(function (p) { st.pend = p.length; return r; });
    }).then(function (r) {
      // a Fala or exercise answers that fail to upload stay on the device; they must not block the decks
      return S.enviarFalas().catch(function () {}).then(function () {
        return S.enviarExercicios().catch(function () {});
      }).then(function () { return r; });
    }).then(function (r) {
      return extraPend().then(function () { return r; });
    }, function (e) {
      return extraPend().then(function () { throw e; });
    });
  }
  function extraPend() {
    return Promise.all([S.falasPendentes(), S.exPendentes()]).then(function (x) {
      st.falaPend = x[0].length; st.exPend = x[1];
    });
  }
  function syncAll(quiet) {             // upload first, then download the decks
    if (st.busy) return Promise.resolve();
    st.busy = true;
    if (!quiet) { st.syncMsg = "Atualizando…"; st.syncErr = false; if (st.screen === "home") renderHome(); }
    return upload().then(function () { return S.baixar(); }).then(function () {
      st.syncMsg = ""; st.syncErr = false;
    }, function (e) {
      st.syncMsg = e && e.message ? e.message : "Falha na sincronização.";
      st.syncErr = true;
    }).then(refresh).then(function () {
      st.busy = false;
      if (st.screen === "home") renderHome();
      if (!st.syncErr) audioSync();
    });
  }
  // fetch the shadowing clips this device does not have yet (in the background; the home tile shows progress)
  function audioSync() {
    if (!st.decks.sombra || !st.decks.sombra.cards.length || st.audioProg) return Promise.resolve();
    var falta = st.decks.sombra.cards.filter(function (c) { return !st.audioOk.has(c.id); }).length;
    if (!falta) return Promise.resolve();
    st.audioProg = [0, falta];
    if (st.screen === "home") renderHome();
    var last = 0;
    return S.baixarAudios(function (done, total) {
      st.audioProg = [done, total];
      if (st.screen === "home" && Date.now() - last > 400) { last = Date.now(); renderHome(); }
    }).then(function (r) {
      if (r.falhas) { st.syncMsg = plural(r.falhas, "áudio não baixou", "áudios não baixaram") + " (tento de novo na próxima vez)."; st.syncErr = true; }
    }, function (e) {
      st.syncMsg = e && e.message ? e.message : "Falha ao baixar os áudios."; st.syncErr = true;
    }).then(function () {
      return S.audioOk(st.decks.sombra).then(function (ok) { st.audioOk = ok; });
    }).then(function () {
      st.audioProg = null;
      if (st.screen === "home") renderHome();
    });
  }
  function sendNow() {
    if (st.busy) return Promise.resolve();
    st.busy = true;
    return upload().then(function () { st.syncMsg = ""; st.syncErr = false; }, function (e) {
      st.syncMsg = e.message; st.syncErr = true;
    }).then(function () {
      st.busy = false;
      if (st.screen === "home") renderHome();
      if (st.screen === "end") renderEnd();
    });
  }

  /* ---------- screens ---------- */
  function renderSetup(msg, kind) {
    st.screen = "setup";
    var c = S.conta() || {};
    render(
      '<div class="bar">' + (S.conta() ? '<button class="quiet" data-act="home">Voltar</button>' : "<span></span>") + "</div>" +
      '<div class="hello" style="margin-top:20px"><div class="eyebrow">Conta do GitHub</div><h1>Onde ficam<br>os cartões?</h1></div>' +
      '<form class="form" id="setup" autocomplete="off">' +
      '<div class="field"><label for="owner">Usuário do GitHub</label><input id="owner" name="owner" autocapitalize="none" autocorrect="off" spellcheck="false" value="' + esc(c.owner || "") + '"></div>' +
      '<div class="field"><label for="repo">Repositório</label><input id="repo" name="repo" autocapitalize="none" autocorrect="off" spellcheck="false" value="' + esc(c.repo || "portugues-dados") + '"></div>' +
      '<div class="field"><label for="token">Token</label><input id="token" name="token" type="password" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="' + (c.token ? "(guardado; deixe vazio para manter)" : "github_pat_…") + '"></div>' +
      '<button class="primary" type="submit"' + (st.busy ? " disabled" : "") + ">" + (st.busy ? "Testando…" : "Testar e baixar") + "</button>" +
      "</form>" +
      '<p class="msg' + (kind ? " " + kind : "") + '" id="msg">' + esc(msg || "") + "</p>" +
      '<div class="help">' +
      "<span>1. No GitHub: Settings → Developer settings → <b>Fine-grained token</b>, só para o repositório dos dados.</span>" +
      "<span>2. Permissão: <b>Contents → Read and write</b>. Nada mais.</span>" +
      "<span>3. O token fica só neste iPhone; o app fala direto com o GitHub.</span>" +
      "</div>"
    );
  }

  function renderHome() {
    st.screen = "home";
    var h = new Date().getHours();
    var hi = h < 12 ? "Bom dia!" : (h < 18 ? "Boa tarde!" : "Boa noite!");
    var have = st.decks.erros && st.decks.vocab, k = have ? counts() : null;
    function deckBtn(d) {
      var meta, empty;
      if (!have) { meta = "Baralho ainda não baixado"; empty = true; }
      else if (d === "sombra") {
        var sd = st.decks.sombra, total = sd ? sd.cards.length : 0;
        empty = !k.sombra.queue.length;
        if (!total) meta = "Ainda sem clipes";
        else if (st.audioProg) meta = "Baixando áudios… <b>" + st.audioProg[0] + "</b> / " + st.audioProg[1] +
          (empty ? "" : " · já dá para começar");
        else if (empty) meta = !st.audioOk.size ? "Áudios ainda não baixados" :
          "Nenhum clipe para hoje 🎉" + (k.sombra.next ? " Próximo: " + L.ddmm(k.sombra.next) : "");
        if (!empty && !st.audioProg) meta = "<b>" + k.sombra.reviews + "</b> " + (k.sombra.reviews === 1 ? "revisão" : "revisões") +
          " + <b>" + k.sombra.novos + "</b> " + (k.sombra.novos === 1 ? "novo" : "novos");
      }
      else if (d === "erros") {
        empty = !k.erros.queue.length;
        meta = empty ? "Nenhum cartão para hoje 🎉" + (k.erros.next ? " Próximo: " + L.ddmm(k.erros.next) : "")
          : "<b>" + k.erros.queue.length + "</b> para hoje";
      } else {
        empty = !k.vocab.queue.length;
        meta = empty ? "Nenhum cartão para hoje 🎉" + (k.vocab.next ? " Próxima revisão: " + L.ddmm(k.vocab.next) : "")
          : "<b>" + k.vocab.reviews + "</b> " + (k.vocab.reviews === 1 ? "revisão" : "revisões") +
            " + <b>" + k.vocab.novos + "</b> " + (k.vocab.novos === 1 ? "novo" : "novos");
      }
      return '<button class="deck" data-act="start" data-deck="' + d + '"' + (empty ? " disabled" : "") + ">" +
        '<div class="name">' + deckName(d) + '</div><div class="meta">' + meta + "</div>" +
        '<span class="go" aria-hidden="true">&rsaquo;</span></button>';
    }
    function falaBtn() {
      var n = temas().length, ult = falaStore().ultima;
      var meta = !n ? "Ainda sem temas" : "Um tema, três rodadas · ~10 min" + (ult ? " · última: " + L.ddmm(ult) : "") +
        (st.falaPend ? "<br><b>" + plural(st.falaPend, "fala por enviar", "falas por enviar") + "</b>" : "");
      return '<button class="deck" data-act="fala"' + (n ? "" : " disabled") + '><div class="name">Fala 4/3/2</div>' +
        '<div class="meta">' + meta + '</div><span class="go" aria-hidden="true">&rsaquo;</span></button>';
    }
    function exBtn() {
      var f = folhas()[0];
      var meta = !f ? "Ainda sem folhas" : esc(f.titulo.replace(/^📝\s*Exercícios\s*·\s*Semana\s*/, "")) +
        (st.exPend ? "<br><b>" + plural(st.exPend, "resposta por enviar", "respostas por enviar") + "</b>" : "");
      return '<button class="deck small" data-act="exlista"' + (f ? "" : " disabled") + '><div class="name">📝 Exercícios</div>' +
        '<div class="meta">' + meta + "</div></button>";
    }
    function semanaBtn() {
      var s = st.decks.semana, ok = s && s.partes && s.partes.length;
      return '<button class="deck small" data-act="semana"' + (ok ? "" : " disabled") + '><div class="name">📅 Semana</div>' +
        '<div class="meta">' + (ok ? "Post-it, missão, plano" : "Ainda sem nota") + "</div></button>";
    }
    var last = S.ultimaSync();
    var pend = st.pend === 0 ? "Nenhuma resposta por enviar" : plural(st.pend, "resposta por enviar", "respostas por enviar");
    var line = pend + " · " + (last ? 'última sincronização <span class="nowrap">' + stampHuman(last) + "</span>" : "ainda sem sincronização");
    render(
      '<div class="hello"><div class="eyebrow">Treino de hoje</div><h1>' + hi + "<br>Uns minutinhos?</h1></div>" +
      '<nav class="decks">' + deckBtn("erros") + deckBtn("vocab") + deckBtn("sombra") + falaBtn() + "</nav>" +
      '<nav class="pair">' + exBtn() + semanaBtn() + "</nav>" +
      '<p class="sync"><span class="dot' + (st.pend ? " wait" : "") + '"></span><span>' + line +
      (st.syncMsg ? '<br><span class="' + (st.syncErr ? "err" : "") + '">' + esc(st.syncMsg) + "</span>" : "") + "</span></p>" +
      '<div class="actions">' +
      '<button class="link" data-act="sync"' + (st.busy ? " disabled" : "") + ">Atualizar</button>" +
      (st.pend ? '<button class="link soft" data-act="send"' + (st.busy ? " disabled" : "") + ">Enviar agora</button>" : "") +
      "</div>" +
      '<div class="spacer"></div>' +
      '<button class="settings" data-act="settings">&#9881;&#xFE0E; Ajustes</button>'
    );
  }

  function renderSettings(msg) {
    st.screen = "settings";
    var a = S.ajustes(), c = S.conta() || {};
    function num(id, label, v) {
      return '<div class="field"><label for="' + id + '">' + label + '</label><input id="' + id + '" name="' + id +
        '" type="number" inputmode="numeric" min="0" max="200" value="' + v + '"></div>';
    }
    render(
      '<div class="bar"><button class="quiet" data-act="home">Voltar</button><span class="quiet right">Ajustes</span></div>' +
      '<form class="form" id="ajustes" style="margin-top:20px">' +
      '<div class="eyebrow">Erros</div>' +
      num("nErros", "Cartões por sessão", a.nErros) +
      '<div class="eyebrow" style="margin-top:8px">Vocabulário</div>' +
      num("nVocab", "Revisões por sessão", a.nVocab) +
      '<div class="grid2">' + num("novas", "Novos das aulas", a.novas) + num("antigas", "Novos da lista antiga", a.antigas) + "</div>" +
      '<div class="eyebrow" style="margin-top:8px">Shadowing</div>' +
      '<div class="grid2">' + num("nSombra", "Revisões por sessão", a.nSombra) + num("novasSombra", "Clipes novos", a.novasSombra) + "</div>" +
      '<button class="primary" type="submit">Salvar</button>' +
      "</form>" +
      '<p class="msg ok">' + esc(msg || "") + "</p>" +
      '<div class="spacer"></div>' +
      '<div class="stack footer-gap">' +
      '<button class="secondary" data-act="setup">Conta do GitHub' + (c.owner ? " · " + esc(c.owner) + "/" + esc(c.repo) : "") + "</button>" +
      '<button class="secondary" data-act="send">Enviar agora' + (st.pend ? " (" + st.pend + ")" : "") + "</button>" +
      "</div>"
    );
  }

  function renderCard() {
    if (st.session.deck === "sombra") { renderSombra(); return; }
    st.screen = "card";
    var s = st.session, v = s.current(), pos = s.position(), d = s.deck, c = v.card;
    var answered = s.i, pct = Math.round(100 * answered / Math.max(1, s.queue.length));
    var head = '<header><div class="bar"><button class="quiet" data-act="stop">Parar</button>' +
      '<span class="count">' + pos.n + " / " + pos.total + "</span>" +
      '<span class="quiet right">' + deckName(d) + "</span></div>" +
      '<div class="progress"><span style="width:' + pct + '%"></span></div></header>';
    var body, foot;
    if (d === "erros") {
      var natural = v.tipo !== "corrigir";
      body = '<div class="kind">' + (natural ? "🗣️ Diga de forma natural" : "✏️ Corrija como um brasileiro diria") + "</div>" +
        '<div class="tags"><span class="tag">' + esc(v.padrao) + '</span><span class="tag plain">' + esc(v.origem) + "</span>" +
        (v.again ? '<span class="tag plain">de novo</span>' : "") + "</div>" +
        (natural && c.dica ? '<p class="topic">“' + rich(c.dica) + "”</p>" : "") +
        '<div class="label">Você disse</div>';
      if (!st.flipped) {
        body += '<p class="said">“' + esc(v.frente) + "”</p>";
      } else {
        // a correction: strike through what you said and mark the changed words; a natural rewrite: plain
        body += '<p class="said muted' + (natural ? " plain" : "") + '">' + esc(v.frente) + "</p>" +
          '<div class="label">✅ Referência</div><p class="ref">' + (natural ? esc(c.verso) : diffMark(c.frente, c.verso)) + "</p>" +
          (!natural && c.dica ? '<p class="hint">💡 ' + rich(c.dica) + "</p>" : "");
      }
    } else {
      body = '<div class="kind">' + esc(v.kind) + "</div>" +
        '<div class="tags">' + (v.tag ? '<span class="tag">' + esc(v.tag.replace(/^\S+\s/, "")) + "</span>" : "") +
        '<span class="tag plain">' + esc(v.origem) + "</span></div>";
      if (v.tipo === "lacuna") {
        if (!st.flipped) {
          body += '<p class="sentence">' + esc(v.text) + "</p>";
        } else {
          if (v.kind.indexOf("🎬") === 0) body += '<p class="scene">🎬 ' + esc(v.text) + "</p>";   // keep the situation in view
          body += '<p class="sentence">' + v.answer.map(function (p) {
            return p.m ? "<mark>" + esc(p.t) + "</mark>" : esc(p.t);
          }).join("") + "</p>" +
            '<p class="item">📌 <b>' + esc(c.item) + "</b> — " + rich((c.en || [])[0] || "") + "</p>";
        }
        if (c.dica) body += '<p class="hint">💡 ' + rich(c.dica) + "</p>";
      } else {
        body += '<p class="sentence word">' + esc(v.text) + "</p>";
        if (st.flipped) {
          var en = c.en || [];
          body += '<div class="lines"><div class="en">✅ ' + rich(en[0] || "") + "</div>" +
            en.slice(1).map(function (x) { return "<div>" + rich(x) + "</div>"; }).join("") + "</div>";
        }
      }
    }
    if (!st.flipped) {
      foot = '<footer><button class="primary" data-act="flip">Mostrar resposta</button></footer>';
    } else {
      foot = '<footer><p class="ask">Como foi?</p><div class="rate">' +
        '<button data-act="rate" data-r="1"><span class="n">1</span><span class="w">errei</span></button>' +
        '<button class="mid" data-act="rate" data-r="2"><span class="n">2</span><span class="w">quase</span></button>' +
        '<button class="good" data-act="rate" data-r="3"><span class="n">3</span><span class="w">acertei</span></button></div>' +
        (d === "vocab" ? '<div class="extra"><button class="accent" data-act="rate" data-r="k">Já sei</button>' +
          '<button data-act="rate" data-r="d">Tirar da lista</button></div>' : "") +
        "</footer>";
    }
    render(head + '<section class="stage"><article class="card">' + body + "</article>" +
      (!st.flipped ? '<p class="whisper">Responda em voz alta e depois confira.</p>' : "") +
      "</section>" + foot, "session");
  }

  function renderEnd() {
    st.screen = "end";
    var e = st.end, t = e.tally, n = t[1] + t[2] + t[3];
    var title = !n ? "Sessão encerrada." : e.deck === "sombra"
      ? "Boa! " + cap(words(n)) + (n === 1 ? " clipe feito." : " clipes feitos.")
      : "Boa! " + cap(words(n)) + (n === 1 ? " cartão feito." : " cartões feitos.");
    var k = st.decks.erros && st.decks.vocab ? counts() : null;
    var other = L.DECKS.filter(function (d) { return d !== e.deck && k && k[d].queue.length > 0; })[0];
    var otherHas = !!other;
    var extra = "";
    if (e.deck === "sombra") {
      extra = '<p class="left">Ainda <b>' + e.left + "</b> " + (e.left === 1 ? "clipe novo" : "clipes novos") + " no baralho.</p>";
    } else if (e.deck === "erros") {
      extra = '<div class="weak"><div class="label" style="margin-top:0">Padrões mais fracos agora</div><div class="row">' +
        (e.weak || []).map(function (w) {
          return '<span class="p">' + esc(w[0] || "geral") + "<small>" + Math.round(100 * w[1]) + "%</small></span>";
        }).join("") + "</div></div>";
    } else {
      extra = '<p class="left">Ainda <b>' + e.left + "</b> " + (e.left === 1 ? "item novo" : "itens novos") + " no baralho.</p>";
    }
    var sent;
    if (e.upload === "enviando") sent = '<p class="sent wait"><span class="ok">…</span>Enviando respostas…</p>';
    else if (e.upload === "ok" && !st.pend) sent = '<p class="sent"><span class="ok">✓</span>Respostas enviadas</p>';
    else sent = '<div class="sent wait"><span class="ok">!</span><div>' +
      plural(st.pend, "resposta guardada", "respostas guardadas") + " neste iPhone" +
      (e.erro ? '<span class="why">' + esc(e.erro) + " Vão na próxima sincronização.</span>" : "") +
      '<button class="link" data-act="send"' + (st.busy ? " disabled" : "") + ">Enviar agora</button></div></div>";
    render(
      '<div class="bar"><span></span><button class="quiet right" data-act="home">Fechar</button></div>' +
      '<section class="end"><div class="eyebrow">Fim da sessão · ' + deckName(e.deck) + "</div><h1>" + title + "</h1>" +
      '<div class="score"><div class="first"><div class="big">' + t[3] + '</div><div class="small">acertei</div></div>' +
      '<div><div class="big">' + t[2] + '</div><div class="small">quase</div></div>' +
      '<div><div class="big">' + t[1] + '</div><div class="small">errei</div></div></div>' +
      extra + sent + "</section>" +
      '<footer class="stack">' +
      (otherHas ? '<button class="primary" data-act="start" data-deck="' + other + '">Continuar com ' + deckName(other) + "</button>" : "") +
      '<button class="secondary" data-act="home">Voltar ao início</button></footer>'
    );
  }

  /* ---------- shadowing (deck "sombra") ----------
     One clip in three steps (Hamada 2021 / Kadota 2007, shortened):
     0 👂 listen without the text, then repeat from memory (delayed imitation);
     1 📖 shadow together with the text (speed 0.75× / 1×, repeat with a pause);
     2 🎯 shadow without the text, optionally record yourself and compare; rate how step 2 went. */
  var player = new Audio();             // one element for the whole app: iOS lets it play again once a tap started it
  player.preload = "auto";
  if ("preservesPitch" in player) player.preservesPitch = true;
  function setSession(type) {
    try { if (navigator.audioSession) navigator.audioSession.type = type; } catch (e) { /* not on this browser */ }
  }
  setSession("playback");
  // Microphone: WebKit rejects getUserMedia (InvalidStateError, which looked like a missing permission) while the
  // audio session is "playback", so every recorder switches to "play-and-record" first and back to "playback"
  // when its last stream is stopped. Counted per stream, so a double stop or a track iOS ended itself is fine.
  var micOpen = 0;
  function micStart() {
    setSession("play-and-record");
    return navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      stream._mic = true; micOpen++;
      return stream;
    }, function (err) {
      if (!micOpen) setSession("playback");
      throw err;
    });
  }
  function micStop(stream) {
    if (!stream) return;
    stream.getTracks().forEach(function (t) { t.stop(); });
    if (stream._mic) {
      stream._mic = false;
      micOpen = Math.max(0, micOpen - 1);
      if (!micOpen) setSession("playback");
    }
  }
  function micErr(err) { return err && err.name ? " [" + err.name + "]" : ""; }
  function newRecorder(stream) {        // may throw: callers stop the stream then
    var type = ["audio/mp4", "audio/webm;codecs=opus", "audio/webm"].filter(function (t) {
      return MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t);
    })[0];
    return { mr: type ? new MediaRecorder(stream, { mimeType: type }) : new MediaRecorder(stream), type: type };
  }
  var mine = new Audio();               // Fala / exercise playback (started by a tap)
  // Shadowing plays the tutor AND your own take through `player`: iOS only lets an element start without a tap
  // after a tap has started it once, so the take after the tutor (A/B) must use the same, already unlocked element.
  var playerSrc = "";
  function loadPlayer(url) { if (playerSrc !== url) { player.src = url; playerSrc = url; } }
  var loopTimer = null, abTimer = null;

  function sombraReset(next) {
    stopAudio();
    if (st.sb) {
      if (st.sb.recording) stopRec(true);
      if (st.sb.url) URL.revokeObjectURL(st.sb.url);
      if (st.sb.recUrl) URL.revokeObjectURL(st.sb.recUrl);
    }
    var keep = st.sb || {};
    st.sb = next ? Object.assign({ step: 0, url: null, recUrl: null, recording: false, peek: false, msg: "",
      playing: "", speed: keep.speed || 1, loop: keep.loop || false, id: null }, next) : null;
  }
  // new clip: load its audio from IndexedDB, show step 0 and play it once
  function sombraEnter() {
    var v = st.session.current();
    sombraReset({ id: v.card.id });
    renderSombra();
    var id = v.card.id;
    S.audioBlob(id).then(function (blob) {
      if (!st.sb || st.sb.id !== id) return;
      if (!blob) { st.sb.msg = "Áudio não encontrado neste iPhone. Toque em Atualizar no início."; renderSombra(); return; }
      st.sb.url = URL.createObjectURL(blob);
      loadPlayer(st.sb.url);
      play("tutor");
    });
  }
  function stopAudio() {
    clearTimeout(loopTimer); loopTimer = null;
    clearTimeout(abTimer); abTimer = null;
    try { player.pause(); mine.pause(); } catch (e) { /* nothing playing */ }
    if (st.sb) { st.sb.playing = ""; st.sb.ab = false; }
  }
  function play(who, rate) {
    var sb = st.sb;
    if (!sb) return;
    stopAudio();
    var url = who === "mine" ? sb.recUrl : sb.url;
    if (!url) return;
    var el = player;
    loadPlayer(url);
    el.playbackRate = who === "mine" ? 1 : (rate || sb.speed);
    if ("preservesPitch" in el) el.preservesPitch = true;
    el.currentTime = 0;
    sb.playing = who;
    var p = el.play();
    if (p && p.catch) p.catch(function () { if (st.sb) { st.sb.playing = ""; st.sb.ab = false; renderSombra(); } });  // autoplay refused: tap ▶
    renderSombra();
  }
  // A/B: the tutor at 1×, a short pause, then your own take, so you compare melody and rhythm by ear
  function playAB() {
    var sb = st.sb;
    if (!sb || !sb.url || !sb.recUrl) return;
    play("tutor", 1);
    sb.ab = true;
    renderSombra();
  }
  function ended(who) {
    var sb = st.sb;
    if (!sb || sb.playing !== who) return;
    if (sb.ab) {
      if (who === "tutor") {
        abTimer = setTimeout(function () { if (st.sb === sb && sb.ab) { play("mine"); sb.ab = true; renderSombra(); } }, 500);
        return;
      }
      sb.ab = false;
    }
    if (who === "tutor" && sb.loop && sb.step > 0) {   // repeat after a pause long enough to say it once more
      var pause = Math.max(1200, Math.min(6000, 1000 * (player.duration || 3) / sb.speed));
      loopTimer = setTimeout(function () { if (st.sb === sb && sb.loop) play("tutor"); }, pause);
      return;
    }
    sb.playing = "";
    renderSombra();
  }
  player.addEventListener("ended", function () { if (st.sb && st.sb.playing) ended(st.sb.playing); });

  // recording: a fresh getUserMedia per take and every track stopped afterwards (iOS home-screen apps lose the
  // microphone otherwise); the take stays in memory only, never saved or sent
  var rec = null;
  function startRec() {
    var sb = st.sb;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
      sb.msg = "Gravar não funciona neste navegador."; renderSombra(); return;
    }
    if (sb.starting || rec) return;     // a second tap while the microphone is still opening
    stopAudio();
    sb.starting = true;
    micStart().then(function (stream) {
      sb.starting = false;
      if (st.sb !== sb || rec) { micStop(stream); return; }
      var made, mr, type, chunks = [];
      try { made = newRecorder(stream); mr = made.mr; type = made.type; } catch (err) {
        micStop(stream); sb.msg = "Gravar falhou" + micErr(err) + "."; renderSombra(); return;
      }
      rec = { mr: mr, stream: stream, sb: sb, discard: false };
      mr.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
      mr.onstop = function () {
        micStop(stream);
        var r = rec; rec = null;
        if (!r || r.discard || st.sb !== sb) return;
        if (sb.recUrl) URL.revokeObjectURL(sb.recUrl);
        sb.recUrl = chunks.length ? URL.createObjectURL(new Blob(chunks, { type: mr.mimeType || type || "audio/mp4" })) : null;
        sb.recording = false;
        renderSombra();
        if (sb.recUrl) setTimeout(function () { if (st.sb === sb && !sb.recording && !sb.starting && !rec) playAB(); }, 150);
      };
      try { mr.start(); } catch (err) {
        rec = null; micStop(stream); sb.msg = "Gravar falhou" + micErr(err) + "."; renderSombra(); return;
      }
      sb.recording = true; sb.msg = "";
      renderSombra();
    }, function (err) {
      sb.starting = false;
      sb.msg = "Sem acesso ao microfone" + micErr(err) + ". (Ajustes do iPhone → Safari → Microfone, ou permita quando o app pedir.)";
      renderSombra();
    });
  }
  function stopRec(discard) {
    if (!rec) { if (st.sb) st.sb.recording = false; return; }
    rec.discard = !!discard;
    try { rec.mr.stop(); } catch (e) { micStop(rec.stream); rec = null; }
    if (st.sb) st.sb.recording = false;
  }

  function renderSombra() {
    st.screen = "sombra";
    var s = st.session, v = s.current(), pos = s.position(), c = v.card, sb = st.sb;
    if (!sb) return;
    var pct = Math.round(100 * s.i / Math.max(1, s.queue.length));
    var steps = ["👂 Ouça sem o texto", "📖 Fale junto com o texto", "🎯 Agora sem o texto"];
    var head = '<header><div class="bar"><button class="quiet" data-act="stop">Parar</button>' +
      '<span class="count">' + pos.n + " / " + pos.total + "</span>" +
      '<span class="quiet right">Shadowing</span></div>' +
      '<div class="progress"><span style="width:' + pct + '%"></span></div></header>';
    var dots = '<div class="steps">' + steps.map(function (t, i) {
      return '<span class="' + (i === sb.step ? "on" : (i < sb.step ? "done" : "")) + '"></span>';
    }).join("") + "</div>";
    var tags = '<div class="tags">' + (v.estrela ? '<span class="tag">⭐ principal</span>' : "") +
      (v.novo ? '<span class="tag">🆕 novo</span>' : "") + (v.again ? '<span class="tag plain">de novo</span>' : "") +
      '<span class="tag plain">' + esc(v.origem) + "</span></div>";
    var showText = sb.step === 1 || sb.peek;
    var text = showText ? '<p class="sentence">' + esc(c.frase) + "</p>" +
      (c.porque ? '<p class="hint">💡 ' + rich(c.porque) + "</p>" : "")
      : '<p class="sentence hidden" aria-label="texto escondido">· · ·</p>' +
        (sb.step === 2 ? '<button class="link soft peek" data-act="sb-peek">Mostrar o texto</button>' : "");
    var how = [
      "Ouça 1–2×. Depois conte até 3 e repita de memória, em voz alta.",
      "Fale junto com o áudio, 2–3×: mesmo ritmo, mesma melodia.",
      "Fale junto sem ler. Depois grave-se sem o áudio: o app toca o tutor e logo você (A/B). Compare a melodia e o ritmo."
    ][sb.step];
    var playing = sb.playing === "tutor";
    var ctl = '<div class="player">' +
      '<button class="play" data-act="sb-play"' + (sb.url ? "" : " disabled") + ' aria-label="' + (playing ? "Parar" : "Ouvir") + '">' +
      (playing ? "&#9632;&#xFE0E;" : "&#9654;&#xFE0E;") + "</button>" +
      '<div class="toggles">' +
      '<button class="chip' + (sb.speed < 1 ? " on" : "") + '" data-act="sb-speed">' + (sb.speed < 1 ? "0,75×" : "1×") + "</button>" +
      (sb.step > 0 ? '<button class="chip' + (sb.loop ? " on" : "") + '" data-act="sb-loop">🔁 repetir</button>' : "") +
      "</div></div>";
    var recBox = "";
    if (sb.step === 2) {
      recBox = '<div class="rec">' + (sb.recording
        ? '<button class="chip rec-on" data-act="sb-rec">● Gravando… toque para parar</button>'
        : '<button class="chip" data-act="sb-rec">🎙 ' + (sb.recUrl ? "Gravar de novo" : "Gravar-me") + "</button>" +
          (sb.recUrl ? '<button class="chip' + (sb.ab ? " on" : "") + '" data-act="sb-ab">&#9654;&#xFE0E; tutor → eu</button>' +
            '<button class="chip' + (sb.playing === "mine" && !sb.ab ? " on" : "") + '" data-act="sb-mine">&#9654;&#xFE0E; só eu</button>' : "")) +
        "</div>";
    }
    var body = '<div class="kind">' + (sb.step + 1) + " · " + steps[sb.step] + "</div>" + dots + tags + text + ctl + recBox +
      (sb.msg ? '<p class="msg err">' + esc(sb.msg) + "</p>" : "");
    var foot;
    if (sb.step < 2) {
      foot = '<footer><button class="primary" data-act="sb-next">' + (sb.step === 0 ? "Ver o texto" : "Agora sem o texto") +
        "</button></footer>";
    } else {
      foot = '<footer><p class="ask">Como saiu sem o texto?</p><div class="rate">' +
        '<button data-act="rate" data-r="1"><span class="n">1</span><span class="w">travei</span></button>' +
        '<button class="mid" data-act="rate" data-r="2"><span class="n">2</span><span class="w">quase</span></button>' +
        '<button class="good" data-act="rate" data-r="3"><span class="n">3</span><span class="w">natural</span></button></div></footer>';
    }
    render(head + '<section class="stage"><article class="card sombra">' + body + "</article>" +
      '<p class="whisper">' + how + "</p></section>" + foot, "session");
  }
  function sombraAct(act) {
    var sb = st.sb;
    if (!sb || st.screen !== "sombra") return;
    if (act === "sb-play") { if (sb.playing === "tutor") { stopAudio(); renderSombra(); } else play("tutor"); }
    else if (act === "sb-speed") {
      sb.speed = sb.speed < 1 ? 1 : 0.75;
      if (sb.playing === "tutor" && !sb.ab) player.playbackRate = sb.speed;   // A/B stays at 1×, your take too
      renderSombra();
    }
    else if (act === "sb-loop") {
      sb.loop = !sb.loop;
      if (!sb.loop && loopTimer) { clearTimeout(loopTimer); loopTimer = null; if (sb.playing === "tutor" && player.paused) sb.playing = ""; }
      renderSombra();
    }
    else if (act === "sb-peek") { sb.peek = true; renderSombra(); }
    else if (act === "sb-rec") { if (sb.recording) stopRec(false); else startRec(); }
    else if (act === "sb-mine") { if (sb.playing === "mine" && !sb.ab) { stopAudio(); renderSombra(); } else play("mine"); }
    else if (act === "sb-ab") { if (sb.ab) { stopAudio(); renderSombra(); } else playAB(); }
    else if (act === "sb-next") {
      sb.step = Math.min(2, sb.step + 1); sb.peek = false;
      if (sb.step === 1) play("tutor"); else { stopAudio(); renderSombra(); }
    }
  }
  function sombraKey(ev) {                // laptop: space = play/stop, enter = next step, 1/2/3 = rate, q = stop
    var k = ev.key.toLowerCase(), sb = st.sb;
    if (!sb) return;
    if (k === " ") { ev.preventDefault(); sombraAct("sb-play"); }
    else if (k === "enter" && sb.step < 2) { ev.preventDefault(); sombraAct("sb-next"); }
    else if (sb.step === 2 && (k === "1" || k === "2" || k === "3")) rate(k);
    else if (k === "q" || k === "escape") finish();
  }

  /* ---------- Fala 4/3/2 ----------
     The same topic three times with less time (Nation 1989): 4/3/2 builds fluency; 3/3/3 (same time) adds a little
     accuracy (Thai & Boers 2016); 2/1½/1 for short days. Round 3 has a crutch-word rule. Each round can be recorded;
     rounds 1 and 3 go to the laptop ("analisa a fala"). Phases: tema → rodada → pausa → … → contar → fim. */
  var MODOS = { "4/3/2": [240, 180, 120], "3/3/3": [180, 180, 180], "2/1½/1": [120, 90, 60] };
  var REGRAS = [
    "Fale sem parar. Não precisa ser perfeito.",
    "A mesma história, mais solta. Use as estruturas-alvo.",
    "Zero <b>né</b> (diga <i>sabe?</i>, <i>viu?</i> ou faça uma pausa) e <b>acho que</b> no máximo 1×."
  ];
  var falaTick = null, wake = null, actx = null;
  function falaStore() { try { return JSON.parse(localStorage.getItem("treino.fala")) || {}; } catch (e) { return {}; } }
  function falaSave(v) { localStorage.setItem("treino.fala", JSON.stringify(v)); }
  function mmss(sec) { sec = Math.max(0, Math.round(sec)); return Math.floor(sec / 60) + ":" + (sec % 60 < 10 ? "0" : "") + (sec % 60); }
  function temas() { return (st.decks.fala && st.decks.fala.temas) || []; }
  // the topic done longest ago (never done first), skipping `not`
  function sugerirTema(not) {
    var feitos = falaStore().feitos || {};
    var ts = temas().filter(function (t) { return t.id !== not; });
    ts.sort(function (a, b) { return (feitos[a.id] || "").localeCompare(feitos[b.id] || ""); });
    return ts[0] || temas()[0] || null;
  }
  function falaStart() {
    var fs = falaStore();
    st.fala = { fase: "tema", tema: sugerirTema(null), modo: fs.modo === "4/3/2" ? "3/3/3" : "4/3/2", gravar: fs.gravar !== false,
      r: 0, t0: 0, takes: [], segundos: [], tally: { ne: 0, acho: 0, muito: 0, tipo: 0 }, enviar: true, msg: "",
      rec: null, upload: "" };
    renderFala();
  }
  function beep() {
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      var o = actx.createOscillator(), g = actx.createGain();
      o.frequency.value = 880; g.gain.value = 0.15;
      o.connect(g); g.connect(actx.destination);
      o.start(); o.stop(actx.currentTime + 0.35);
    } catch (e) { /* no sound: the screen still says it */ }
  }
  function falaRec(on) {                 // start or stop the recorder for the current round
    var f = st.fala;
    if (!on) {
      if (f.rec) { try { f.rec.mr.stop(); } catch (e) { micStop(f.rec.stream); } }
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
      f.gravar = false; f.msg = "Gravar não funciona neste navegador: só o cronômetro."; return;
    }
    var r = f.r;
    micStart().then(function (stream) {
      if (st.fala !== f || f.fase !== "rodada" || f.r !== r) { micStop(stream); return; }
      var made, mr, type, chunks = [];
      try { made = newRecorder(stream); mr = made.mr; type = made.type; } catch (err) {
        micStop(stream); f.gravar = false; f.msg = "Gravar falhou" + micErr(err) + ": esta rodada vai só com o cronômetro.";
        renderFala(); return;
      }
      f.rec = { mr: mr, stream: stream };
      mr.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
      mr.onstop = function () {
        micStop(stream);
        var mime = mr.mimeType || type || "audio/mp4";
        if (chunks.length) f.takes[r] = { blob: new Blob(chunks, { type: mime }), ext: /webm/.test(mime) ? "webm" : "m4a" };
        if (f.rec && f.rec.mr === mr) f.rec = null;
        if (st.screen === "fala") renderFala();
      };
      try { mr.start(1000); } catch (err) {
        f.rec = null; micStop(stream); f.gravar = false;
        f.msg = "Gravar falhou" + micErr(err) + ": esta rodada vai só com o cronômetro."; renderFala(); return;
      }
      renderFala();
    }, function (err) {
      f.gravar = false; f.msg = "Sem acesso ao microfone" + micErr(err) + ": esta rodada vai só com o cronômetro.";
      renderFala();
    });
  }
  function falaRodada() {                // start round f.r
    var f = st.fala;
    f.fase = "rodada"; f.t0 = Date.now(); f.msg = "";
    stopAudio();
    try { if (navigator.wakeLock) navigator.wakeLock.request("screen").then(function (w) { wake = w; }, function () {}); } catch (e) { /* ok */ }
    if (f.gravar) falaRec(true);
    renderFala();
    clearInterval(falaTick);
    falaTick = setInterval(function () {
      var left = MODOS[f.modo][f.r] - (Date.now() - f.t0) / 1000, el = document.getElementById("clock");
      if (el) el.textContent = mmss(left);
      if (left <= 0) { beep(); falaFimRodada(); }
    }, 250);
  }
  function falaFimRodada() {
    var f = st.fala;
    clearInterval(falaTick); falaTick = null;
    if (wake) { try { wake.release(); } catch (e) { /* ok */ } wake = null; }
    f.segundos[f.r] = Math.min(MODOS[f.modo][f.r], Math.round((Date.now() - f.t0) / 1000));
    falaRec(false);
    if (f.r < 2) { f.fase = "pausa"; f.r++; }
    else f.fase = f.gravar ? "contar" : "fim";
    renderFala();
  }
  function falaPlay(r) {                 // play back round r (0-based)
    var t = st.fala.takes[r];
    if (!t) return;
    stopAudio();
    if (mine.src) URL.revokeObjectURL(mine.src);
    mine.src = URL.createObjectURL(t.blob);
    mine.playbackRate = 1;
    mine.play().catch(function () {});
  }
  function falaGuardar() {
    var f = st.fala, fs = falaStore();
    fs.modo = f.modo; fs.gravar = f.gravar;
    fs.feitos = fs.feitos || {}; fs.feitos[f.tema.id] = L.localNow();
    fs.ultima = L.localToday();
    falaSave(fs);
    var meta = { quando: L.localNow(), tema: f.tema.tema, tema_id: f.tema.id, modo: f.modo,
      rodadas: f.segundos.map(function (s, i) { return { n: i + 1, segundos: s, gravada: !!f.takes[i] }; }),
      muletas: f.gravar ? f.tally : null, dispositivo: "iphone" };
    var takes = f.enviar ? [0, 2].filter(function (i) { return f.takes[i]; }) : [];
    f.upload = "guardando";
    renderFala();
    Promise.all(takes.map(function (i) { return f.takes[i].blob.arrayBuffer(); })).then(function (bufs) {
      return S.falaGuardar({ id: L.uuid(), meta: meta,
        takes: takes.map(function (i, j) { return { r: i + 1, ext: f.takes[i].ext, bytes: bufs[j] }; }) });
    }).then(function () {
      f.upload = "enviando"; renderFala();
      return S.enviarFalas();
    }).then(function () { f.upload = "ok"; }, function (e) {
      f.upload = "falhou"; f.msg = (e && e.message ? e.message : "Falhou.") + " A fala fica guardada e vai na próxima sincronização.";
    }).then(function () {
      return S.falasPendentes().then(function (k) { st.falaPend = k.length; });
    }).then(function () { if (st.screen === "fala") renderFala(); });
  }
  function falaSair() {
    var f = st.fala;
    clearInterval(falaTick); falaTick = null;
    if (f) falaRec(false);
    if (wake) { try { wake.release(); } catch (e) { /* ok */ } wake = null; }
    stopAudio();
    st.fala = null;
    renderHome();
  }

  function renderFala() {
    st.screen = "fala";
    var f = st.fala, t = f.tema, secs = MODOS[f.modo];
    var bar = '<div class="bar"><button class="quiet" data-act="fl-sair">' + (f.fase === "fim" && f.upload ? "Fechar" : "Parar") + "</button>" +
      '<span class="count">' + (f.fase === "tema" || f.fase === "fim" ? "" : "Rodada " + Math.min(3, f.r + 1) + " / 3") + "</span>" +
      '<span class="quiet right">Fala ' + esc(f.modo) + "</span></div>";
    var guia = t ? '<p class="fala-tema">' + esc(t.tema) + "</p>" +
      (t.perguntas.length ? '<ul class="fala-q">' + t.perguntas.map(function (q) { return "<li>" + esc(q) + "</li>"; }).join("") + "</ul>" : "") +
      (t.alvos ? '<p class="hint">🎯 ' + rich(t.alvos) + "</p>" : "") : "";
    var body = "", foot = "";
    if (f.fase === "tema") {
      body = '<article class="card"><div class="kind">🎙️ Um tema, três rodadas</div>' + guia +
        '<div class="toggles fala-modos">' + Object.keys(MODOS).map(function (m) {
          return '<button class="chip' + (m === f.modo ? " on" : "") + '" data-act="fl-modo" data-m="' + m + '">' + m + "</button>";
        }).join("") + "</div>" +
        '<div class="toggles" style="margin-top:10px"><button class="chip' + (temas().length > 1 ? "" : " hidden") + '" data-act="fl-outro">↻ Outro tema</button>' +
        '<button class="chip' + (f.gravar ? " on" : "") + '" data-act="fl-gravar">🎙 ' + (f.gravar ? "Gravando as rodadas" : "Sem gravar") + "</button></div>" +
        "</article>" +
        '<p class="whisper">' + (f.modo === "3/3/3" ? "Mesmo tempo nas três: mais calma para acertar." :
          f.modo === "4/3/2" ? "Cada rodada é mais curta: diga o mesmo, mais rápido." : "Versão curta, para dias corridos.") + "</p>";
      foot = '<footer><button class="primary" data-act="fl-comecar"' + (t ? "" : " disabled") + ">Começar (" + mmss(secs[0]) + ")</button></footer>";
    } else if (f.fase === "rodada") {
      body = '<article class="card fala-run"><div class="kind">' + (f.r === 2 ? "🚫 " : "🗣️ ") + REGRAS[f.r] + "</div>" +
        '<div class="clock" id="clock">' + mmss(secs[f.r] - (Date.now() - f.t0) / 1000) + "</div>" +
        (f.gravar ? '<p class="recdot' + (f.rec ? " on" : "") + '">' + (f.rec ? "● gravando" : "… ligando o microfone") + "</p>" : "") +
        guia + "</article>";
      foot = '<footer><button class="secondary" data-act="fl-terminar">Terminar a rodada</button></footer>';
    } else if (f.fase === "pausa") {
      var feito = f.r - 1;
      body = '<article class="card"><div class="kind">✅ Rodada ' + f.r + " feita · " + mmss(f.segundos[feito]) + "</div>" +
        '<p class="fala-next">Agora: <b>' + mmss(secs[f.r]) + "</b>. " + REGRAS[f.r] + "</p>" +
        (f.takes[feito] ? '<div class="toggles" style="margin-top:16px"><button class="chip" data-act="fl-ouvir" data-r="' + feito + '">▶&#xFE0E; Ouvir a rodada ' + f.r + "</button></div>" : "") +
        guia + "</article>" +
        '<p class="whisper">Respire. Conte a mesma coisa de novo, não uma história nova.</p>';
      foot = '<footer><button class="primary" data-act="fl-proxima">Começar a rodada ' + (f.r + 1) + " (" + mmss(secs[f.r]) + ")</button></footer>";
    } else if (f.fase === "contar") {
      var lab = { ne: "né", acho: "acho que", muito: "muito", tipo: "tipo" };
      body = '<article class="card"><div class="kind">🔎 Conte as muletas da rodada 3</div>' +
        '<p class="fala-next">Ouça a rodada 3 e toque a cada vez que ouvir uma delas.</p>' +
        (f.takes[2] ? '<div class="toggles" style="margin-top:14px"><button class="chip" data-act="fl-ouvir" data-r="2">▶&#xFE0E; Ouvir a rodada 3</button></div>'
          : '<p class="msg">' + (f.rec ? "Terminando a gravação…" : "A rodada 3 não foi gravada: conte de memória.") + "</p>") +
        '<div class="tally">' + Object.keys(lab).map(function (k) {
          return '<button data-act="fl-conta" data-k="' + k + '"><span class="n">' + f.tally[k] + '</span><span class="w">' + lab[k] + "</span></button>";
        }).join("") + "</div>" +
        '<button class="link soft" data-act="fl-zerar">Zerar</button></article>';
      foot = '<footer><button class="primary" data-act="fl-fim">Pronto</button></footer>';
    } else {
      var n = f.takes.filter(Boolean).length, temGrav = f.takes[0] || f.takes[2];
      body = '<section class="end"><div class="eyebrow">Fala ' + esc(f.modo) + " · " + esc(t.tema) + "</div>" +
        "<h1>Boa! Três rodadas.</h1>" +
        '<div class="score">' + f.segundos.map(function (s, i) {
          return '<div class="' + (i === 0 ? "first" : "") + '"><div class="big">' + mmss(s) + '</div><div class="small">rodada ' + (i + 1) + "</div></div>";
        }).join("") + "</div>" +
        (f.gravar ? '<p class="left">Rodada 3: <b>' + f.tally.ne + "</b> né · <b>" + f.tally.acho + "</b> acho que · <b>" +
          f.tally.muito + "</b> muito · <b>" + f.tally.tipo + "</b> tipo</p>" : "") +
        (temGrav && !f.upload ? '<label class="check"><input type="checkbox" id="fl-enviar"' + (f.enviar ? " checked" : "") +
          "><span>Mandar as gravações 1 e 3 para o laptop (o Claude conta as muletas e os erros quando você pedir <i>analisa a fala</i>)</span></label>" : "") +
        (f.upload === "guardando" || f.upload === "enviando" ? '<p class="sent wait"><span class="ok">…</span>Enviando…</p>' : "") +
        (f.upload === "ok" ? '<p class="sent"><span class="ok">✓</span>' + (n ? "Fala enviada" : "Guardada") + "</p>" : "") +
        (f.msg ? '<p class="msg err">' + esc(f.msg) + "</p>" : "") + "</section>";
      foot = '<footer class="stack">' + (!f.upload ? '<button class="primary" data-act="fl-guardar">Guardar</button>'
        : '<button class="secondary" data-act="fl-sair">Voltar ao início</button>') + "</footer>";
    }
    render(bar + '<section class="stage">' + body + (f.msg && f.fase !== "fim" ? '<p class="msg err">' + esc(f.msg) + "</p>" : "") + "</section>" + foot,
      "session");
  }
  function falaAct(act, b) {
    var f = st.fala;
    if (!f) return;
    if (act === "fl-sair") {
      if (f.fase !== "tema" && f.fase !== "fim" && !confirm("Parar esta fala? As rodadas não são guardadas.")) return;
      if (f.fase === "fim" && !f.upload && !confirm("Sair sem guardar esta fala?")) return;
      falaSair();
    }
    else if (act === "fl-modo") { f.modo = b.getAttribute("data-m"); renderFala(); }
    else if (act === "fl-outro") { f.tema = sugerirTema(f.tema && f.tema.id); renderFala(); }
    else if (act === "fl-gravar") { f.gravar = !f.gravar; renderFala(); }
    else if (act === "fl-comecar" || act === "fl-proxima") { beep(); falaRodada(); }
    else if (act === "fl-terminar") falaFimRodada();
    else if (act === "fl-ouvir") falaPlay(+b.getAttribute("data-r"));
    else if (act === "fl-conta") { f.tally[b.getAttribute("data-k")]++; renderFala(); }
    else if (act === "fl-zerar") { f.tally = { ne: 0, acho: 0, muito: 0, tipo: 0 }; renderFala(); }
    else if (act === "fl-fim") { stopAudio(); f.fase = "fim"; renderFala(); }
    else if (act === "fl-guardar") {
      var cb = document.getElementById("fl-enviar");
      f.enviar = cb ? cb.checked : false;
      falaGuardar();
    }
  }

  /* ---------- Exercícios (weekly sheets) ----------
     The page is rendered once; typing, revealing answers and the stopwatch change the DOM in place, so the textarea
     keeps its focus and the page keeps its scroll position. Answers autosave on this device and go to the laptop
     with "Enviar respostas" (and with every sync); telemovel.py writes them under the ✍️ in the sheet. */
  var exSaveT = null, swatch = { t0: 0, acc: 0, run: false, timer: null, bloco: null };
  function folhas() { return (st.decks.exercicios && st.decks.exercicios.folhas) || []; }
  function slotTexto(p) { return p.prefixo ? p.prefixo + "\n" + p.resposta : p.resposta; }
  function exAbrir(i) {
    var f = folhas()[i];
    if (!f) return;
    S.exLimpar(f).then(function (loc) {
      st.ex = { i: i, folha: f, loc: loc, msg: "", rec: null, take: null, recBloco: null };
      renderEx();
    });
  }
  function exContagem(f, loc) {
    var total = 0, feitas = 0;
    f.blocos.forEach(function (b) {
      b.partes.forEach(function (p) {
        if (p.tipo !== "slot") return;
        total++;
        var txt = loc && loc[p.id] ? loc[p.id].texto : slotTexto(p);
        var limpo = String(txt || "").replace(p.prefixo || "", "").replace(/^\s*\d+\.\s*$/gm, "").trim();
        if (limpo || p.correcao) feitas++;
      });
    });
    return { total: total, feitas: feitas };
  }
  function renderExLista() {
    st.screen = "exlista";
    var fs = folhas();
    render('<div class="bar"><button class="quiet" data-act="home">Voltar</button><span class="quiet right">Exercícios</span></div>' +
      '<div class="hello" style="margin-top:20px"><div class="eyebrow">Folhas da semana</div><h1>Exercícios</h1></div>' +
      '<nav class="decks">' + fs.map(function (f, i) {
        var corr = f.blocos.some(function (b) { return b.partes.some(function (p) { return p.correcao; }); });
        return '<button class="deck small" data-act="ex-abrir" data-i="' + i + '"><div class="name">' + esc(f.titulo.replace(/^📝\s*Exercícios\s*·\s*/, "")) +
          '</div><div class="meta">' + f.blocos.length + " blocos" + (corr ? " · ✅ corrigida" : "") + (i === 0 ? " · <b>a mais nova</b>" : "") +
          '</div><span class="go" aria-hidden="true">&rsaquo;</span></button>';
      }).join("") + "</nav>");
  }
  function renderEx() {
    st.screen = "ex";
    var e = st.ex, f = e.folha;
    var html = '<div class="bar sticky"><button class="quiet" data-act="ex-voltar">Voltar</button>' +
      '<span class="count" id="ex-count"></span><span class="quiet right">Exercícios</span></div>' +
      '<article class="sheet"><h1 class="sheet-t">' + esc(f.titulo.replace(/^📝\s*/, "")) + "</h1>" +
      (f.intro ? '<details class="md-det intro"><summary>Como fazer</summary>' + Md.render(f.intro) + "</details>" : "");
    f.blocos.forEach(function (b) {
      html += '<section class="bloco" id="' + b.id + '"><h2>' + Md.inline(b.titulo) + "</h2>";
      if (b.oral) {
        html += '<div class="sw" data-b="' + b.id + '"><span class="sw-t" id="sw-' + b.id + '">0,0 s</span>' +
          '<button class="chip" data-act="sw-go" data-b="' + b.id + '">▶&#xFE0E; Cronômetro</button>' +
          '<button class="chip" data-act="sw-zero" data-b="' + b.id + '">Zerar</button></div>';
      }
      if (b.gravar) {
        html += '<div class="sw rec-row" id="rec-' + b.id + '"></div>';
      }
      b.partes.forEach(function (p) {
        if (p.tipo === "md") html += '<div class="md">' + Md.render(p.md) + "</div>";
        else if (p.tipo === "respostas") {
          html += '<div class="resp"><button class="link" data-act="ex-ver" data-id="' + b.id + '">👀 ' + esc(p.resumo || "Respostas") +
            '</button><div class="md resp-md" hidden>' + Md.render(p.md) + "</div></div>";
        } else {
          var loc = e.loc[p.id], val = loc ? loc.texto : slotTexto(p);
          if (p.correcao) {
            html += '<div class="slot done"><div class="slot-l">✍️ A sua resposta</div><div class="md">' + Md.render(slotTexto(p) || "—") + "</div>" +
              '<div class="md">' + Md.render(p.correcao) + "</div></div>";
          } else {
            html += '<div class="slot"><div class="slot-l">✍️ A sua resposta' + (loc && !loc.enviado ? ' <span class="pend">· por enviar</span>' : "") + "</div>" +
              '<textarea data-slot="' + p.id + '" rows="' + Math.max(2, String(val || "").split("\n").length + 1) +
              '" autocapitalize="sentences" spellcheck="false">' + esc(val || "") + "</textarea></div>";
          }
        }
      });
      html += "</section>";
    });
    if (f.fim) html += '<section class="bloco">' + Md.render(f.fim) + "</section>";
    html += "</article>";
    render(html + '<footer class="stack ex-foot"><p class="msg" id="ex-msg"></p>' +
      '<button class="primary" data-act="ex-enviar" id="ex-enviar">Enviar respostas</button></footer>', "sheetmode");
    f.blocos.forEach(function (b) { if (b.gravar) exRecRender(b.id); });
    exStatus();
    if (swatch.run && swatch.bloco) swRender();
  }
  function exStatus() {
    var e = st.ex;
    if (!e || st.screen !== "ex") return;
    var c = exContagem(e.folha, e.loc), pend = Object.keys(e.loc).filter(function (id) { return !e.loc[id].enviado; }).length;
    var cnt = document.getElementById("ex-count"), b = document.getElementById("ex-enviar"), m = document.getElementById("ex-msg");
    if (cnt) cnt.textContent = c.feitas + " / " + c.total;
    if (b) { b.disabled = !pend || st.busy; b.textContent = pend ? "Enviar respostas (" + pend + ")" : "Tudo enviado ✓"; }
    if (m) { m.textContent = e.msg || ""; m.className = "msg" + (e.err ? " err" : ""); }
  }
  function exInput(ta) {
    var e = st.ex, id = ta.getAttribute("data-slot"), p = null;
    e.folha.blocos.forEach(function (b) { b.partes.forEach(function (x) { if (x.id === id) p = x; }); });
    if (!p) return;
    var prev = e.loc[id];
    e.loc[id] = { texto: ta.value, base: prev ? prev.base : slotTexto(p), enviado: false };
    ta.rows = Math.max(2, ta.value.split("\n").length + 1);
    var lab = ta.parentNode.querySelector(".slot-l");
    if (lab && !lab.querySelector(".pend")) lab.insertAdjacentHTML("beforeend", ' <span class="pend">· por enviar</span>');
    e.msg = ""; e.err = false;
    exStatus();
    clearTimeout(exSaveT);
    var arq = e.folha.arquivo, snap = e.loc;
    exSaveT = setTimeout(function () { S.exPut(arq, snap); }, 400);
  }
  function exEnviar() {
    var e = st.ex;
    clearTimeout(exSaveT);
    e.msg = "Enviando…"; e.err = false; st.busy = true; exStatus();
    S.exPut(e.folha.arquivo, e.loc).then(function () { return S.enviarExercicios(); }).then(function (n) {
      return S.exGet(e.folha.arquivo).then(function (loc) {
        Object.keys(loc).forEach(function (id) { if (e.loc[id] && e.loc[id].texto === loc[id].texto) e.loc[id].enviado = loc[id].enviado; });
        e.msg = n ? "✓ Enviado. No laptop, depois do telemovel.py, peça \"corrige os exercícios\"." : "Nada para enviar.";
      });
    }, function (err) {
      e.msg = (err && err.message ? err.message : "Falhou.") + " As respostas ficam guardadas neste iPhone."; e.err = true;
    }).then(function () {
      st.busy = false;
      document.querySelectorAll(".slot .pend").forEach(function (el) {
        var id = el.closest(".slot").querySelector("textarea");
        if (id && e.loc[id.getAttribute("data-slot")] && e.loc[id.getAttribute("data-slot")].enviado) el.remove();
      });
      exStatus();
    });
  }
  // stopwatch (one at a time) for the oral blocks
  function swRender() {
    var el = document.getElementById("sw-" + swatch.bloco);
    if (!el) return;
    var s = (swatch.acc + (swatch.run ? Date.now() - swatch.t0 : 0)) / 1000;
    el.textContent = s.toFixed(1).replace(".", ",") + " s";
    var btn = document.querySelector('[data-act="sw-go"][data-b="' + swatch.bloco + '"]');
    if (btn) { btn.innerHTML = swatch.run ? "■&#xFE0E; Parar" : "▶&#xFE0E; Continuar"; btn.classList.toggle("on", swatch.run); }
  }
  function swGo(b) {
    if (swatch.bloco !== b) { swZero(swatch.bloco); swatch.bloco = b; swatch.acc = 0; }
    if (swatch.run) { swatch.acc += Date.now() - swatch.t0; swatch.run = false; clearInterval(swatch.timer); }
    else { swatch.t0 = Date.now(); swatch.run = true; swatch.timer = setInterval(swRender, 100); }
    swRender();
  }
  function swZero(b) {
    if (!b) return;
    if (swatch.bloco === b) { clearInterval(swatch.timer); swatch.run = false; swatch.acc = 0; }
    var el = document.getElementById("sw-" + b), btn = document.querySelector('[data-act="sw-go"][data-b="' + b + '"]');
    if (el) el.textContent = "0,0 s";
    if (btn) { btn.innerHTML = "▶&#xFE0E; Cronômetro"; btn.classList.remove("on"); }
  }
  // recorder for the recorded-monologue block: the take goes to the laptop as a reconto
  function exRecRender(b) {
    var e = st.ex, el = document.getElementById("rec-" + b);
    if (!el) return;
    var mineB = e.recBloco === b;
    el.innerHTML = mineB && e.rec
      ? '<button class="chip rec-on" data-act="exr-stop" data-b="' + b + '">● Gravando… toque para parar</button>'
      : '<button class="chip" data-act="exr-start" data-b="' + b + '">🎙 ' + (mineB && e.take ? "Gravar de novo" : "Gravar") + "</button>" +
        (mineB && e.take ? '<button class="chip" data-act="exr-ouvir" data-b="' + b + '">▶&#xFE0E; Ouvir</button>' +
          '<button class="chip on" data-act="exr-enviar" data-b="' + b + '">Mandar como reconto</button>' : "") +
        (mineB && e.recMsg ? '<span class="rec-msg">' + esc(e.recMsg) + "</span>" : "");
  }
  function exRecStart(b) {
    var e = st.ex;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
      e.recBloco = b; e.recMsg = "Gravar não funciona neste navegador."; exRecRender(b); return;
    }
    if (e.starting || e.rec) return;    // already opening the microphone, or another block is recording
    stopAudio();
    e.starting = true;
    micStart().then(function (stream) {
      e.starting = false;
      if (st.ex !== e || e.rec) { micStop(stream); return; }   // left the sheet meanwhile
      var made, mr, type, chunks = [];
      try { made = newRecorder(stream); mr = made.mr; type = made.type; } catch (err) {
        micStop(stream); e.recBloco = b; e.recMsg = "Gravar falhou" + micErr(err) + "."; exRecRender(b); return;
      }
      e.rec = { mr: mr, stream: stream }; e.recBloco = b; e.recMsg = ""; e.t0 = Date.now();
      mr.ondataavailable = function (ev) { if (ev.data && ev.data.size) chunks.push(ev.data); };
      mr.onstop = function () {
        micStop(stream);
        var mime = mr.mimeType || type || "audio/mp4";
        e.take = chunks.length ? { blob: new Blob(chunks, { type: mime }), ext: /webm/.test(mime) ? "webm" : "m4a",
          secs: Math.round((Date.now() - e.t0) / 1000) } : null;
        e.rec = null;
        exRecRender(b);
      };
      try { mr.start(1000); } catch (err) {
        e.rec = null; micStop(stream); e.recMsg = "Gravar falhou" + micErr(err) + "."; exRecRender(b); return;
      }
      exRecRender(b);
    }, function (err) { e.starting = false; e.recBloco = b; e.recMsg = "Sem acesso ao microfone" + micErr(err) + "."; exRecRender(b); });
  }
  function exRecEnviar(b) {
    var e = st.ex, bloco = e.folha.blocos.filter(function (x) { return x.id === b; })[0];
    if (!e.take) return;
    e.recMsg = "Enviando…"; exRecRender(b);
    var take = e.take;
    take.blob.arrayBuffer().then(function (buf) {
      return S.falaGuardar({ id: L.uuid(), meta: { quando: L.localNow(), tipo: "reconto", modo: "reconto",
        tema: e.folha.titulo + " · " + (bloco ? bloco.titulo : ""), rodadas: [{ n: 1, segundos: take.secs, gravada: true }],
        dispositivo: "iphone" }, takes: [{ r: 1, ext: take.ext, bytes: buf }] });
    }).then(function () { return S.enviarFalas(); }).then(function () {
      e.take = null; e.recMsg = "✓ Enviado: no laptop vira reconto_" + L.localToday() + " (peça \"analisa o reconto\").";
    }, function (err) {
      e.take = null; e.recMsg = (err && err.message ? err.message : "Falhou.") + " Fica guardado e vai na próxima sincronização.";
    }).then(function () {
      return S.falasPendentes().then(function (k) { st.falaPend = k.length; });
    }).then(function () { exRecRender(b); });
  }
  function exSair() {
    var e = st.ex;
    clearTimeout(exSaveT);
    clearInterval(swatch.timer); swatch.run = false; swatch.bloco = null; swatch.acc = 0;
    if (e && e.rec) { try { e.rec.mr.stop(); } catch (x) { micStop(e.rec.stream); } }
    stopAudio();
    var save = e ? S.exPut(e.folha.arquivo, e.loc) : Promise.resolve();
    st.ex = null;
    save.then(function () { return S.exPendentes(); }).then(function (n) { st.exPend = n; renderExLista(); });
  }
  function exAct(act, b) {
    var e = st.ex;
    if (act === "ex-abrir") exAbrir(+b.getAttribute("data-i"));
    else if (!e) return;
    else if (act === "ex-voltar") exSair();
    else if (act === "ex-ver") {
      var md = b.parentNode.querySelector(".resp-md");
      md.hidden = !md.hidden;
      b.classList.toggle("soft", !md.hidden);
    }
    else if (act === "ex-enviar") exEnviar();
    else if (act === "sw-go") swGo(b.getAttribute("data-b"));
    else if (act === "sw-zero") swZero(b.getAttribute("data-b"));
    else if (act === "exr-start") exRecStart(b.getAttribute("data-b"));
    else if (act === "exr-stop") { if (e.rec) { try { e.rec.mr.stop(); } catch (x) { micStop(e.rec.stream); e.rec = null; exRecRender(b.getAttribute("data-b")); } } }
    else if (act === "exr-ouvir") {
      if (!e.take) return;
      stopAudio();
      if (mine.src) URL.revokeObjectURL(mine.src);
      mine.src = URL.createObjectURL(e.take.blob); mine.play().catch(function () {});
    }
    else if (act === "exr-enviar") exRecEnviar(b.getAttribute("data-b"));
  }

  /* ---------- Semana (read-only) ---------- */
  function renderSemana() {
    st.screen = "semana";
    var s = st.decks.semana || { partes: [] };
    var html = '<div class="bar sticky"><button class="quiet" data-act="home">Voltar</button><span class="quiet right">Semana</span></div>' +
      '<article class="sheet"><div class="eyebrow" style="margin-top:14px">Nota da semana</div><h1 class="sheet-t">' + esc(s.semana || "") + "</h1>";
    (s.partes || []).forEach(function (p, i) {
      html += '<details class="md-det part"' + (i < 2 ? " open" : "") + "><summary>" + esc(p.titulo) + "</summary>" + Md.render(p.md) + "</details>";
    });
    if (s.plano) html += '<details class="md-det part"><summary>📅 Plano semanal</summary>' + Md.render(s.plano) + "</details>";
    render(html + "</article>", "sheetmode");
  }

  /* ---------- actions ---------- */
  function start(deck) {
    if (!st.decks.erros || !st.decks.vocab) return;
    var s = new L.Session(deck, st.cards[deck], opts(deck));
    if (s.done()) { renderHome(); return; }
    st.session = s; st.flipped = false;
    if (deck === "sombra") sombraEnter(); else renderCard();
  }
  function rate(r) {
    var s = st.session;
    if (!s || !(st.flipped || (s.deck === "sombra" && st.sb && st.sb.step === 2))) return;
    var ev = s.answer(r, L.localNow());
    if (!ev) return;
    // each answer is its own link: one failed IndexedDB write must not block the later ones
    st.saving = st.saving.catch(function () {}).then(function () {
      return S.addEvento(ev).catch(function () { return S.addEvento(ev); });  // one retry
    }).catch(function (e) {
      alert("⚠ Não consegui guardar uma resposta neste aparelho (" + (e && e.message || e) +
        "). As próximas respostas continuam a ser guardadas.");
    });
    st.pend++;
    st.flipped = false;
    if (s.done()) finish(); else if (s.deck === "sombra") sombraEnter(); else renderCard();
  }
  function finish() {
    var s = st.session;
    st.session = null;
    sombraReset(null);
    if (!s.events.length) { renderHome(); return; }
    function left() {
      return s.deck === "sombra" ? st.cards.sombra.filter(function (c) { return c.estado === "novo"; }).length
        : L.freshLeft(st.cards.vocab);
    }
    st.end = { deck: s.deck, tally: s.tally(), upload: "enviando", erro: "",
      weak: L.weakest(st.cards.erros, 3), left: left() };
    renderEnd();
    st.saving.then(refresh).then(function () {
      st.end.weak = L.weakest(st.cards.erros, 3);
      st.end.left = left();
      renderEnd();
      st.busy = true;
      return upload().then(function () { st.end.upload = "ok"; }, function (e) {
        st.end.upload = "falhou"; st.end.erro = e.message;
      });
    }).then(function () {
      st.busy = false;
      if (st.screen === "end") renderEnd();
    });
  }
  function saveSetup(form) {
    var old = S.conta() || {};
    var c = {
      owner: form.owner.value.trim(), repo: form.repo.value.trim() || "portugues-dados",
      token: form.token.value.trim() || old.token || ""
    };
    if (!c.owner || !c.token) { renderSetup("Preencha usuário e token.", "err"); return; }
    st.busy = true;
    renderSetup("Baixando os baralhos…");
    S.baixar(c).then(function (r) {
      S.setConta(c);
      st.busy = false; st.syncMsg = ""; st.syncErr = false;
      return refresh().then(function () {
        renderHome();
        return upload().catch(function () {});
      }).then(function () { if (st.screen === "home") renderHome(); });
    }, function (e) {
      st.busy = false;
      renderSetup(e.message || "Falhou.", "err");
    });
  }
  function saveSettings(form) {
    function v(id, dflt) {
      var x = parseInt(form[id].value, 10);
      return isNaN(x) ? dflt : Math.max(0, Math.min(200, x));
    }
    var d = S.AJUSTES;
    S.setAjustes({ nErros: v("nErros", d.nErros), nVocab: v("nVocab", d.nVocab), novas: v("novas", d.novas), antigas: v("antigas", d.antigas),
      nSombra: v("nSombra", d.nSombra), novasSombra: v("novasSombra", d.novasSombra) });
    renderSettings("Salvo.");
  }

  main.addEventListener("click", function (ev) {
    var b = ev.target.closest("[data-act]");
    if (!b || b.disabled) return;
    var act = b.getAttribute("data-act");
    if (act === "start") start(b.getAttribute("data-deck"));
    else if (act === "flip") { st.flipped = true; renderCard(); }
    else if (act === "rate") rate(b.getAttribute("data-r"));
    else if (act === "stop") finish();
    else if (act === "home") { st.end = null; renderHome(); }
    else if (act === "sync") syncAll(false);
    else if (act === "send") { st.syncMsg = ""; sendNow().then(function () { if (st.screen === "settings") renderSettings(); }); }
    else if (act === "settings") renderSettings();
    else if (act === "setup") renderSetup();
    else if (act.indexOf("sb-") === 0) sombraAct(act, b);
    else if (act === "fala") { if (st.decks.fala) falaStart(); }
    else if (act === "exlista") renderExLista();
    else if (act === "semana") renderSemana();
    else if (/^(ex|sw|exr)-/.test(act)) exAct(act, b);
    else if (act.indexOf("fl-") === 0) falaAct(act, b);
  });
  main.addEventListener("input", function (ev) {
    if (ev.target.matches && ev.target.matches("textarea[data-slot]") && st.ex) exInput(ev.target);
  });
  main.addEventListener("change", function (ev) {
    if (ev.target.id === "fl-enviar" && st.fala) st.fala.enviar = ev.target.checked;
  });
  main.addEventListener("submit", function (ev) {
    ev.preventDefault();
    if (ev.target.id === "setup") saveSetup(ev.target);
    else if (ev.target.id === "ajustes") saveSettings(ev.target);
  });
  document.addEventListener("keydown", function (ev) {   // keyboard, for a laptop browser
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (st.screen === "sombra") { sombraKey(ev); return; }
    if (st.screen !== "card") return;
    var k = ev.key.toLowerCase();
    if (!st.flipped && (k === " " || k === "enter")) { ev.preventDefault(); st.flipped = true; renderCard(); }
    else if (st.flipped && (k === "1" || k === "2" || k === "3" || (st.session.deck === "vocab" && (k === "k" || k === "d")))) rate(k);
    else if (k === "q" || k === "escape") finish();
  });
  document.addEventListener("visibilitychange", function () {  // back in the app: send what is waiting
    if (document.visibilityState === "hidden") {
      stopAudio();
      if (st.sb && st.sb.recording) stopRec();
      if (st.ex) { clearTimeout(exSaveT); S.exPut(st.ex.folha.arquivo, st.ex.loc); }   // never lose typed answers
    }
    if (document.visibilityState === "visible" && S.conta() && !st.session && !st.ex && !st.busy && st.pend) {
      sendNow();
    }
  });

  /* ---------- boot ---------- */
  S.apiFromUrl(location.search);
  if ("serviceWorker" in navigator && !params.has("nosw")) {
    navigator.serviceWorker.register("./sw.js").catch(function () {});
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
  refresh().then(function () {
    if (!S.conta()) { renderSetup(); return; }
    renderHome();
    return syncAll(true);               // on open: upload waiting answers, then fetch fresh decks
  }).catch(function (e) {
    render('<div class="hello"><div class="eyebrow">Erro</div><h1>Algo deu errado.</h1></div><p class="msg err">' + esc(e && e.message) + "</p>");
  });
})();
