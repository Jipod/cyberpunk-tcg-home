"use strict";
/* Simulatore offline Cyberpunk TCG (fan-made, non ufficiale).
   Regole core automatizzate + interprete di effetti + handler specifici
   per gli archetipi GGR/RRG e i principali archetipi meta.
   Gli effetti non automatizzati vengono segnalati e risolti a mano con
   gli strumenti manuali. Nessuna rete richiesta dopo la prima apertura. */
(function () {

var SIM_LS = "cyberpunk-tcg-sim-v1";
var CARDS = {};        // codice -> carta (catalogo app)
var META_ARCH = [];    // archetipi da meta.json
var S = null;          // stato partita (serializzabile)
var uiSel = null;      // selezione UI corrente
var uiDrawer = null;   // drawer partita: 'log' | 'tools' | null
var SIM_DECK_CHOICE = { you: null, bot: null }; // valori arch:i:vi / saved:id
var SIM_DECK_OPEN = { you: {}, bot: {} };       // gruppi accordion aperti nel setup
var botTimer = null;
/* Riproduzione visiva passo-passo delle mosse del bot.
   Ogni azione del bot emette un evento (banner + carta evidenziata);
   in browser il turno bot avanza un passo alla volta con pausa tra
   un'azione e l'altra, così nessuna mossa avviene di nascosto. */
var VIS = { events: [], queue: [], current: null, playing: false,
            paused: false, timer: null, capturing: false, logBuffer: [],
            reactionStage: null, skipping: false, statusTimer: null,
            portraitPaused: false };
/* v69: lo status è una riga temporanea, mai un banner permanente.
   Ogni nuovo evento sostituisce il precedente e scade da solo. */
function setVisCurrent(ev, ttl) {
  VIS.current = ev || null;
  if (VIS.statusTimer) { clearTimeout(VIS.statusTimer); VIS.statusTimer = null; }
  if (!ev || typeof document === "undefined") return ev;
  var ms = ttl || (ev.human ? 1900 : 2800);
  VIS.statusTimer = setTimeout(function () {
    VIS.statusTimer = null;
    if (VIS.current === ev) { VIS.current = null; renderSim(); }
  }, ms);
  return ev;
}
function clearVisCurrent() {
  if (VIS.statusTimer) { clearTimeout(VIS.statusTimer); VIS.statusTimer = null; }
  VIS.current = null;
}
var BOTSEQ = null;     // stato macchina a fasi del turno bot
/* Velocita bot fissa lenta/leggibile: nessun selettore in UI. */
function visSpeedName() { return "lenta"; }
function visDelay() { return 2000; }
function emitVis(kind, text, uidCard, targetUid, zone, human, extra) {
  var ev = { kind: kind, text: text, uid: uidCard || null,
             targetUid: targetUid || null, zone: zone || null, lines: [],
             human: !!human };
  if (extra) for (var k in extra) ev[k] = extra[k];
  VIS.events.push(ev);
  VIS.queue.push(ev);
  return ev;
}
function isBotSide(p) { return !!(S && S.players[p] && S.players[p].isBot); }
function whoVerb(p, botText, youText) { return isBotSide(p) ? botText : youText; }

/* ---------- RNG con seed (test riproducibili) ---------- */
function rngNext() {
  S.seed = (S.seed * 1103515245 + 12345) % 2147483648;
  return S.seed / 2147483648;
}
function rnd(n) { return Math.floor(rngNext() * n); }
function shuffle(a) {
  for (var i = a.length - 1; i > 0; i--) { var j = rnd(i + 1); var t = a[i]; a[i] = a[j]; a[j] = t; }
  return a;
}
function uid() { return "u" + (++S.uidc); }
function cardOf(inst) { return CARDS[inst.n]; }
function log(msg) {
  S.log.push(msg);
  if (VIS.capturing) VIS.logBuffer.push(msg);
  if (S.log.length > 300) S.log.splice(0, S.log.length - 300);
}
function pname(p) { return S.players[p].name; }
function opp(p) { return 1 - p; }
function streetCred(p) { return S.players[p].gigs.reduce(function (s, g) { return s + g.value; }, 0); }
function valuePairs(p) {
  var counts = {};
  S.players[p].gigs.forEach(function (g) { counts[g.value] = (counts[g.value] || 0) + 1; });
  return Object.keys(counts).filter(function (k) { return counts[k] >= 2; }).length;
}
function hasMinGig(p) {
  return S.players[p].gigs.some(function (g) { return g.value === 1; });
}
function hasKeyword(inst, kw) {
  if (kw === "Blocker" && inst.tempBlocker) return true;
  var c = cardOf(inst);
  if (kw === "Adrenaline" ? innateAdrenaline(c) :
      (c.keywords || []).indexOf(kw) >= 0) return true;
  return (inst.gear || []).some(function (g) {
    return (CARDS[S.cards[g].n].keywords || []).indexOf(kw) >= 0;
  });
}
function innateAdrenaline(card) {
  /* MS01-091 Valentino: Adrenaline nel catalogo viene dal testo
     "give another friendly Unit Adrenaline": non è una keyword propria. */
  return !!card && card.n !== "MS01-091" &&
    (card.keywords || []).indexOf("Adrenaline") >= 0;
}
function gearPower(inst) {
  return (inst.gear || []).reduce(function (s, g) {
    var p = CARDS[S.cards[g].n].power;
    return s + (p || 0);
  }, 0);
}
/* Potenza corrente di una Unit/Legend in campo.
   ctx: {attacking, vsLegend, fightingUnit}
   Include SEMPRE: potenza stampata + potenza di ogni Gear equipaggiata
   (Mantis Blades +2, Sandevistan +2, Overwatch +4, ecc.) + modificatori
   temporanei. I bonus condizionali valgono solo nelle loro condizioni:
   Saul/Saburo solo in attacco, Meredith solo contro una Legend,
   Royce Legend solo nel proprio turno, Synapse Burnout (fightBonus)
   solo mentre combatte contro Unit rivali — non per rubare Gig. */
function powerOf(p, inst, ctx) {
  ctx = ctx || {};
  var c = cardOf(inst);
  var pow = (c.power || 0) + gearPower(inst) + (inst.tempPow || 0);
  var pl = S.players[p];
  // Statici noti
  pl.field.forEach(function (f) {
    if (f.uid !== inst.uid && f.n === "MS01-089") pow += ctx.attacking ? 2 : 0; // Saul
  });
  if (ctx.attacking && /ARASAKA/i.test(c.traits || "")) {
    if (pl.legends.some(function (l) { return l.n === "SD02-013" && l.faceUp && !l.removed; })) pow += 1; // Saburo
  }
  if (inst.n === "MS01-014" && ctx.vsLegend) pow += 2; // Meredith
  if (inst.isLegend && inst.n === "MS01-004" && S.turn === p)
    pow += 2 * (inst.gear || []).length; // Royce Legend: solo nel proprio turno
  if (inst.fightBonus && ctx.fightingUnit) pow += inst.fightBonus;
  return Math.max(0, pow);
}
/* Scomposizione per il badge: totale, base stampata, bonus Gear/altri. */
function powerBreakdown(p, inst, ctx) {
  var c = cardOf(inst);
  var base = c.power || 0;
  var gear = gearPower(inst);
  var total = powerOf(p, inst, ctx);
  return { total: total, base: base, gear: gear, other: total - base - gear };
}
/* Regola pagamento: Eddies ready + Legends ready in Legends area.
   Legend coperta paga sempre; Legend scoperta paga solo con tag Sell.
   La Legend che fa Go Solo PUÒ pagare se stessa (V Streetkid ha Sell):
   entra ready come Unit, come da testo Go Solo e motore PunkSim. */
function legendSpendable(l) {
  if (!l || l.spent || l.removed || l.inField) return false;
  if (!l.faceUp) return true;
  var c = CARDS[l.n];
  return !!c && (c.keywords || []).indexOf("Sell") >= 0;
}
function availableEddies(p, excludeUid) {
  var pl = S.players[p];
  var n = pl.eddies.filter(function (e) { return !e.spent; }).length;
  n += pl.legends.filter(function (l) {
    return legendSpendable(l) && l.uid !== excludeUid;
  }).length;
  return n;
}
function paymentBreakdown(p, cost) {
  var pl = S.players[p];
  var ed = pl.eddies.filter(function (e) { return !e.spent; }).length;
  var leg = pl.legends.filter(legendSpendable).length;
  var noSell = pl.legends.filter(function (l) {
    return l.faceUp && !l.spent && !l.removed && !l.inField && !legendSpendable(l);
  }).map(function (l) { return CARDS[l.n] ? CARDS[l.n].name : l.n; });
  return "Risorse spendibili " + (ed + leg) + " su costo " + cost +
    " (" + ed + " Eddies ready + " + leg + " Legends spendibili" +
    (noSell.length ? "; " + noSell.join(", ") + " scoperta senza Sell non paga" : "") + ").";
}
/* Paga costi: prima Eddies, poi Legends coperte, poi scoperte. */
function payCost(p, amount, excludeUid) {
  if (amount <= 0) return true;
  if (availableEddies(p, excludeUid) < amount) return false;
  var pl = S.players[p];
  var left = amount;
  pl.eddies.forEach(function (e) { if (left > 0 && !e.spent) { e.spent = true; left--; } });
  [false, true].forEach(function (faceUp) {
    pl.legends.forEach(function (l) {
      if (left > 0 && legendSpendable(l) && l.uid !== excludeUid &&
          !!l.faceUp === faceUp) {
        l.spent = true; left--;
        onLegendSpent(p, l);
      }
    });
  });
  return left === 0;
}
function paymentSources(p, excludeUid) {
  var pl = S.players[p], out = [];
  var eddieIdx = 0;
  pl.eddies.forEach(function (e) { if (!e.spent) out.push({ uid: e.uid, kind: "eddie",
    label: "Eddie " + (++eddieIdx) }); });
  pl.legends.forEach(function (l) {
    if (legendSpendable(l) && l.uid !== excludeUid)
      out.push({ uid: l.uid, kind: "legend", faceUp: !!l.faceUp,
        label: (l.faceUp ? "Legend scoperta: " + CARDS[l.n].name : "Legend coperta") });
  });
  return out;
}
function suggestedPayment(p, amount, excludeUid) {
  var src = paymentSources(p, excludeUid);
  var rank = function (x) { return x.kind === "eddie" ? 0 : x.faceUp ? 2 : 1; };
  return src.slice().sort(function (a, b) { return rank(a) - rank(b); })
    .slice(0, amount).map(function (x) { return x.uid; });
}
function payCostChosen(p, amount, selected, excludeUid) {
  if (!selected) return payCost(p, amount, excludeUid);
  var src = paymentSources(p, excludeUid).map(function (x) { return x.uid; });
  if (selected.length !== amount || selected.some(function (u) { return src.indexOf(u) < 0; }))
    return false;
  var pl = S.players[p];
  selected.forEach(function (uid) {
    var e = pl.eddies.filter(function (x) { return x.uid === uid; })[0];
    if (e) { e.spent = true; return; }
    var l = pl.legends.filter(function (x) { return x.uid === uid; })[0];
    if (l) { l.spent = true; onLegendSpent(p, l); }
  });
  return true;
}
/* Umano: se c'è una scelta reale sulle fonti, apri la decisione pagamento.
   Bot e pagamenti forzati restano automatici. */
var paymentChoiceEnabled = (typeof document !== "undefined");
function setPaymentChoiceEnabled(v) { paymentChoiceEnabled = !!v; }
function requestPayment(p, amount, action, excludeUid) {
  if (!paymentChoiceEnabled || p !== 0 || S.players[p].isBot || amount <= 0) return false;
  var src = paymentSources(p, excludeUid);
  if (src.length < amount) return false;
  /* v69: sceglie sempre Roberto, anche se le fonti sono esattamente
     quelle necessarie. Nessuna preselezione automatica. */
  S.pending = { type: "payment", p: p, amount: amount, action: action,
    excludeUid: excludeUid || null, selected: [], payHint: "",
    returnPending: S.pending || (S.attack && S.attack.waitingEffect ? { type: "reaction", p: 0 } : null) };
  saveSim(); renderSim();
  return true;
}
function paymentCoachWarning(pend) {
  var pl = S.players[0], warns = [];
  var selLegends = pl.legends.filter(function (l) {
    return pend.selected.indexOf(l.uid) >= 0 && l.faceUp; });
  if (selLegends.length) warns.push("Coach: stai spendendo " +
    selLegends.map(function (l) { return CARDS[l.n].name; }).join(", ") +
    " scoperta: non potrà usare Spend/Go Solo né proteggerti finché non torna ready.");
  var left = paymentSources(0, pend.excludeUid).length - pend.amount;
  var owReady = pl.field.concat(pl.legends).some(function (f) {
    return !f.spent && (f.gear || []).some(function (g) { return S.cards[g].n === "MS01-093"; }); });
  if (owReady && left < 1) warns.push("Coach: così resti senza l'eddie aperto per Overwatch nel turno avversario.");
  if (!pl.calledThisTurn && left < 1 && pl.legends.some(function (l) { return !l.faceUp && !l.removed; }))
    warns.push("Coach: così non ti resta 1 €$ per Call questo turno.");
  return warns;
}
function drawCards(p, n) {
  var pl = S.players[p];
  for (var i = 0; i < n; i++) {
    if (!pl.deck.length) { endGame(opp(p), pname(p) + " deve pescare ma il deck è vuoto."); return; }
    pl.hand.push(pl.deck.pop());
  }
}
function trashCard(p, uidCard) {
  S.players[p].trash.push(uidCard);
}
function findField(p, uidCard) {
  return S.players[p].field.filter(function (f) { return f.uid === uidCard; })[0] || null;
}
function removeFromField(p, inst, destination) {
  var pl = S.players[p];
  pl.field = pl.field.filter(function (f) { return f.uid !== inst.uid; });
  (inst.gear || []).forEach(function (g) { trashCard(p, g); });
  inst.gear = [];
  if (inst.isLegend) {
    var leg = pl.legends.filter(function (l) { return l.uid === inst.uid; })[0];
    if (leg) { leg.inField = false; leg.removed = true; }
    log(cardOf(inst).name + " lascia il campo ed è rimossa dal gioco.");
    return;
  }
  if (destination === "bottom") pl.deck.unshift(inst.uid);
  else if (destination === "hand") pl.hand.push(inst.uid);
  else trashCard(p, inst.uid);
}
/* Jackie Mama's Favorite: protezione attiva SOLO da scoperta (testo di
   una Legend coperta non è attivo), in Legends area o Go Solo in campo. */
function jackieProtectionLegend(p) {
  return S.players[p].legends.filter(function (l) {
    return l.n === "MS01-073" && l.faceUp && !l.removed;
  })[0] || null;
}
function jackieCanProtect(p, inst) {
  var jackie = jackieProtectionLegend(p);
  return (jackie && jackie.uid !== inst.uid && !inst.isLegend &&
          availableEddies(p) >= 1) ? jackie : null;
}
function applyJackieProtection(p, inst, selectedUid) {
  var jackie = jackieCanProtect(p, inst);
  if (!jackie) return false;
  if (selectedUid) {
    if (!payCostChosen(p, 1, [selectedUid])) return false;
  } else if (!payCost(p, 1)) return false;
  var jackieInst = jackie.inField ? findField(p, jackie.uid) : null;
  if (jackieInst) removeFromField(p, jackieInst, "trash");
  jackie.removed = true;
  log(pname(p) + " paga 1 \u20ac$: Jackie Welles: Mama's Favorite \u00e8 sconfitta al posto di " +
      cardOf(inst).name + " ed \u00e8 rimossa dal gioco.");
  return true;
}
/* Sconfigge una Unit in campo. Se Jackie pu\u00f2 proteggere una Unit
   dell'umano, la decisione \u00e8 dell'umano: pending in linea nel
   pannello destro (niente pulsante permanente, niente popup), con
   ripresa (resume) della risoluzione in corso. Il bot decide da solo
   con la sua euristica (protegge solo Unit rilevanti). Ritorna
   true = sconfitta, false = salvata/annullata, "pending" = in attesa. */
function defeatUnit(p, inst, cause, opts) {
  opts = opts || {};
  if (!findField(p, inst.uid)) return false;
  var deadman = (inst.gear || []).filter(function (g) { return S.cards[g].n === "MS01-024"; })[0];
  if (deadman && !inst.deadmanUsed) {
    inst.deadmanUsed = true;
    inst.gear = inst.gear.filter(function (g) { return g !== deadman; });
    trashCard(p, deadman);
    log("Deadman Transmitter: il Gear viene sconfitto al posto di " + cardOf(inst).name + ".");
    emitVis("defeat", "Deadman Transmitter salva " + cardOf(inst).name + ".", inst.uid, null, null, !isBotSide(p));
    saveSim(); renderSim();
    return false;
  }
  var jackie = jackieCanProtect(p, inst);
  if (jackie) {
    if (!S.players[p].isBot) {
      S.pending = { type: "jackieProtect", p: p, uid: inst.uid,
        jackieUid: jackie.uid, cause: cause || null,
        selected: suggestedPayment(p, 1)[0] || null,
        returnPending: S.pending || null,
        resume: opts.resume || null };
      saveSim(); renderSim();
      return "pending";
    }
    if (powerOf(p, inst) >= 5 || (cardOf(inst).cost || 0) >= 5) {
      if (applyJackieProtection(p, inst, null)) return false;
    }
  }
  return defeatUnitResolved(p, inst, cause);
}
/* Risoluzione decisione umana Jackie: protect=true paga 1 \u20ac$ (fonte
   scelta nel pannello) e Jackie \u00e8 sconfitta/rimossa al posto della
   Unit; protect=false lascia sconfiggere la Unit. Poi riprende la
   risoluzione sospesa (combattimento/fine turno/coda effetti). */
function resolveJackieProtect(protect) {
  var pend = S.pending;
  if (!pend || pend.type !== "jackieProtect") return null;
  var p = pend.p;
  var inst = findField(p, pend.uid);
  if (!inst) { S.pending = pend.returnPending || null; afterPending(); return false; }
  var result;
  if (protect) {
    if (!jackieCanProtect(p, inst)) { renderSim(); return "pending"; }
    var srcs = paymentSources(p).map(function (x) { return x.uid; });
    var sel = srcs.indexOf(pend.selected) >= 0 ? pend.selected : suggestedPayment(p, 1)[0];
    S.pending = null;
    if (!applyJackieProtection(p, inst, sel)) {
      pend.selected = suggestedPayment(p, 1)[0] || null;
      S.pending = pend; saveSim(); renderSim(); return "pending";
    }
    result = false;
  } else {
    S.pending = null;
    log(pname(p) + " non usa la protezione di Jackie per " + cardOf(inst).name + ".");
    result = defeatUnitResolved(p, inst, pend.cause);
  }
  if (!S.pending && pend.returnPending) S.pending = pend.returnPending;
  if (pend.resume && pend.resume.kind === "combat" && !S.pending) {
    continueCombat(pend.resume);
    return result;
  }
  if (pend.resume && pend.resume.kind === "combat") {
    S.deferredResume = pend.resume;
  }
  afterPending();
  return result;
}
function defeatUnitResolved(p, inst, cause) {
  var pl = S.players[p];
  var wasArasaka = /ARASAKA/i.test(cardOf(inst).traits || "");
  log(cardOf(inst).name + " di " + pname(p) + " è sconfitta" + (cause ? " (" + cause + ")" : "") + ".");
  var defeatedText = triggerSegment(cardOf(inst), "Defeated");
  var hasRelic = (inst.gear || []).some(function (g) { return S.cards[g].n === "MS01-063"; });
  removeFromField(p, inst, "trash");
  if (hasRelic) {
    var relicCand = pl.trash.filter(function (id) {
      return id !== inst.uid && CARDS[S.cards[id].n].type === "Unit" &&
        (CARDS[S.cards[id].n].cost || 0) <= 9;
    }).sort(function (a, b) {
      return (CARDS[S.cards[b].n].power || 0) - (CARDS[S.cards[a].n].power || 0);
    })[0];
    if (relicCand) {
      log("The Relic: " + pname(p) + " gioca " + CARDS[S.cards[relicCand].n].name + " dal trash gratis.");
      playUnitFromTrash(p, relicCand);
    }
    pl.trash = pl.trash.filter(function (x) { return x !== inst.uid; });
    pl.deck.unshift(inst.uid);
    log("The Relic: " + cardOf(inst).name + " va in fondo al deck.");
  }
  if (wasArasaka && pl.field.some(function (f) { return f.n === "MS01-022"; }) && !pl.yorinobuDrew) {
    pl.yorinobuDrew = true;
    drawCards(p, 1);
    log("Yorinobu Arasaka: " + pname(p) + " pesca 1.");
  }
  if (defeatedText) resolveEffectText(defeatedText, p, inst.uid, cardOf(inst));
  return true;
}
function endGame(winner, reason) {
  if (S.over) return;
  S.over = true;
  S.winner = winner;
  log("🏆 " + pname(winner) + " vince la partita. " + (reason || ""));
}
function checkOvertime() {
  if (S.over) return;
  if (S.players[0].turns >= 7 && S.players[1].turns >= 7) {
    var a = S.players[0].gigs.length, b = S.players[1].gigs.length;
    if (a !== b) endGame(a > b ? 0 : 1, "Overtime: maggioranza di Gig (" + a + "–" + b + ").");
  }
}

/* ---------- Costruzione deck ---------- */
function expandDeck(spec) {
  // spec: {legends:[codici], main:[{n,qty}]}
  var legends = spec.legends.map(function (n) {
    var id = uid(); S.cards[id] = { uid: id, n: n };
    return { uid: id, n: n, faceUp: false, spent: false, removed: false, inField: false, gear: [] };
  });
  var deck = [];
  spec.main.forEach(function (e) {
    for (var i = 0; i < e.qty; i++) {
      var id = uid(); S.cards[id] = { uid: id, n: e.n };
      deck.push(id);
    }
  });
  return { legends: legends, deck: shuffle(deck) };
}
function newPlayer(name, isBot, spec) {
  var built = expandDeck(spec);
  return {
    name: name, isBot: isBot, legends: built.legends, deck: built.deck,
    hand: [], field: [], eddies: [], trash: [],
    fixer: [4, 6, 8, 10, 12, 20], gigs: [],
    soldThisTurn: false, calledThisTurn: false, turns: 0,
    yorinobuDrew: false, johnnyReadied: false
  };
}
function newGame(youSpec, botSpec, opts) {
  opts = opts || {};
  S = {
    seed: opts.seed || (Date.now() % 2147483647), uidc: 0, cards: {},
    players: [], turn: 0, phase: "mulligan", over: false, winner: null,
    log: [], pending: null, attack: null, queue: [], startedAt: Date.now(),
    youDeckName: youSpec.name, botDeckName: botSpec.name
  };
  BOTSEQ = null;
  S.players = [newPlayer("Tu", false, youSpec), newPlayer("Bot", true, botSpec)];
  var _py=punkSpecDeck(youSpec), _pb=punkSpecDeck(botSpec);
  S.punkSpecs=(_py&&_pb)?{you:_py,bot:_pb}:null; S.punkBoard=null; S.punkWaiting=null;
  S.players.forEach(function (pl) {
    shuffle(pl.legends);
    for (var i = 0; i < 6; i++) pl.hand.push(pl.deck.pop());
  });
  log("Partita iniziata: " + youSpec.name + " contro " + botSpec.name + " (bot).");
  if (opts.first != null) {
    applyFirstPlayer(opts.first);
  } else {
    var youRoll, botRoll, ties = 0;
    do { youRoll = 1 + rnd(20); botRoll = 1 + rnd(20); if (youRoll === botRoll) ties++; }
    while (youRoll === botRoll);
    var winner = youRoll > botRoll ? 0 : 1;
    S.firstRoll = { you: youRoll, bot: botRoll, winner: winner, ties: ties };
    S.turn = winner; S.firstPlayer = null;
    log("Tiro iniziale d20: tu " + youRoll + ", bot " + botRoll +
        (ties ? " (dopo " + ties + " pareggi rilanciati)" : "") + ". " +
        (winner === 0 ? "Hai vinto il tiro: scegli chi inizia."
                      : "Il bot ha vinto il tiro e sceglie chi inizia."));
    emitVis("firstroll", "Tiro iniziale d20: tu " + youRoll + " \u00b7 bot " + botRoll +
      ". " + (winner === 0 ? "Scegli chi inizia." : "Il bot sceglie chi inizia."),
      null, null, null, false, { die: 20, youRoll: youRoll, botRoll: botRoll, winner: winner });
    if (winner === 0) { S.pending = { type: "firstChoice" }; }
    else { S.botFirstChoice = botChooseFirst(); S.pending = { type: "firstBotChoice" }; }
  }
  saveSim();
  return S;
}
function applyFirstPlayer(first) {
  S.turn = first; S.firstPlayer = first;
  S.players[first].legends[0].spent = true;
  S.players[first].legends[1].spent = true;
  log((first === 0 ? "Inizi tu" : "Inizia il bot") +
      ": chi inizia ha 2 Legends spent per il primo turno; l'altro 0 spent.");
  S.pending = { type: "mulligan" };
  if (S.punkSpecs) punkSetup(first);
  saveSim();
}
function botChooseFirst() {
  /* Inizia chi ha mano curva/sellabile: il primo turno ha 1 sola Legend
     utilizzabile, quindi una mano pesante preferisce andare secondo. */
  var score = botHandScore(1);
  var cheap = S.players[1].hand.filter(function (id) {
    var c = CARDS[S.cards[id].n];
    return c.type === "Unit" && (c.cost || 9) <= 3;
  }).length;
  return score >= 26 && cheap >= 1 ? 1 : 0;
}
function chooseFirstPlayer(first) { applyFirstPlayer(first); return S; }
function saveSim() {
  if (typeof localStorage === "undefined") return;
  try { localStorage.setItem(SIM_LS, JSON.stringify(S)); } catch (e) {}
}
function loadSim() {
  if (typeof localStorage === "undefined") return null;
  try {
    var raw = localStorage.getItem(SIM_LS);
    if (!raw) return null;
    var parsed = JSON.parse(raw);
    return parsed && parsed.players ? parsed : null;
  } catch (e) { return null; }
}

/* ---------- PunkSim engine adapter (MIT orzdk/cyber-sim-engine) ----------
   Logica partita dal motore PunkSim; interfaccia v41 invariata.
   Bot nostro euristico sul protocollo waitingFor (Bot SDK non licenziato). */
var PUNK_MULTI = [];
var LAST_GIG_CHOICE = null;
function punkEngine() {
  if (typeof PunkEngine !== "undefined") return PunkEngine;
  if (typeof window !== "undefined" && window.PunkEngine) return window.PunkEngine;
  if (typeof globalThis !== "undefined" && globalThis.PunkEngine) return globalThis.PunkEngine;
  return null;
}
function punkNormName(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]/g, ""); }
var _punkMaps = null;
function punkMaps() {
  if (_punkMaps) return _punkMaps;
  var E = punkEngine(); if (!E) return null;
  var byName = {}, engToOurs = {}, oursToEng = {};
  E.CARDS.forEach(function (c) { byName[punkNormName(c.name)] = c.number; });
  Object.keys(CARDS).forEach(function (n) {
    var eng = byName[punkNormName(CARDS[n].name)];
    if (eng) { oursToEng[n] = eng; engToOurs[eng] = n; }
  });
  _punkMaps = { oursToEng: oursToEng, engToOurs: engToOurs };
  return _punkMaps;
}
function punkSpecDeck(spec) {
  var m = punkMaps(); if (!m) return null;
  var legends = [], cards = [], ok = true;
  spec.legends.forEach(function (n) { if (m.oursToEng[n]) legends.push(m.oursToEng[n]); else ok = false; });
  spec.main.forEach(function (e) {
    if (m.oursToEng[e.n]) cards.push({ card_id: m.oursToEng[e.n], count: e.qty }); else ok = false;
  });
  return ok && legends.length === 3 ? { legends: legends, cards: cards } : null;
}
function punkSetup(first) {
  var E = punkEngine(); if (!E || !S.punkSpecs) return false;
  var m = punkMaps();
  function pre(p) {
    var pl = S.players[p];
    return {
      hand: pl.hand.map(function (id) { return m.oursToEng[S.cards[id].n]; }),
      deck: pl.deck.slice().reverse().map(function (id) { return m.oursToEng[S.cards[id].n]; }),
      legends: pl.legends.map(function (l) { return m.oursToEng[l.n]; })
    };
  }
  try {
    S.punkBoard = E.setupGame(S.punkSpecs.you, S.punkSpecs.bot,
      first === 0 ? "p1" : "p2",
      { seed: S.seed, preShuffled: { p1: pre(0), p2: pre(1) } });
  } catch (e) { log("Motore PunkSim non avviato: " + e.message); S.punkBoard = null; return false; }
  S.punkWaiting = null; S.punkBotActions = 0;
  punkSync();
  log("Motore regole: PunkSim (MIT, orzdk) sotto interfaccia v41.");
  return true;
}
function punkMulligan(p) {
  var z = S.punkBoard[p === 0 ? "p1" : "p2"].zones;
  z.deck.push.apply(z.deck, z.hand.splice(0));
  for (var i = z.deck.length - 1; i > 0; i--) {
    var j = rnd(i + 1), t = z.deck[i]; z.deck[i] = z.deck[j]; z.deck[j] = t;
  }
  z.hand.push.apply(z.hand, z.deck.splice(0, 6));
  punkSync();
}
function punkBegin() {
  return punkStep(undefined, null);
}
function punkCardNameByIid(iid) {
  if (!S.punkBoard) return iid;
  var found = null;
  ["p1", "p2"].forEach(function (pid) {
    var z = S.punkBoard[pid].zones;
    ["hand","deck","trash","removed","legends","eddies","field"].forEach(function (zn) {
      (z[zn] || []).forEach(function (r) {
        if (r.iid === iid) found = r.card_id;
        (r.equipped_gear || []).forEach(function (g) { if (g.iid === iid) found = g.card_id; });
      });
    });
    z.gigs.forEach(function (g) { if (g.iid === iid) found = "Gig d" + g.sides + " = " + g.value; });
  });
  if (!found) return iid;
  if (found.indexOf("Gig ") === 0) return found;
  var m = punkMaps(), ours = m && m.engToOurs[found];
  return ours && CARDS[ours] ? CARDS[ours].name : found;
}
function punkSync() {
  var b = S.punkBoard, E = punkEngine(), m = punkMaps();
  if (!b || !m) return;
  var oldLog = S.log, oldFirst = S.firstRoll, oldNames = [S.youDeckName, S.botDeckName];
  S.cards = {};
  function reg(ref) {
    var ours = m.engToOurs[ref.card_id];
    if (ours) S.cards[ref.iid] = { uid: ref.iid, n: ours };
    return ours;
  }
  S.players = ["p1", "p2"].map(function (pid, p) {
    var bp = b[pid], z = bp.zones;
    ["hand","deck","trash","removed","legends","eddies","field"].forEach(function (zn) {
      (z[zn] || []).forEach(function (r) {
        reg(r); (r.equipped_gear || []).forEach(reg);
      });
    });
    var field = z.field.map(function (r) {
      var pow = null;
      try { pow = E.applyStaticPower(b, pid, r, {}); } catch (e) {}
      var kw = [];
      try { kw = E.effectiveKeywords(b, pid, r) || []; } catch (e) {}
      return { uid: r.iid, n: m.engToOurs[r.card_id], spent: r.state === "spent",
        lag: r.entered_play_turn === b.turn_number && kw.indexOf("ADRENALINE") < 0 && !r.from_solo,
        gear: (r.equipped_gear || []).map(function (g) { return g.iid; }),
        isLegend: !!r.from_solo, pow: pow, tempPow: 0 };
    });
    var legends = z.legends.map(function (r) {
      var pow = null;
      try { pow = E.applyStaticPower(b, pid, r, {}); } catch (e) {}
      return { uid: r.iid, n: m.engToOurs[r.card_id], faceUp: r.face === "face_up",
        spent: r.state === "spent", removed: false, inField: false,
        gear: (r.equipped_gear || []).map(function (g) { return g.iid; }), pow: pow };
    });
    field.filter(function (f) { return f.isLegend; }).forEach(function (f) {
      legends.push({ uid: f.uid, n: f.n, faceUp: true, spent: f.spent,
        removed: false, inField: true, gear: f.gear, pow: f.pow });
    });
    z.removed.forEach(function (r) {
      var c = CARDS[m.engToOurs[r.card_id]];
      if (c && c.type === "Legend") legends.push({ uid: r.iid, n: c.n, faceUp: true,
        spent: true, removed: true, inField: false, gear: [] });
    });
    var firstIdx = b.first_player === "p1" ? 0 : 1;
    var turns = b.turn_number === 0 ? 0 :
      Math.max(0, Math.floor((b.turn_number - (p === firstIdx ? 1 : 2)) / 2) + 1);
    if (b.turn_number > 0 && p !== firstIdx && b.turn_number === 1) turns = 0;
    return {
      name: p === 0 ? "Tu" : "Bot", isBot: p === 1,
      legends: legends, deck: z.deck.map(function (r) { return r.iid; }),
      hand: z.hand.map(function (r) { return r.iid; }), field: field,
      eddies: z.eddies.map(function (r) { return { uid: r.iid, n: m.engToOurs[r.card_id], spent: r.state === "spent" }; }),
      trash: z.trash.map(function (r) { return r.iid; }),
      fixer: z.fixer.map(function (d) { return d.sides; }),
      gigs: z.gigs.map(function (g) { return { die: g.sides, value: g.value, iid: g.iid }; }),
      soldThisTurn: !!bp.sold_card_this_turn, calledThisTurn: !!bp.called_legend_this_turn,
      turns: turns, tapped: (bp.tapped || []).slice()
    };
  });
  S.log = oldLog; S.firstRoll = oldFirst;
  S.youDeckName = oldNames[0]; S.botDeckName = oldNames[1];
  S.turn = b.active_player === "p1" ? 0 : 1;
  S.firstPlayer = b.first_player === "p1" ? 0 : 1;
  S.over = !!b.winner;
  S.winner = b.winner ? (b.winner === "p1" ? 0 : 1) : null;
  S.phase = b.phase;
  S.overtime = !!b.overtime;
  var w = S.punkWaiting;
  if (S.over) S.pending = null;
  else if (!w) { /* mulligan / pre-start: pending gestita dal wrapper */ }
  else if (w.owner === "p2") S.pending = { type: "punkBot", waiting: w };
  else if (w.step === "main_phase") S.pending = null;
  else if (w.step === "choose_gig_die") S.pending = { type: "punkGig", waiting: w };
  else if (w.step === "effect_choice") S.pending = { type: "punkChoice", waiting: w, choice: w.choice_needed };
  else if (w.step === "defensive_step") S.pending = { type: "punkDefense", waiting: w };
  else if (w.step === "attacker_interrupt_step") S.pending = { type: "punkInterrupt", waiting: w };
  else if (w.step === "choose_gig_to_steal") S.pending = { type: "punkSteal", waiting: w, selected: [] };
  else S.pending = { type: "punkBot", waiting: w };
}
function punkDescribe(input) {
  if (!input) return null;
  var who = S.punkWaiting && S.punkWaiting.owner === "p2" ? "Il bot" : "Tu";
  switch (input.step) {
    case "choose_gig_die": return who + " scegli" + (who === "Tu" ? "" : "e") + " il dado Gig d" + input.sides + ".";
    case "sell_card": return who === "Tu" ? "Tu vendi una carta (+1 Eddie)." :
      who + " vende " + punkCardNameByIid(input.iid) + " (+1 Eddie).";
    case "play_card": return who + " gioc" + (who === "Tu" ? "hi " : "a ") + punkCardNameByIid(input.iid) + ".";
    case "call_legend": case "call_legend_defensive": return who + " chiama una Legend.";
    case "play_legend_solo": return who + " fa Go Solo con " + punkCardNameByIid(input.iid) + ".";
    case "declare_attack": return who + " attacca con " + punkCardNameByIid(input.attacker_iid) +
      (input.target && input.target.kind === "unit" ? " contro " + punkCardNameByIid(input.target.iid) : " i Gig rivali") + ".";
    case "blocker": return who + " blocca con " + punkCardNameByIid(input.iid) + ".";
    case "pass_defensive": return who + " non blocca.";
    case "pass_attacker_interrupt": return null;
    case "choose_gig_to_steal": return who + " ruba " + (input.iids || []).length + " Gig.";
    case "play_card_interrupt_cast": return who + " gioca Quick " + punkCardNameByIid(input.iid) + ".";
    case "activate_anytime_spend": case "activate_asset_spend":
      return who + " attiva {Spend} di " + punkCardNameByIid(input.iid) + ".";
    case "end_turn": return who + " passa il turno.";
    case "effect_choice_response": return null;
    default: return null;
  }
}

/* v46: intenzione leggibile + coreografia per ogni step PunkSim.
   Replica funzionale dei flussi di riferimento, codice nostro. */
function punkNameOf(b, iid) {
  var found = null;
  ["p1","p2"].forEach(function (pid) {
    var z = b[pid].zones;
    ["hand","deck","trash","removed","legends","eddies","field"].forEach(function (zn) {
      (z[zn] || []).forEach(function (r) {
        if (r.iid === iid) found = r.card_id;
        (r.equipped_gear || []).forEach(function (g) { if (g.iid === iid) found = g.card_id; });
      });
    });
  });
  if (!found) return iid;
  var m = punkMaps(), ours = m && m.engToOurs[found];
  return ours && CARDS[ours] ? CARDS[ours].name : found;
}
function punkLegendSpendable(l) {
  if (!l || l.state !== "ready") return false;
  if (l.face !== "face_up") return true;
  var m = punkMaps(), ours = m && m.engToOurs[l.card_id];
  var c = ours && CARDS[ours];
  return !!c && (c.keywords || []).indexOf("Sell") >= 0;
}
function punkReadyCount(b, pid) {
  var z = b[pid].zones;
  return z.eddies.filter(function (e) { return e.state === "ready"; }).length +
    z.legends.filter(punkLegendSpendable).length;
}
function punkIntent(input, tapped) {
  if (!input || !S.punkBoard) return null;
  var b = S.punkBoard;
  var owner = S.punkWaiting && S.punkWaiting.owner ? S.punkWaiting.owner : b.active_player;
  var bot = owner === "p2", who = bot ? "Bot" : "Tu";
  var ev = { kind: "action", text: "", uid: null, targetUid: null, zone: null,
             lines: [], human: !bot, side: bot ? 1 : 0 };
  var nm = function (iid) { return punkNameOf(b, iid); };
  switch (input.step) {
    case "sell_card": {
      ev.kind = "sell"; ev.uid = input.iid; ev.zone = "eddies-" + ev.side;
      var tot = b[owner].zones.eddies.length + 1;
      ev.text = bot ? who + " vende " + nm(input.iid) + " → " + tot + " Eddies" +
          (tot >= 7 ? " (soglia 7 raggiunta)" : "") + "."
        : "Tu vendi una carta → " + tot + " Eddies" +
          (tot >= 7 ? " (soglia 7 raggiunta)" : "") + ".";
      if (!bot) ev.anon = true;
      break; }
    case "play_card": {
      var ec = null;
      try { var ref = b[owner].zones.hand.filter(function (r) { return r.iid === input.iid; })[0];
        ec = punkEngine().CARDS.filter(function (c) { return c.number === ref.card_id; })[0]; } catch (e) {}
      ev.kind = ec && ec.type === "Gear" ? "equip" : ec && ec.type === "Program" ? "program" : "play";
      ev.uid = input.iid; ev.targetUid = input.equip_to || null;
      ev.zone = "field-" + ev.side;
      ev.text = who + (bot ? " gioca " : " giochi ") + nm(input.iid) +
        (input.equip_to ? " su " + nm(input.equip_to) : "") +
        (tapped && tapped.length ? " — paga " + tapped.length + " €$ (spent uno alla volta)" : "") + ".";
      break; }
    case "call_legend": case "call_legend_defensive":
      ev.kind = "call"; ev.uid = input.iid; ev.zone = "legends-" + ev.side;
      ev.text = who + (bot ? " chiama " : " chiami ") + nm(input.iid) +
        " — Legend girata scoperta, effetto Call in risoluzione.";
      break;
    case "play_legend_solo":
      ev.kind = "gosolo"; ev.uid = input.iid; ev.zone = "field-" + ev.side;
      ev.text = who + " Go Solo: " + nm(input.iid) + " entra in campo e può attaccare.";
      break;
    case "declare_attack": {
      ev.kind = "attack"; ev.uid = input.attacker_iid;
      var vsUnit = input.target && input.target.kind === "unit";
      ev.targetUid = vsUnit ? input.target.iid : null;
      ev.zone = vsUnit ? null : "gigs-" + (1 - ev.side);
      var pow = null, tpow = null;
      try { var atk = b[owner].zones.field.filter(function (r) { return r.iid === input.attacker_iid; })[0];
        pow = punkEngine().applyStaticPower(b, owner, atk, {});
        if (vsUnit) { var defPid = owner === "p1" ? "p2" : "p1";
          var def = b[defPid].zones.field.filter(function (r) { return r.iid === input.target.iid; })[0];
          if (def) tpow = punkEngine().applyStaticPower(b, defPid, def, {}); }
      } catch (e) {}
      ev.power = pow; ev.targetPower = tpow;
      ev.text = who + (bot ? " attacca con " : " attacchi con ") + nm(input.attacker_iid) +
        (pow != null ? " (potenza " + pow + ")" : "") +
        (vsUnit ? " contro " + nm(input.target.iid) +
            (tpow != null ? " (potenza " + tpow + ")" : "") + "."
                : " ai Gig: se passa ruba " + (pow >= 10 ? 2 : 1) + " Gig.");
      break; }
    case "blocker":
      ev.kind = "block"; ev.uid = input.iid;
      ev.text = who + (bot ? " blocca con " : " blocchi con ") + nm(input.iid) + ".";
      break;
    case "pass_defensive":
      ev.text = who + (bot ? " non blocca: " : " non blocchi: ") + "l'attacco va ai Gig.";
      ev.zone = "gigs-" + ev.side; break;
    case "choose_gig_to_steal":
      ev.kind = "steal"; ev.zone = "gigs-" + ev.side;
      ev.text = who + (bot ? " ruba " : " rubi ") + (input.iids || []).length +
        " Gig (evidenziati mentre volano).";
      break;
    case "choose_gig_die":
      ev.kind = "gig"; ev.die = input.sides; ev.zone = "gigs-" + ev.side;
      ev.text = who + (bot ? " prende " : " prendi ") + "il Gig d" + input.sides + ".";
      break;
    case "play_card_interrupt_cast":
      ev.kind = "program"; ev.uid = input.iid;
      ev.text = who + (bot ? " reagisce con Quick " : " reagisci con Quick ") + nm(input.iid) + ".";
      break;
    case "activate_anytime_spend": case "activate_asset_spend":
      ev.kind = "spend"; ev.uid = input.iid;
      ev.text = who + (bot ? " attiva {Spend} di " : " attivi {Spend} di ") + nm(input.iid) +
        " — carta spent (orizzontale, scura).";
      break;
    case "effect_choice_response": {
      var ch = S.punkWaiting && S.punkWaiting.choice_needed;
      if (ch) {
        ev.uid = ch.source_iid || null;
        var src = ch.source_card_id ? punkNameOf(b, ch.source_iid || "") : "Effetto";
        if (ch.kind === "confirm_optional") {
          var ci = punkChoiceInfo(ch);
          ev.text = who + " — " + src + ": «" +
            (input.response && input.response.accept ? ci.accept : ci.decline) + "».";
        } else ev.text = who + " — " + src + ": scelta in risoluzione.";
      }
      break; }
    case "end_turn":
      ev.kind = "pass"; ev.zone = "side-" + (1 - ev.side);
      ev.text = bot ? "Bot passa il turno. Tocca a te." : "Passi il turno al bot.";
      break;
    default: return null;
  }
  return ev.text ? ev : null;
}
function intentHtml() {
  var ev = VIS.current;
  if (!ev || !ev.text) return "";
  /* Durante pagamento/scelte lo status non copre controlli né carte:
     il dettaglio resta nel Registro. */
  if (S && S.pending && S.pending.type !== "punkBot") return "";
  var img = null, card = null;
  if (ev.uid && S.cards[ev.uid] && !ev.anon) { card = CARDS[S.cards[ev.uid].n]; img = card && cardImgUrl(card); }
  return '<div class="sim-intent' + (ev.human ? " you" : " bot") + '" role="status">' +
    (img ? '<img src="' + img + '" alt="">' : "") +
    '<div><div class="it">' + escHtml(ev.text) + "</div>" +
    ((ev.lines && ev.lines.length) ? '<div class="il">' + escHtml(ev.lines.slice(-1).join(" · ")) + "</div>" : "") +
    "</div></div>";
}

function punkStep(input, tapped) {
  var E = punkEngine();
  if (!E || !S.punkBoard) return "Motore non disponibile.";
  var desc = punkDescribe(input);
  var intentEv = punkIntent(input, tapped);
  var beforeRects = (typeof document !== "undefined") ? captureRects() : null;
  var prevSnap = S.punkBoard ? {
    gigs: [S.punkBoard.p1.zones.gigs.length, S.punkBoard.p2.zones.gigs.length],
    trash: [S.punkBoard.p1.zones.trash.length, S.punkBoard.p2.zones.trash.length],
    hand: [S.punkBoard.p1.zones.hand.length, S.punkBoard.p2.zones.hand.length]
  } : null;
  var prevChoice = (input && input.step === "effect_choice_response" && S.punkWaiting &&
    S.punkWaiting.choice_needed) ? S.punkWaiting.choice_needed : null;
  var prevHand = S.punkBoard ? { p1: S.punkBoard.p1.zones.hand.length, p2: S.punkBoard.p2.zones.hand.length } : null;
  try {
    if (tapped) {
      var pid = S.punkWaiting && S.punkWaiting.owner ? S.punkWaiting.owner : S.punkBoard.active_player;
      S.punkBoard[pid].tapped = tapped.slice();
    }
    var r = E.step(S.punkBoard, input);
    S.punkBoard = r.board; S.punkWaiting = r.waitingFor;
  } catch (e) {
    log("Mossa non valida: " + e.message);
    punkSync(); saveSim(); renderSim();
    return e.message;
  }
  if (desc) log(desc);
  if (prevChoice && prevChoice.kind === "confirm_optional") {
    var ci2 = punkChoiceInfo(prevChoice);
    var srcM = punkMaps(), srcOurs = srcM && srcM.engToOurs[prevChoice.source_card_id];
    var srcName = srcOurs && CARDS[srcOurs] ? CARDS[srcOurs].name.split(":")[0] : "Effetto";
    log(srcName + ": scegli \u00ab" + (input.response && input.response.accept ? ci2.accept : ci2.decline) + "\u00bb.");
  }
  if (prevHand && S.punkBoard) {
    ["p1", "p2"].forEach(function (pid) {
      var drew = S.punkBoard[pid].zones.hand.length - prevHand[pid];
      if (drew > 0 && prevChoice) log((pid === "p1" ? "Peschi " : "Il bot pesca ") + drew +
        (drew === 1 ? " carta" : " carte") + " (mano: " + S.punkBoard[pid].zones.hand.length + ").");
    });
  }
  (S.punkBoard._auto_picks || []).splice(0).forEach(function (a) {
    log("Scelta automatica (unica opzione): " + a.desc);
  });
  if (S.punkBoard.winner) log(S.punkBoard.winner === "p1" ? "Hai vinto la partita." : "Il bot ha vinto la partita.");
  PUNK_MULTI = [];
  punkSync();
  if (intentEv) {
    if (prevSnap) {
      var lines = [];
      [0, 1].forEach(function (p) {
        var pid2 = p === 0 ? "p1" : "p2";
        var dg = S.punkBoard[pid2].zones.gigs.length - prevSnap.gigs[p];
        var dt = S.punkBoard[pid2].zones.trash.length - prevSnap.trash[p];
        if (dg > 0) lines.push((p ? "Bot" : "Tu") + " +" + dg + " Gig");
        if (dg < 0) lines.push((p ? "Bot" : "Tu") + " " + dg + " Gig");
        if (dt > 0) lines.push(dt + " carta/e in Trash " + (p ? "bot" : "tuo"));
      });
      intentEv.lines = lines;
      [0, 1].forEach(function (p) {
        var pid3 = p === 0 ? "p1" : "p2";
        var gigsNow = S.punkBoard[pid3].zones.gigs;
        if (gigsNow.length > prevSnap.gigs[p]) {
          var ng = gigsNow[gigsNow.length - 1];
          intentEv.die = ng.sides; intentEv.value = ng.value;
          if (intentEv.kind !== "gig" && prevSnap.gigs[1 - p] > S.punkBoard[p === 0 ? "p2" : "p1"].zones.gigs.length)
            intentEv.kind = "steal", intentEv.side = p, intentEv.human = p === 0;
        }
      });
      var drewBot = S.punkBoard.p2.zones.hand.length - prevSnap.hand[1];
      var drewYou = S.punkBoard.p1.zones.hand.length - prevSnap.hand[0];
      if (drewBot > 0) lines.push("Bot pesca " + drewBot);
      if (drewYou > 0) lines.push("Peschi " + drewYou);
    }
    setVisCurrent(intentEv); VIS.events.push(intentEv);
  }
  saveSim(); renderSim();
  if (intentEv && typeof document !== "undefined") animateEvent(intentEv, beforeRects);
  if (!S.over && S.punkWaiting && S.punkWaiting.owner === "p2") scheduleBot();
  return null;
}
function punkCostFor(input) {
  var E = punkEngine(), b = S.punkBoard;
  try {
    if (input.step === "play_card") {
      var ref = b.p1.zones.hand.filter(function (r) { return r.iid === input.iid; })[0];
      var ec = E.CARDS.filter(function (c) { return c.number === ref.card_id; })[0];
      return E.effectivePlayCost(b, "p1", ref, ec);
    }
    if (input.step === "call_legend") return E.legendCallCost(b, "p1");
    if (input.step === "play_legend_solo") {
      var leg = b.p1.zones.legends.filter(function (r) { return r.iid === input.iid; })[0];
      return E.goSoloCost(b, "p1", leg);
    }
  } catch (e) {}
  return 0;
}
function punkPayThen(input, excludeUid) {
  var cost = punkCostFor(input);
  if (cost <= 0) return punkStep(input, []);
  if (availableEddies(0, excludeUid) < cost) return "Eddies insufficienti (costo " + cost + "). " + paymentBreakdown(0, cost);
  if (requestPayment(0, cost, { kind: "punk", input: input }, excludeUid)) return null;
  return punkStep(input, suggestedPayment(0, cost, excludeUid));
}
function punkSell(uid) { return punkStep({ step: "sell_card", iid: uid }); }
function punkPlay(uid, equip) {
  return punkPayThen({ step: "play_card", iid: uid, equip_to: equip || undefined });
}
function punkCall(uid) {
  var faceDown = S.punkBoard.p1.zones.legends.filter(function (l) { return l.face !== "face_up"; });
  if (!faceDown.length) return "Nessuna Legend coperta da chiamare.";
  if (!uid) {
    /* Roberto sceglie lui quale Legend coperta chiamare (nella partita
       vera sarebbe casuale: scelta sua nel simulatore). */
    S.pending = { type: "punkCallChoose", defensive: false, prevPending: null };
    saveSim(); renderSim();
    return null;
  }
  var leg = faceDown.filter(function (l) { return l.iid === uid; })[0];
  if (!leg) return "Legend coperta non disponibile.";
  S.pending = null;
  return punkPayThen({ step: "call_legend", iid: leg.iid });
}
function punkGoSolo(uid) { return punkPayThen({ step: "play_legend_solo", iid: uid }); } /* V è parte del pagamento */
function punkSpend(uid) {
  var w = S.punkWaiting || {};
  var opps = (w.spend_activatable_iids || []).filter(function (o) { return o.iid === uid; });
  if (!opps.length) return "Abilità {Spend} non attivabile ora.";
  return punkStep({ step: "activate_anytime_spend", iid: uid, ability_idx: opps[0].ability_idx });
}
function punkAttack(uid, targetUid) {
  return punkStep({ step: "declare_attack", attacker_iid: uid,
    target: targetUid ? { kind: "unit", iid: targetUid } : { kind: "gigs" } });
}
function punkEndTurn() { return punkStep({ step: "end_turn" }); }

/* ---------- Bot euristico nostro sul protocollo PunkSim ---------- */
function punkScore(b, pid) {
  var oppPid = pid === "p1" ? "p2" : "p1";
  if (b.winner) return b.winner === pid ? 100000 : -100000;
  function side(p) {
    var z = b[p].zones, E = punkEngine();
    var sc = z.gigs.reduce(function (s, g) { return s + g.value; }, 0);
    var pow = z.field.reduce(function (s, r) {
      var v = 0; try { v = E.applyStaticPower(b, p, r, {}); } catch (e) {}
      return s + v + (r.equipped_gear || []).length * 2;
    }, 0);
    var ready = z.eddies.filter(function (e) { return e.state === "ready"; }).length +
      z.legends.filter(function (l) { return l.state === "ready"; }).length;
    return z.gigs.length * 120 + sc * 9 + pow * 7 + z.field.length * 18 +
      z.hand.length * 5 + ready * 4 +
      z.legends.filter(function (l) { return l.face === "face_up"; }).length * 10;
  }
  return side(pid) - side(oppPid);
}
function punkBotTapped(b, pid, cost, excludeIid) {
  var z = b[pid].zones, out = [];
  z.eddies.forEach(function (e) { if (out.length < cost && e.state === "ready") out.push(e.iid); });
  [false, true].forEach(function (faceUp) {
    z.legends.forEach(function (l) {
      if (out.length < cost && punkLegendSpendable(l) && l.iid !== excludeIid &&
          (l.face === "face_up") === faceUp) out.push(l.iid);
    });
  });
  return out.length === cost ? out : null;
}
function punkTry(b, input, tapped, owner) {
  try {
    var clone = JSON.parse(JSON.stringify(b));
    if (tapped) clone[owner || (S.punkWaiting && S.punkWaiting.owner) || clone.active_player].tapped = tapped.slice();
    var r = punkEngine().step(clone, input);
    return r;
  } catch (e) { return null; }
}
function punkCombos(arr, max, min) {
  var out = [];
  function rec(i, cur) {
    if (cur.length >= (min || 0)) out.push(cur.slice());
    if (cur.length >= max) return;
    for (var j = i; j < arr.length; j++) { cur.push(arr[j]); rec(j + 1, cur); cur.pop(); }
  }
  rec(0, []);
  return out.slice(0, 200);
}
function punkCandidates(b, w, pid) {
  var E = punkEngine();
  if (!w) return [];
  var z = b[pid].zones;
  var cands = []; /* {input, tapped, bonus} */
  function add(input, tapped, bonus) { cands.push({ input: input, tapped: tapped || null, bonus: bonus || 0 }); }
  if (w.step === "choose_gig_die") {
    var order = [4, 6, 8, 10, 12, 20].filter(function (d) { return w.available.indexOf(d) >= 0; });
    return [{ input: { step: "choose_gig_die", sides: order[0] }, tapped: null, bonus: 0 }];
  }
  if (w.step === "effect_choice") {
    var ch = w.choice_needed;
    if (ch.kind === "confirm_optional") {
      add({ step: "effect_choice_response", response: { accept: true } }, null, 2);
      add({ step: "effect_choice_response", response: { accept: false } });
    } else if (ch.kind === "choose_amount") {
      for (var a = ch.min; a <= ch.max; a++) if (!(ch.exclude_zero && a === 0))
        add({ step: "effect_choice_response", response: { amount: a } });
    } else if (ch.kind === "choose_card_type") {
      ch.options.forEach(function (t) { add({ step: "effect_choice_response", response: { card_type: t } }); });
    } else if (ch.kind === "acknowledge_reveal") {
      add({ step: "effect_choice_response", response: {} });
    } else if (ch.kind === "choose_units" || ch.kind === "choose_from_top_n") {
      var avail = ch.available_iids || ch.eligible_iids || [];
      punkCombos(avail, ch.take_up_to, ch.take_min || 0).forEach(function (sel) {
        add({ step: "effect_choice_response", response: { selected_iids: sel } }, null, sel.length);
      });
    } else {
      (ch.available_iids || []).forEach(function (iid) {
        add({ step: "effect_choice_response", response: { iid: iid } });
      });
      if (ch.optional) add({ step: "effect_choice_response", response: { iid: null } });
    }
  } else if (w.step === "defensive_step") {
    add({ step: "pass_defensive" });
    (w.blocker_iids || []).forEach(function (iid) { add({ step: "blocker", iid: iid }, null, 5); });
    if (w.can_call_legend) {
      var fd = z.legends.filter(function (l) { return l.face !== "face_up"; });
      if (fd.length) add({ step: "call_legend_defensive", iid: fd[rnd(fd.length)].iid }, null, 3);
    }
    (w.interrupt_castable_iids || []).forEach(function (iid) {
      add({ step: "play_card_interrupt_cast", iid: iid }, null, 8);
    });
    (w.interrupt_spendable_iids || []).forEach(function (o) {
      add({ step: "activate_asset_spend", iid: o.iid, ability_idx: o.ability_idx }, null, 6);
    });
  } else if (w.step === "attacker_interrupt_step") {
    add({ step: "pass_attacker_interrupt" });
    (w.interrupt_spendable_iids || []).forEach(function (o) {
      add({ step: "activate_asset_spend", iid: o.iid, ability_idx: o.ability_idx }, null, 6);
    });
  } else if (w.step === "choose_gig_to_steal") {
    punkCombos(w.available_iids, w.count, w.count).forEach(function (sel) {
      if (sel.length === w.count) add({ step: "choose_gig_to_steal", iids: sel });
    });
  } else if (w.step === "main_phase") {
    if (pid === "p2" && (S.punkBotActions || 0) > 40) return [{ input: { step: "end_turn" }, tapped: null, bonus: 0 }];
    add({ step: "end_turn" }, null, -30);
    if (!b[pid].sold_card_this_turn) z.hand.forEach(function (r) {
      var ec = E.CARDS.filter(function (c) { return c.number === r.card_id; })[0];
      if (ec && ec.eddie) add({ step: "sell_card", iid: r.iid }, null,
        (ec.name.indexOf("Memory Relapse") >= 0 || ec.name.indexOf("Overwatch") >= 0) ? -60 : 12 - (ec.cost || 0));
    });
    z.hand.forEach(function (r) {
      var ec = E.CARDS.filter(function (c) { return c.number === r.card_id; })[0];
      if (!ec) return;
      var cost = 0;
      try { cost = E.effectivePlayCost(b, pid, r, ec); } catch (e) {}
      var tapped = punkBotTapped(b, pid, cost);
      if (!tapped) return;
      if (ec.type === "Gear") {
        z.field.concat(z.legends.filter(function (l) { return l.face === "face_up"; }))
          .forEach(function (h) {
            add({ step: "play_card", iid: r.iid, equip_to: h.iid }, tapped, 20 + (ec.power || 0) * 4);
          });
      } else {
        add({ step: "play_card", iid: r.iid }, tapped,
          ec.type === "Unit" ? 25 + (ec.power || 0) * 5 : 18);
      }
    });
    if (!b[pid].called_legend_this_turn) {
      var fd2 = z.legends.filter(function (l) { return l.face !== "face_up"; });
      var cc = 1; try { cc = E.legendCallCost(b, pid); } catch (e) {}
      var tapC = punkBotTapped(b, pid, cc);
      if (fd2.length && tapC) add({ step: "call_legend", iid: fd2[rnd(fd2.length)].iid }, tapC, 16);
    }
    z.legends.filter(function (l) { return l.face === "face_up"; }).forEach(function (l) {
      var cost = 99; try { cost = E.goSoloCost(b, pid, l); } catch (e) {}
      var tapped = punkBotTapped(b, pid, cost); /* Go Solo: la Legend può pagare se stessa */
      if (tapped) add({ step: "play_legend_solo", iid: l.iid }, tapped, 30);
    });
    (w.spend_activatable_iids || []).forEach(function (o) {
      add({ step: "activate_anytime_spend", iid: o.iid, ability_idx: o.ability_idx }, null, 14);
    });
    (w.attackable || []).forEach(function (iid) {
      var t = (w.attack_targets || {})[iid] || {};
      if (t.gigs) add({ step: "declare_attack", attacker_iid: iid, target: { kind: "gigs" } }, null, 45);
      (t.unit_iids || []).forEach(function (tid) {
        add({ step: "declare_attack", attacker_iid: iid, target: { kind: "unit", iid: tid } }, null, 35);
      });
    });
  }
  return cands;
}
/* v46 eval pro: Gig non lineari, coppie Pepe, minaccia pronta avversaria,
   riserva 1 eddie (Overwatch/Jackie/Call), mano di qualità, Lag scontato. */
function punkScore2(b, pid) {
  var oppPid = pid === "p1" ? "p2" : "p1", E = punkEngine();
  if (b.winner) return b.winner === pid ? 100000 : -100000;
  function side(p) {
    var z = b[p].zones;
    var sc = z.gigs.reduce(function (s, g) { return s + g.value; }, 0);
    var counts = {}; z.gigs.forEach(function (g) { counts[g.value] = (counts[g.value] || 0) + 1; });
    var pairs = Object.keys(counts).filter(function (k) { return counts[k] >= 2; }).length;
    var pow = 0, readyPow = 0, blockers = 0, stealPotential = 0;
    z.field.forEach(function (r) {
      var v = 0; try { v = E.applyStaticPower(b, p, r, {}); } catch (e) {}
      var kw = []; try { kw = E.effectiveKeywords(b, p, r) || []; } catch (e) {}
      var lag = r.entered_play_turn === b.turn_number && kw.indexOf("ADRENALINE") < 0 && !r.from_solo;
      pow += v * (lag ? 0.55 : 1) + (r.equipped_gear || []).length * 3;
      if (r.state === "ready" && !lag) {
        readyPow += v;
        if (v > 0) stealPotential += 1 + Math.floor(v / 10);
      }
      if (kw.indexOf("BLOCKER") >= 0 && r.state === "ready")
        blockers += 10 + Math.min(Math.max(v, 0), 8) * 2;
      (r.equipped_gear || []).forEach(function (g) {
        var nm = punkNameOf(b, g.iid);
        if (nm.indexOf("Overwatch") >= 0) pow += 14;
      });
    });
    var readyRes = punkReadyCount(b, p);
    var handQ = 0;
    z.hand.forEach(function (r) {
      /* La mano avversaria è informazione nascosta: conta solo quante
         carte ha, mai quali sono. */
      if (p !== pid) { handQ += 4; return; }
      var nm = punkNameOf(b, r.iid);
      if (nm.indexOf("Memory Relapse") >= 0) handQ += 9;
      else if (nm.indexOf("Overwatch") >= 0) handQ += 8;
      else handQ += 4;
    });
    var gigVal = [0, 130, 270, 420, 580, 760, 1010, 1400][Math.min(7, z.gigs.length)];
    var race = z.gigs.length + stealPotential >= 7 ? 95 :
               z.gigs.length + stealPotential >= 6 ? 38 : 0;
    return gigVal + sc * 10 + pairs * 26 + pow * 7 + readyPow * 3.2 +
      blockers + race + z.field.length * 14 + handQ +
      Math.min(readyRes, 3) * 5 + (readyRes >= 1 ? 12 : 0) +
      z.legends.filter(function (l) { return l.face === "face_up"; }).length * 12 +
      z.eddies.length * 3;
  }
  var mine = side(pid), theirs = side(oppPid);
  /* Rischio: se l'avversario ha già 6 Gig e attaccanti pronti, penalità extra. */
  var oz = b[oppPid].zones;
  if (oz.gigs.length >= 6) theirs += 180;
  if (b[pid].zones.gigs.length >= 6) mine += 180;
  return mine - theirs;
}
function punkProBonus(b, w, pid, c) {
  var z = b[pid].zones, bonus = c.bonus || 0, inp = c.input;
  var nm = inp.iid ? punkNameOf(b, inp.iid) :
    (inp.attacker_iid ? punkNameOf(b, inp.attacker_iid) : "");
  if (inp.step === "sell_card") {
    if (nm.indexOf("Memory Relapse") >= 0 || nm.indexOf("Overwatch") >= 0) bonus -= 90;
    if (z.eddies.length + 1 === 7) bonus += 34;          /* vendere a 7 */
    if (z.eddies.length + 1 > 8) bonus -= 18;
  }
  if (inp.step === "play_card" || inp.step === "call_legend") {
    var left = punkReadyCount(b, pid) - ((c.tapped || []).length);
    var owReady = z.field.concat(z.legends).some(function (r) {
      return r.state === "ready" && (r.equipped_gear || []).some(function (g) {
        return punkNameOf(b, g.iid).indexOf("Overwatch") >= 0; }); });
    if (owReady && left >= 1) bonus += 16;               /* 1 eddie aperto */
    if (owReady && left < 1) bonus -= 22;
    if (inp.step === "call_legend" && b.turn_number <= 4) bonus += 14; /* Call presto */
  }
  if (inp.step === "declare_attack" && inp.target && inp.target.kind === "gigs") {
    if (nm.indexOf("Pepe") >= 0) {
      var counts = {}; z.gigs.forEach(function (g) { counts[g.value] = (counts[g.value] || 0) + 1; });
      if (Object.keys(counts).some(function (k) { return counts[k] >= 2; })) bonus += 30;
    }
    bonus += 10;
  }
  if (inp.step === "end_turn") bonus -= 6;
  return bonus;
}
/* v80: un attacco non vale per la posizione prima della difesa.
   Risolviamo la finestra difensiva e le scelte collegate: chi difende
   sceglie la risposta pubblica migliore per sé (passare o bloccare),
   così attaccare dentro un Blocker che uccide l'attaccante viene
   valutato per l'esito reale, non per il Gig sperato. Le carte Quick
   nascoste in mano avversaria non vengono lette: niente chiaroveggenza. */
function punkResolvedValue(b, w, pid, depth, deadline) {
  if (!w || b.winner || depth <= 0 || Date.now() > deadline)
    return punkScore2(b, pid);
  if (w.step === "main_phase") {
    if (w.owner !== pid) return punkScore2(b, pid);
    /* Normalizza il confronto: ogni linea viene valutata all'inizio
       del turno avversario, dopo il suo Gig, non a metà del proprio. */
    var endR = punkTry(b, { step: "end_turn" }, null, pid);
    return endR ? punkResolvedValue(endR.board, endR.waitingFor, pid,
      depth - 1, deadline) : punkScore2(b, pid);
  }
  var owner = w.owner;
  var cands = punkCandidates(b, w, owner);
  if (w.step === "defensive_step" && owner !== pid)
    cands = cands.filter(function (c) {
      return c.input.step === "pass_defensive" || c.input.step === "blocker";
    });
  if (w.step === "effect_choice" && w.choice_needed &&
      w.choice_needed.kind === "choose_amount" && cands.length > 2)
    cands = cands.filter(function (c) {
      return Math.abs(c.input.response.amount) ===
        Math.max(Math.abs(w.choice_needed.min), Math.abs(w.choice_needed.max));
    });
  if (cands.length > 10) cands = cands.slice(0, 10);
  var best = owner === pid ? -Infinity : Infinity, found = false;
  cands.forEach(function (c) {
    var r = punkTry(b, c.input, c.tapped, owner);
    if (!r) return;
    found = true;
    var v = punkResolvedValue(r.board, r.waitingFor, pid, depth - 1, deadline) +
      (owner === pid ? (c.bonus || 0) * 0.2 : -(c.bonus || 0) * 0.2);
    if (owner === pid ? v > best : v < best) best = v;
  });
  return found ? best : punkScore2(b, pid);
}
function punkCandidateValue(b, w, pid, c, r, mode, deadline) {
  var base = punkScore2(r.board, pid) + punkProBonus(b, w, pid, c);
  if (mode !== "v80" || !r.waitingFor)
    return base;
  var step = c.input.step;
  if (step === "declare_attack" || step === "end_turn" ||
      step === "blocker" || step === "pass_defensive")
    return punkResolvedValue(r.board, r.waitingFor, pid, 8, deadline) +
      punkProBonus(b, w, pid, c) * 0.35;
  /* Le altre mosse restano valutate subito per velocità. */
  return base;
}
var PUNK_BOT_MODE = "v80"; /* "v45"/"v46" solo per A/B nei test */
function punkChooseFor(b, w, pid, mode) {
  var cands = punkCandidates(b, w, pid);
  if (!cands.length) return null;
  if (cands.length === 1) return cands[0];
  var scored = [], chooseDeadline = Date.now() + 750;
  cands.forEach(function (c) {
    var r = punkTry(b, c.input, c.tapped, pid);
    if (!r) return;
    var base = (mode === "v45" ? punkScore(r.board, pid) + (c.bonus || 0)
                               : punkCandidateValue(b, w, pid, c, r, mode,
                                   chooseDeadline));
    scored.push({ c: c, r: r, base: base });
  });
  if (!scored.length) return null;
  scored.sort(function (a, b2) { return b2.base - a.base; });
  if (mode === "v45" || w.step !== "main_phase") return scored[0].c;
  /* Beam search sul resto del turno: sequenze sell→play→Call→attack,
     scelte effetto incluse; budget tempo per iPad. */
  var deadline = chooseDeadline;
  var top = scored.slice(0, mode === "v80" ? 6 : 9), best = null, bestVal = -Infinity;
  top.forEach(function (entry) {
    var beam = [{ board: entry.r.board, waiting: entry.r.waitingFor, val: entry.base }];
    for (var depth = 0; depth < 7; depth++) {
      var next = [], expanded = false;
      for (var i = 0; i < beam.length; i++) {
        var node = beam[i];
        if (!node.waiting || node.waiting.owner !== pid ||
            node.waiting.step === "defensive_step" ||
            node.waiting.step === "attacker_interrupt_step" ||
            Date.now() > deadline) { next.push(node); continue; }
        var cs = punkCandidates(node.board, node.waiting, pid);
        var local = [];
        cs.forEach(function (c2) {
          var r2 = punkTry(node.board, c2.input, c2.tapped, pid);
          if (!r2) return;
          local.push({ board: r2.board, waiting: r2.waitingFor,
            val: punkCandidateValue(node.board, node.waiting, pid, c2, r2,
              mode, deadline) });
        });
        if (!local.length) { next.push(node); continue; }
        expanded = true;
        local.sort(function (a, b2) { return b2.val - a.val; });
        next = next.concat(local.slice(0, 3));
      }
      next.sort(function (a, b2) { return b2.val - a.val; });
      beam = next.slice(0, 4);
      if (!expanded || Date.now() > deadline) break;
    }
    var val = Math.max.apply(null, beam.map(function (n) { return n.val; }));
    /* lieve preferenza per il valore immediato: niente piani fragili */
    val = val * 0.82 + entry.base * 0.18;
    if (val > bestVal) { bestVal = val; best = entry.c; }
  });
  return best || scored[0].c;
}
function punkBotChoose() {
  var b = S.punkBoard, w = S.punkWaiting;
  if (!w || w.owner !== "p2") return null;
  return punkChooseFor(b, w, "p2", PUNK_BOT_MODE);
}
function punkBotStep() {
  var choice = punkBotChoose();
  if (!choice) { log("Bot: nessuna mossa valida, passa."); return punkStep({ step: "end_turn" }); }
  S.punkBotActions = (S.punkBotActions || 0) + 1;
  if (S.punkWaiting && S.punkWaiting.step === "main_phase" &&
      choice.input.step === "end_turn") S.punkBotActions = 0;
  return punkStep(choice.input, choice.tapped);
}
function punkScheduleBot() {
  if (typeof document !== "undefined" && simPhonePortrait()) { VIS.portraitPaused = true; return; }
  if (typeof window === "undefined") { punkBotStep(); return; }
  if (botTimer) return;
  VIS.playing = true;
  botTimer = setTimeout(function () {
    botTimer = null;
    if (!S || !S.punkBoard || S.over) return;
    if (VIS.paused) { renderSim(); return; }
    if (!S.punkWaiting || S.punkWaiting.owner !== "p2") { VIS.playing = false; renderSim(); return; }
    var choice = punkBotChoose();
    if (!choice) { punkStep({ step: "end_turn" }); return; }
    /* Fase 1: intenzione dichiarata, carta sorgente evidenziata. */
    var ev = punkIntent(choice.input, choice.tapped);
    if (ev) { setVisCurrent(ev, 1500); renderSim();
      var src = rectNowUid(ev.uid); if (src) pulseEl(src.el); }
    /* Fase 2: esecuzione animata. */
    botTimer = setTimeout(function () {
      botTimer = null;
      if (!S || S.over || VIS.paused) { renderSim(); return; }
      S.punkBotActions = (S.punkBotActions || 0) + 1;
      if (S.punkWaiting && S.punkWaiting.step === "main_phase" &&
          choice.input.step === "end_turn") S.punkBotActions = 0;
      punkStep(choice.input, choice.tapped);
    }, ev ? 1150 : 150);
  }, 1500); /* pausa leggibile tra un'azione e l'altra */
  renderSim();
}

/* ---------- Effetti: parsing e risoluzione ---------- */
function triggerSegment(card, trigger) {
  var lines = (card.effect || "").split("\n");
  var out = [];
  var active = false;
  lines.forEach(function (line) {
    var m = line.match(/^\{([^}]+)\}\s*(.*)$/);
    var inline = line.match(new RegExp("\\{" + trigger + "\\}\\s*(.*)$", "i"));
    if (inline && (!m || m[1].toLowerCase() !== trigger.toLowerCase())) {
      // Es. "{Quick} 1 €$, {Spend} Discard 1..." (Overwatch)
      active = true;
      if (inline[1]) out.push(inline[1]);
    } else if (m) {
      active = m[1].toLowerCase() === trigger.toLowerCase();
      if (active && m[2] && !/^\(/.test(m[2])) out.push(m[2]);
    } else if (active) out.push(line);
  });
  return out.join("\n").trim();
}
function programText(card) {
  var lines = (card.effect || "").split("\n").filter(function (line) {
    return !/^\{(Go Solo|Blocker|Adrenaline|Sell)\}/.test(line) && !/^\(/.test(line) &&
           !/^\[Flavour/.test(line) && !/^"/.test(line);
  });
  return lines.map(function (l) { return l.replace(/^\{Quick\}\s*/, ""); }).join("\n").trim();
}
function evalCondition(cond, p) {
  var pl = S.players[p], rv = S.players[opp(p)];
  cond = cond.toLowerCase();
  if (/street cred\) is an even/.test(cond) || /☆.*even/.test(cond)) return streetCred(p) % 2 === 0;
  if (/more ☆/.test(cond)) return streetCred(p) > streetCred(opp(p));
  if (/less ☆/.test(cond)) return streetCred(p) < streetCred(opp(p));
  if (/gig with 8\+/.test(cond)) return pl.gigs.some(function (g) { return g.value >= 8; });
  if (/value-pair/.test(cond)) return valuePairs(p) > 0;
  if (/min gig/.test(cond)) return hasMinGig(p);
  if (/rival controls more gigs/.test(cond)) return rv.gigs.length > pl.gigs.length;
  if (/rival controls at least 2 (more )?gigs/.test(cond)) return rv.gigs.length >= pl.gigs.length + 2;
  if (/fixer area is empty/.test(cond)) return pl.fixer.length === 0;
  if (/even value and a gig with an odd/.test(cond)) {
    return pl.gigs.some(function (g) { return g.value % 2 === 0; }) &&
           pl.gigs.some(function (g) { return g.value % 2 === 1; });
  }
  if (/2 or more gigs with different values/.test(cond)) {
    var vals = {}; pl.gigs.forEach(function (g) { vals[g.value] = 1; });
    return Object.keys(vals).length >= 2;
  }
  return null; // sconosciuta
}
/* Trasforma una frase di effetto in step eseguibili. null = non automatizzata. */
function parseSentence(sentence, p, sourceUid) {
  var s = sentence.trim().replace(/\.$/, "");
  var m;
  if (!s) return [];
  if (/^\(/.test(s) || /^\[Flavour/.test(s) || /^"/.test(s)) return [];
  if (/^you can only call/i.test(s)) return [];
  // Condizionali semplici
  m = s.match(/^If (.+?), (.+)$/i);
  if (m && !/choose/i.test(m[2])) {
    var cond = evalCondition(m[1], p);
    if (cond === false) return [{ kind: "log", text: "Condizione non soddisfatta: " + s }];
    if (cond === true) return parseSentence(m[2], p, sourceUid);
  }
  m = s.match(/^Then,? if (.+?), (.+)$/i);
  if (m) {
    var c2 = evalCondition(m[1], p);
    if (c2 === false) return [];
    if (c2 === true) return parseSentence(m[2], p, sourceUid);
  }
  if ((m = s.match(/^Draw (\d+)$/i))) return [{ kind: "draw", p: p, n: +m[1] }];
  if (/^draw 1$/i.test(s)) return [{ kind: "draw", p: p, n: 1 }];
  if ((m = s.match(/^Trash (\d+)$/i))) return [{ kind: "mill", p: p, n: +m[1] }];
  if ((m = s.match(/^Add an? (\w+) from among them to your hand$/i)))
    return [{ kind: "addFromMilled", p: p, type: m[1] }];
  if ((m = s.match(/^Add 1 BRAINDANCE Program from your trash to your hand$/i)))
    return [{ kind: "addFromTrash", p: p, braindance: true }];
  if ((m = s.match(/^Search the top (\d+) cards of your deck$/i)))
    return [{ kind: "searchTop", p: p, n: +m[1] }];
  if (/^Add 1 to your hand$/i.test(s)) return []; // gestito da searchTop
  if (/^Bottom-deck the rest$/i.test(s)) return [];
  if ((m = s.match(/^Defeat a rival Unit with power (\d+) or less$/i)))
    return [{ kind: "target", p: p, filter: { side: "rival", zone: "field", maxPower: +m[1] }, action: "defeat", label: s }];
  if (/^Defeat a rival Unit$/i.test(s))
    return [{ kind: "target", p: p, filter: { side: "rival", zone: "field" }, action: "defeat", label: s }];
  if (/^Defeat a spent Unit$/i.test(s))
    return [{ kind: "target", p: p, filter: { side: "any", zone: "field", spentOnly: true }, action: "defeat", label: s }];
  if (/^Defeat a Unit$/i.test(s))
    return [{ kind: "target", p: p, filter: { side: "any", zone: "field" }, action: "defeat", label: s }];
  if ((m = s.match(/^Defeat a rival Gear with power (\d+) or less$/i)))
    return [{ kind: "target", p: p, filter: { side: "rival", zone: "gear", maxPower: +m[1] }, action: "defeatGear", label: s }];
  if (/^Defeat a rival Unit with less power than a friendly Unit$/i.test(s))
    return [{ kind: "target", p: p, filter: { side: "rival", zone: "field", lessThanFriendly: true }, action: "defeat", label: s }];
  if ((m = s.match(/^Give a friendly Unit \+(\d+) power this turn$/i)))
    return [{ kind: "target", p: p, filter: { side: "friendly", zone: "field" }, action: "tempPow", amount: +m[1], label: s }];
  if ((m = s.match(/^Give a rival Unit -(\d+) power this turn$/i)))
    return [{ kind: "target", p: p, filter: { side: "rival", zone: "field" }, action: "tempPow", amount: -+m[1], label: s }];
  if ((m = s.match(/^Give all rival Units -(\d+) power this turn$/i)))
    return [{ kind: "allTempPow", p: p, side: "rival", amount: -+m[1] }];
  if ((m = s.match(/^Give this Unit \+(\d+) power this turn$/i)))
    return [{ kind: "selfTempPow", p: p, uid: sourceUid, amount: +m[1] }];
  if ((m = s.match(/^Spend a rival Unit with cost (\d+) or less$/i)))
    return [{ kind: "target", p: p, filter: { side: "rival", zone: "field", maxCost: +m[1] }, action: "spend", label: s }];
  if (/^Spend a rival Unit$/i.test(s))
    return [{ kind: "target", p: p, filter: { side: "rival", zone: "field" }, action: "spend", label: s }];
  if (/^Spend all rival Units$/i.test(s)) return [{ kind: "spendAll", p: p, side: "rival" }];
  if (/^Then, defeat a spent Unit$/i.test(s))
    return [{ kind: "target", p: p, filter: { side: "any", zone: "field", spentOnly: true }, action: "defeat", label: s }];
  if ((m = s.match(/^(Increase|Decrease|Adjust) a Gig by up to (\d+)$/i)))
    return [{ kind: "gigAdjust", p: p, mode: m[1].toLowerCase(), amount: +m[2], label: s }];
  if (/^Bottom-deck a Rival's lowest-power Unit/i.test(s))
    return [{ kind: "bottomLowest", p: p }];
  if ((m = s.match(/^Bottom-deck a rival Unit with power (\d+)$/i)))
    return [{ kind: "target", p: p, filter: { side: "rival", zone: "field", maxPower: +m[1] }, action: "bottom", label: s }];
  if (/^Bottom-deck all rival Units with power 0$/i.test(s))
    return [{ kind: "bottomAllZero", p: p }];
  if (/^A rival Unit can't attack until your next turn$/i.test(s) ||
      /^A Unit can't attack until your next turn$/i.test(s))
    return [{ kind: "target", p: p, filter: { side: "rival", zone: "field" }, action: "cantAttack", label: s }];
  if (/^Each player defeats one of their Units$/i.test(s))
    return [{ kind: "eachDefeatOwn", p: p }];
  if (/^Sell the top card of your deck$/i.test(s)) return [{ kind: "sellTop", p: p }];
  if (/^Each player discards their hand and may draw 5$/i.test(s))
    return [{ kind: "discardHandsDraw", p: p, n: 5 }];
  if ((m = s.match(/^Play up to (\d+) Units with cost (\d+) or less from your trash for free$/i)))
    return [{ kind: "playFromTrash", p: p, count: +m[1], maxCost: +m[2] }];
  if (/^You may set a Gig's value to the value of another Gig$/i.test(s) ||
      /^Set a player's Gig to the same value as another player's Gig$/i.test(s))
    return [{ kind: "setGigValue", p: p, label: s }];
  if (/^Then, if you control a value-pair, draw 1$/i.test(s))
    return valuePairs(p) > 0 ? [{ kind: "draw", p: p, n: 1 }] : [];
  if (/^If you control a Gig with 8\+ value, draw 1$/i.test(s))
    return evalCondition("gig with 8+ value", p) ? [{ kind: "draw", p: p, n: 1 }] : [];
  if (/^Ready a friendly Unit$/i.test(s))
    return [{ kind: "target", p: p, filter: { side: "friendly", zone: "field", spentOnly: true }, action: "ready", label: s }];
  if (/^Steal a Gig$/i.test(s)) return [{ kind: "stealGig", p: p, count: 1 }];
  return null;
}
function parseEffectText(text, p, sourceUid, card) {
  var steps = [];
  var lines = text.split("\n").map(function (l) { return l.trim(); }).filter(Boolean);
  // Handler specifici per carta (GGR/RRG e meta principali)
  if (card && SPECIFIC[card.n]) {
    var spec = SPECIFIC[card.n](p, sourceUid, text);
    if (spec) return spec;
  }
  lines.forEach(function (line) {
    if (/choose one effect/i.test(line) || line.indexOf("//") >= 0) {
      var opts = line.split("//").map(function (o) {
        return o.replace(/.*choose one effect\.?/i, "").trim();
      }).filter(Boolean);
      if (opts.length > 1) {
        steps.push({
          kind: "choice", p: p, label: "Scegli un effetto (" + (card ? card.name : "") + ")",
          options: opts.map(function (o) {
            return { label: o, steps: parseSentences(o, p, sourceUid, card) };
          })
        });
        return;
      }
    }
    steps = steps.concat(parseSentences(line, p, sourceUid, card));
  });
  return steps;
}
function parseSentences(text, p, sourceUid, card) {
  var steps = [];
  var sentences = text.split(/\.\s+/).map(function (x) { return x.trim(); }).filter(Boolean);
  sentences.forEach(function (sentence) {
    var parsed = parseSentence(sentence, p, sourceUid);
    if (parsed === null) {
      steps.push({ kind: "manual", p: p, text: sentence + ".",
                   cardName: card ? card.name : "" });
    } else steps = steps.concat(parsed);
  });
  return steps;
}
function resolveEffectText(text, p, sourceUid, card) {
  if (!text) return;
  var steps = parseEffectText(text, p, sourceUid, card);
  S.queue = steps.concat(S.queue);
  processQueue();
}
function targetCandidates(p, filter) {
  var out = [];
  var sides = filter.side === "any" ? [0, 1] : [filter.side === "rival" ? opp(p) : p];
  sides.forEach(function (side) {
    var pl = S.players[side];
    if (filter.zone === "field") {
      pl.field.forEach(function (f) {
        var c = cardOf(f);
        if (filter.excludeUid && f.uid === filter.excludeUid) return;
        if (filter.maxPower != null && powerOf(side, f) > filter.maxPower) return;
        if (filter.maxCost != null && (c.cost || 0) > filter.maxCost) return;
        if (filter.spentOnly && !f.spent) return;
        if (filter.readyOnly && f.spent) return;
        if (filter.equipped && !(f.gear || []).length) return;
        if (filter.lessThanFriendly) {
          var best = Math.max.apply(null, S.players[p].field.map(function (x) { return powerOf(p, x); }).concat([0]));
          if (powerOf(side, f) >= best) return;
        }
        out.push({ side: side, uid: f.uid, label: c.name + " (" + powerOf(side, f) + "⚔" +
                   ", costo " + (c.cost || 0) + (f.spent ? ", spent" : "") + ")" +
                   (S.attack && S.attack.attackerUid === f.uid ? " — ATTACCANTE" : "") +
                   " — " + pname(side) });
      });
    } else if (filter.zone === "gear") {
      pl.field.forEach(function (f) {
        (f.gear || []).forEach(function (g) {
          var gc = CARDS[S.cards[g].n];
          if (filter.maxPower != null && (gc.power || 0) > filter.maxPower) return;
          out.push({ side: side, uid: g, hostUid: f.uid,
                     label: gc.name + " (su " + cardOf(f).name + ") — " + pname(side) });
        });
      });
    }
  });
  return out;
}
function applyTargetAction(step, cand) {
  var inst = findField(cand.side, cand.uid);
  if (step.action === "defeatGear") {
    var host = findField(cand.side, cand.hostUid);
    if (host) {
      host.gear = host.gear.filter(function (g) { return g !== cand.uid; });
      trashCard(cand.side, cand.uid);
      log(CARDS[S.cards[cand.uid].n].name + " è sconfitta.");
    }
    return;
  }
  if (!inst) return;
  if (step.action === "defeat") defeatUnit(cand.side, inst, "effetto");
  else if (step.action === "spend") { var wasReadySpend = !inst.spent; inst.spent = true; log(cardOf(inst).name + " viene spent."); onUnitSpent(cand.side, inst, wasReadySpend); }
  else if (step.action === "ready") { inst.spent = false; log(cardOf(inst).name + " torna ready."); }
  else if (step.action === "fightBonus") {
    inst.fightBonus = (inst.fightBonus || 0) + step.amount;
    log(cardOf(inst).name + " +" + step.amount +
        " potenza mentre combatte contro Unit rivali questo turno.");
  } else if (step.action === "tempPow") {
    inst.tempPow = (inst.tempPow || 0) + step.amount;
    log(cardOf(inst).name + " " + (step.amount >= 0 ? "+" : "") + step.amount +
        " potenza questo turno (ora " + powerOf(cand.side, inst) + ").");
  } else if (step.action === "bottom") {
    log(cardOf(inst).name + " va in fondo al deck.");
    removeFromField(cand.side, inst, "bottom");
  } else if (step.action === "cantAttack") {
    inst.cantAttackUntil = S.players[step.p].turns + 1;
    inst.cantAttackOwner = step.p;
    log(cardOf(inst).name + " non può attaccare fino al prossimo turno di " + pname(step.p) + ".");
  }
}
/* ---------- Cervello del bot: valutazione e scelte sensate ----------
   Il bot non "gioca tutto quello che può": valuta stato (Gig, race,
   Street Cred, Eddies, mano, campo, Legends, minacce), protegge le
   carte chiave, riserva risposte difensive e sceglie l'azione con
   utilità maggiore a ogni passo. Profili per archetipo dai Legends. */
var BOT_KEY_VALUE = {
  "MS01-001": 7, "MS01-005A": 5, "MS01-011": 7, "MS01-013": 4,
  "MS01-014": 5, "MS01-022": 7, "MS01-029": 7, "MS01-030": 7,
  "MS01-041": 8, "MS01-042": 7, "MS01-046": 6, "MS01-048": 6,
  "MS01-050": 5, "MS01-067": 5, "MS01-068": 5, "MS01-069": 5,
  "MS01-072": 6, "MS01-073": 7, "MS01-074": 6, "MS01-079": 4,
  "MS01-080": 5, "MS01-082": 5, "MS01-086": 6, "MS01-088": 7,
  "MS01-089": 8, "MS01-093": 7, "MS01-098": 8, "MS01-100": 6,
  "MS01-102": 4, "MS01-103": 6, "MS01-105": 6, "MS01-106": 6,
  "MS01-117": 5, "MS01-118": 5, "MS01-123": 6, "MS01-131": 6,
  "MS01-132": 4, "MS01-133": 6, "MS01-134": 6, "MS01-135": 5,
  "MS01-136": 5, "MS01-137": 5, "MS01-138": 6, "MS01-140": 5,
  "SD01-001": 5, "SD01-012": 5, "SD02-013": 5, "MS01-038": 5,
  "MS01-039": 5, "MS01-040": 5, "SD01-011": 5
};
var BOT_REMOVAL = {
  "MS01-029": 1, "MS01-030": 1, "MS01-034": 1, "MS01-098": 1,
  "MS01-105": 1, "MS01-133": 1, "MS01-140": 1, "MS01-001": 1,
  "MS01-016": 1, "SD02-003": 1, "MS01-041": 1
};
var BOT_QUICK_DEFENSE = {
  "MS01-031": 1, "MS01-067": 1, "MS01-069": 1, "MS01-102": 1,
  "MS01-103": 1, "MS01-132": 1, "MS01-136": 1
};
function botProfile(p) {
  var codes = S.players[p].legends.map(function (l) { return l.n; });
  function has(n) { return codes.indexOf(n) >= 0; }
  if (has("MS01-106") && has("MS01-072"))
    return { name: "BGB Alt/Hanako/Jackie", aggro: 0.45, control: 0.9, gear: 0.3, gig: 0.9, program: 1 };
  if (has("MS01-073") && has("MS01-074"))
    return { name: "GGR Jackie/Padre/V", aggro: 0.6, control: 0.75, gear: 0.55, gig: 0.95, program: 0.5 };
  if (has("MS01-001") && has("SD02-013"))
    return { name: "RRG Adam/Saburo/V", aggro: 0.85, control: 0.65, gear: 0.6, gig: 0.6, program: 0.45 };
  if (has("MS01-001") && has("MS01-074"))
    return { name: "RRG Adam/Padre/V", aggro: 0.8, control: 0.7, gear: 0.6, gig: 0.75, program: 0.45 };
  if (has("MS01-001") && has("MS01-039"))
    return { name: "RYY Adam/River", aggro: 0.8, control: 0.45, gear: 1, gig: 0.5, program: 0.35 };
  if (has("MS01-040") && has("MS01-039"))
    return { name: "Rogue/River", aggro: 0.7, control: 0.5, gear: 0.9, gig: 0.55, program: 0.4 };
  if (has("SD01-012"))
    return { name: "V Corporate/River", aggro: 0.65, control: 0.65, gear: 0.8, gig: 0.6, program: 0.65 };
  return { name: "generico", aggro: 0.6, control: 0.6, gear: 0.6, gig: 0.6, program: 0.55 };
}
/* Livello bot: "pro" (default, linee Chicago/anti-GGR) o "classic"
   (euristica v31, per allenamento graduale e confronto A/B). */
function botPro(p) { return !(S && S.players[p] && S.players[p].botClassic); }
function botOvertimeNow() {
  return S && S.players[0].turns >= 7 && S.players[1].turns >= 7;
}
function botIsGGR(p) {
  var codes = S.players[p].legends.map(function (l) { return l.n; });
  return codes.indexOf("MS01-073") >= 0 && codes.indexOf("MS01-074") >= 0 &&
         codes.indexOf("MS01-005A") >= 0;
}
function botRivalIsGGR(p) { return botIsGGR(opp(p)); }
function botLegendColors(p) {
  return S.players[p].legends.map(function (l) { return CARDS[l.n].color; });
}
function botRivalBlue(p) {
  return botLegendColors(opp(p)).filter(function (c) { return c === "blue"; }).length >= 2;
}
function botRivalYellowRed(p) {
  var c = botLegendColors(opp(p));
  return c.filter(function (x) { return x === "yellow"; }).length >= 2 &&
         c.indexOf("red") >= 0;
}
function botOverwatchHosts(p) {
  return overwatchHostsAll(p).filter(function (f) { return !f.spent; });
}
/* Overwatch: host = Unit in campo, Legend Go Solo in campo o Legend scoperta
   in Legends area. Bersagli = Unit rivali spent (attaccante incluso: diventa
   spent dichiarando l'attacco, prima della finestra di reazione). */
function overwatchHostsAll(p) {
  var pl = S.players[p];
  return pl.field.concat(pl.legends.filter(function (l) {
    return l.faceUp && !l.removed && !l.inField;
  })).filter(function (f) {
    return (f.gear || []).some(function (g) { return S.cards[g].n === "MS01-093"; });
  });
}
function overwatchTargets(p) {
  return S.players[opp(p)].field.filter(function (f) { return f.spent && !f.isLegend; });
}
function overwatchDiscardOptions(p) {
  var targets = overwatchTargets(p);
  if (!targets.length) return [];
  var minCost = Math.min.apply(null, targets.map(function (t) {
    return cardOf(t).cost || 0;
  }));
  return S.players[p].hand.filter(function (id) {
    return (CARDS[S.cards[id].n].cost || 0) >= minCost;
  });
}
function overwatchStatus(p, hostUid) {
  var hosts = overwatchHostsAll(p);
  var host = hostUid ? hosts.filter(function (h) { return h.uid === hostUid; })[0]
                     : hosts.filter(function (h) { return !h.spent; })[0] || hosts[0];
  var targets = overwatchTargets(p);
  var discards = overwatchDiscardOptions(p);
  var st = { host: host || null, hosts: hosts, targets: targets,
             discards: discards, ok: false, reason: "" };
  if (!host) { st.reason = "nessun host con Overwatch"; return st; }
  if (host.spent) { st.reason = "host spent"; return st; }
  if (availableEddies(p, host.uid) < 1) {
    st.reason = "serve 1 €$ oltre allo spend dell'host"; return st;
  }
  if (!targets.length) { st.reason = "nessuna Unit spent rivale"; return st; }
  if (!discards.length) {
    var atk = S.attack && S.attack.p === opp(p)
      ? findField(opp(p), S.attack.attackerUid) : null;
    st.reason = "nessuno scarto di costo sufficiente" +
      (atk ? " per l'attaccante (costo " + (cardOf(atk).cost || 0) + ")" : "");
    return st;
  }
  st.ok = true;
  return st;
}
function startOverwatchPick(p, hostUid) {
  var st = overwatchStatus(p, hostUid);
  if (!st.ok) return st.reason;
  S.pending = { type: "pickCard", p: p,
    label: "Overwatch: scarta 1 carta (poi scegli la Unit spent da sconfiggere)",
    options: st.discards.map(function (id) {
      var dc = CARDS[S.cards[id].n].cost || 0;
      var names = st.targets.filter(function (t) {
        return (cardOf(t).cost || 0) <= dc;
      }).map(function (t) {
        return cardOf(t).name + " (costo " + (cardOf(t).cost || 0) + ")" +
          (S.attack && S.attack.attackerUid === t.uid ? " — attaccante" : "");
      }).join(", ");
      return { uid: id, label: CARDS[S.cards[id].n].name + " (costo " + dc +
               ") → sconfigge: " + names };
    }),
    action: "overwatchDiscard", hostUid: st.host.uid, cancel: true };
  if (S.attack) S.attack.waitingEffect = true;
  saveSim(); renderSim();
  return null;
}
function botJackieProtection(p) {
  return !!jackieProtectionLegend(p) && availableEddies(p) >= 1;
}
function botSpentMercLegends(p) {
  return S.players[p].legends.filter(function (l) {
    return !l.removed && !l.inField && l.spent &&
           /\bMerc\b/i.test(CARDS[l.n].traits || "");
  });
}
function botPepeReadyValue(p) {
  if (!valuePairs(p)) return 0;
  var merc = botSpentMercLegends(p);
  if (!merc.length) return 0;
  var v = Math.min(2, merc.length) * 5;
  if (merc.some(function (l) {
    return (l.gear || []).some(function (g) { return S.cards[g].n === "MS01-093"; });
  })) v += 7;
  if (merc.some(function (l) { return l.n === "MS01-005A" || l.n === "MS01-073"; })) v += 3;
  return v;
}
function botStealCount(pow) { return pow <= 0 ? 0 : 1 + Math.floor(pow / 10); }
function botCardValue(p, c) {
  if (!c) return 0;
  var v = BOT_KEY_VALUE[c.n] || 0;
  var kw = c.keywords || [];
  if (c.type === "Unit") {
    v += (c.power || 0) * 1.05 + (c.cost || 0) * 0.3;
    if (kw.indexOf("Blocker") >= 0) v += 3.2;
    if (innateAdrenaline(c)) v += 2.2;
    if (triggerSegment(c, "Play")) v += 2;
    if ((c.power || 0) >= 10) v += 2.5;
  } else if (c.type === "Gear") {
    v += (c.power || 0) * 1.5 + 1.5;
    if (kw.indexOf("Blocker") >= 0) v += 2.5;
    if (innateAdrenaline(c)) v += 2;
    if (triggerSegment(c, "Spend")) v += 3;
  } else if (c.type === "Program") {
    v += 4 + (c.cost || 0) * 0.25;
    if (BOT_REMOVAL[c.n]) v += 3;
    if (kw.indexOf("Quick") >= 0) v += 2.5;
  } else if (c.type === "Legend") {
    v += 5 + (c.power || 0) * 0.6;
  }
  if (kw.indexOf("Sell") >= 0) v += 0.4;
  return v;
}
function botUnitThreat(side, inst) {
  if (!inst) return 0;
  var c = cardOf(inst);
  var pow = powerOf(side, inst);
  var v = pow * 1.15 + (c.cost || 0) * 0.45 + (inst.gear || []).length * 2.2;
  v += (BOT_KEY_VALUE[c.n] || 0) * 0.55;
  if (hasKeyword(inst, "Blocker")) v += 3;
  if (inst.isLegend) v += 4;
  if (!inst.spent && pow > 0) v += 2 + (botStealCount(pow) - 1) * 4;
  if (inst.spent) v -= 1.2;
  if (c.n === "MS01-089" || c.n === "MS01-042" || c.n === "MS01-050") v += 3;
  if ((inst.gear || []).some(function (g) { return S.cards[g].n === "MS01-093"; })) v += 6;
  if (c.n === "MS01-011") v += 3.5; // Johnny: ready dopo fight vinto, batte Corpo
  if (c.n === "MS01-086") v += botPepeReadyValue(side) * 0.7;
  return Math.max(0, v);
}
function botFieldThreat(side) {
  return S.players[side].field.reduce(function (s, f) {
    return s + botUnitThreat(side, f);
  }, 0);
}
function botRace(p) {
  var mine = S.players[p].gigs.length, theirs = S.players[opp(p)].gigs.length;
  return {
    mine: mine, theirs: theirs,
    /* Se il rivale inizia il prossimo turno a 7 Gig vince: a 6 Gig
       guadagna il settimo, quindi vanno rubati almeno theirs-5 Gig. */
    mustSteal: Math.max(0, theirs - 5),
    closeToWin: mine >= 5, defendLead: mine >= 6,
    behind: theirs - mine >= 2, ahead: mine - theirs >= 2
  };
}
function botEval(p) {
  var pl = S.players[p], rv = S.players[opp(p)];
  var v = (pl.gigs.length - rv.gigs.length) * 24;
  v += (streetCred(p) - streetCred(opp(p))) * 0.35;
  v += botFieldThreat(p) - botFieldThreat(opp(p));
  v += (pl.hand.length - rv.hand.length) * 2.6;
  v += (pl.eddies.length - rv.eddies.length) * 1.4;
  v += (pl.legends.filter(function (l) { return l.faceUp && !l.removed; }).length -
        rv.legends.filter(function (l) { return l.faceUp && !l.removed; }).length) * 1.8;
  if (pl.gigs.length >= 7) v += 500;
  if (rv.gigs.length >= 7) v -= 500;
  return v;
}
function botGigUtility(p, gigs) {
  var prof = botProfile(p);
  var counts = {}, vals = [];
  gigs.forEach(function (g) { counts[g.value] = (counts[g.value] || 0) + 1; vals.push(g.value); });
  var pairs = Object.keys(counts).filter(function (k) { return counts[k] >= 2; }).length;
  var v = gigs.length * 20 + vals.reduce(function (a, b) { return a + b; }, 0) * 0.32;
  if (botPro(p) && !botLegendColors(p).includes("blue")) {
    /* Soglie non lineari: il 6° Gig minaccia, il 7° chiude (overtime:
       chiude subito). Un umano forte prezza le soglie, non i Gig medi. */
    if (gigs.length >= 7) v += 55;
    else if (gigs.length === 6) v += 17;
    else if (gigs.length === 5) v += 6;
    if (botOvertimeNow() && gigs.length >= 6) v += 25;
  }
  v += pairs * (4 + prof.gig * 5);
  if (vals.indexOf(1) >= 0) v += prof.program > 0.7 ? 11 : 2.5;
  if (vals.some(function (x) { return x >= 8; })) v += 3;
  if (vals.some(function (x) { return x % 2 === 0; }) &&
      vals.some(function (x) { return x % 2 === 1; })) v += 2;
  var cred = vals.reduce(function (a, b) { return a + b; }, 0);
  if (cred % 2 === 0) v += 1.6; // Field Operator / Memory Relapse
  if (cred > streetCred(opp(p))) v += 1.5;
  return v;
}
function botChooseGig(p) {
  var pl = S.players[p];
  var dice = pl.fixer.slice();
  if (!dice.length) return null;
  /* d20 per ultimo, salvo sia l'unico rimasto. */
  var options = dice.length > 1 ? dice.filter(function (d) { return d !== 20; }) : dice;
  var best = null, bestScore = -1e9;
  options.forEach(function (die) {
    var total = 0;
    for (var value = 1; value <= die; value++) {
      total += botGigUtility(p, pl.gigs.concat([{ die: die, value: value }]));
    }
    var score = total / die;
    /* A parità di utilità preferisci conservare i dadi grandi per dopo,
       ma a fine partita il valore atteso/Street Cred conta di più. */
    score -= die * (pl.turns >= 5 ? 0.02 : 0.2);
    if (score > bestScore) { bestScore = score; best = die; }
  });
  return best;
}
function botBestGigAdjust(p, mode, amount) {
  var pl = S.players[p], best = null, bestGain = 0.01;
  var base = botGigUtility(p, pl.gigs);
  pl.gigs.forEach(function (g, idx) {
    for (var d = -amount; d <= amount; d++) {
      if (!d) continue;
      if (mode === "increase" && d < 0) continue;
      if (mode === "decrease" && d > 0) continue;
      var copy = pl.gigs.map(function (x, j) {
        return { die: x.die, value: j === idx ? Math.max(1, Math.min(x.die, x.value + d)) : x.value };
      });
      var gain = botGigUtility(p, copy) - base;
      if (gain > bestGain) { bestGain = gain; best = { idx: idx, delta: d, gain: gain }; }
    }
  });
  return best;
}
function botChoiceScore(p, opt) {
  var label = (opt.label || "").toLowerCase();
  var pl = S.players[p], rv = S.players[opp(p)];
  var race = botRace(p);
  var readyThreat = rv.field.filter(function (f) {
      return !f.spent && !(f.cantAttackUntil != null &&
        S.players[f.cantAttackOwner].turns < f.cantAttackUntil);
    })
    .reduce(function (m, f) { return Math.max(m, botUnitThreat(opp(p), f)); }, 0);
  var drawM = label.match(/pesca (\d+)|draw (\d+)/);
  if (drawM) return 4 + (+(drawM[1] || drawM[2])) * (pl.hand.length <= 3 ? 3.2 : 2.2);
  if (/spend una unit rivale|spend a rival/.test(label)) {
    var padreBonus = 0;
    if (botIsGGR(p)) {
      if (botOverwatchHosts(p).length && pl.hand.length) padreBonus += 4;
      if (pl.field.some(function (f) { return f.n === "MS01-011" && canAttack(p, f); })) padreBonus += 3;
      if (pl.hand.length <= 2) padreBonus -= 3;
    }
    return readyThreat ? 3 + readyThreat * 0.55 + padreBonus : -5;
  }
  if (/non può attaccare|can't attack/.test(label))
    return readyThreat ? 2.5 + readyThreat * 0.6 + (race.theirs >= 5 ? 4 : 0) : -5;
  if (/attaccare unit ready/.test(label)) {
    var killable = rv.field.some(function (f) {
      return !f.spent && pl.field.some(function (a) {
        return canAttack(p, a) && powerOf(p, a, { attacking: true }) > powerOf(opp(p), f);
      });
    });
    return killable ? 9 : 0.5;
  }
  if (/\+3 potenza|\+2 potenza/.test(label)) {
    var crosses = pl.field.some(function (a) {
      var pow = powerOf(p, a, { attacking: true });
      return canAttack(p, a) && botStealCount(pow + 3) > botStealCount(pow);
    });
    return crosses ? 9 : 4;
  }
  if (/go solo/.test(label)) {
    var solo = pl.legends.some(function (l) {
      var c = CARDS[l.n];
      return !l.removed && !l.inField && (c.keywords || []).indexOf("Go Solo") >= 0 &&
             availableEddies(p) >= Math.max(1, (c.cost || 99) - 2);
    });
    return solo ? 8 : -2;
  }
  if (/sconfitta in combattimento|protezione/.test(label))
    return pl.field.some(function (a) { return canAttack(p, a); }) ? 5 : 1;
  if (/bottom-deck.*potenza 0/.test(label))
    return rv.field.filter(function (f) { return powerOf(opp(p), f) === 0; }).length * 5;
  if (/-4 potenza|-5 potenza/.test(label))
    return rv.field.length ? 3 + rv.field.length * 1.5 : -3;
  return opt.score || 0;
}
function botPickTarget(step, cands) {
  var p = step.p;
  function score(cand) {
    var inst = findField(cand.side, cand.uid);
    if (step.action === "defeatGear") {
      var gc = CARDS[S.cards[cand.uid].n];
      var host = findField(cand.side, cand.hostUid);
      return botCardValue(p, gc) + (host ? botUnitThreat(cand.side, host) * 0.3 : 0);
    }
    if (!inst) return -99;
    var threat = botUnitThreat(cand.side, inst);
    var pow = powerOf(cand.side, inst);
    switch (step.action) {
      case "defeat": case "bottom": {
        if (cand.side === p) return -threat;
        var dv = threat + (hasKeyword(inst, "Blocker") && !inst.spent ? 4 : 0) +
          (!inst.spent && pow > 0 ? 2 : 0);
        if (inst.n === "MS01-011" || inst.n === "MS01-086") dv += 4;
        if ((inst.gear || []).some(function (g) { return S.cards[g].n === "MS01-093"; })) dv += 5;
        /* Jackie protection: il bersaglio sopravvive, ma forzi la rimozione
           di Jackie pagando 1: vale meno del kill pieno, non zero. */
        if (botJackieProtection(cand.side) && !inst.isLegend &&
            (pow >= 5 || (cardOf(inst).cost || 0) >= 5)) dv = dv * 0.45 + 4;
        return dv;
      }
      case "spend": case "spendCantReady": case "cantAttack":
        return threat + (hasKeyword(inst, "Blocker") ? 4 : 0) + (!inst.spent ? 3 : -6) +
          (inst.n === "MS01-011" || inst.n === "MS01-086" ? 4 : 0) +
          ((inst.gear || []).some(function (g) { return S.cards[g].n === "MS01-093"; }) ? 5 : 0) -
          (inst.cantAttackUntil != null &&
           S.players[inst.cantAttackOwner].turns < inst.cantAttackUntil ? 8 : 0);
      case "tempPow":
        if (step.amount > 0) {
          var atkPow = powerOf(cand.side, inst, { attacking: true });
          return (canAttack(cand.side, inst) ? 6 : -4) + threat * 0.4 +
            (botStealCount(atkPow + step.amount) > botStealCount(atkPow) ? 7 : 0);
        }
        return threat + (!inst.spent ? 3 : 0) +
          (botStealCount(pow + step.amount) < botStealCount(pow) ? 6 : 0);
      case "ready":
        return threat + (hasKeyword(inst, "Blocker") ? 4 : 0);
      case "adrenaline":
        return pow * 1.2 + (pow > 0 ? 4 : -6);
      case "attackReady": {
        var killable = S.players[opp(p)].field.some(function (t) {
          return !t.spent && powerOf(p, inst, { attacking: true }) > powerOf(opp(p), t);
        });
        return threat + (killable ? 8 : -4);
      }
      default: return threat;
    }
  }
  return cands.slice().sort(function (a, b) { return score(b) - score(a); })[0];
}

function adjustGig(p, gigIdx, delta, byPlayer) {
  var pl = S.players[p];
  var g = pl.gigs[gigIdx];
  if (!g) return;
  var old = g.value;
  g.value = Math.max(1, Math.min(g.die, g.value + delta));
  log("Gig d" + g.die + " di " + pname(p) + ": " + old + " → " + g.value + ".");
  if (byPlayer != null && byPlayer !== p) {
    // Meredith Stout: se un rivale modifica i tuoi Gig, recuperi dal trash.
    if (pl.field.some(function (f) { return f.n === "MS01-014"; }) && pl.trash.length) {
      var best = pl.trash.slice().sort(function (a, b) {
        return (CARDS[S.cards[b].n].cost || 0) - (CARDS[S.cards[a].n].cost || 0);
      })[0];
      pl.trash = pl.trash.filter(function (x) { return x !== best; });
      pl.hand.push(best);
      log("Meredith Stout: " + pname(p) + " aggiunge " + CARDS[S.cards[best].n].name + " dal trash alla mano.");
    }
  }
}
/* Furto Gig: l'ATTACCANTE sceglie quali Gig rubare (non il difensore),
   il trasferimento è IMMEDIATO nella stessa risoluzione e la Street Cred
   si ricalcola subito. Nessun limite a 7: si possono tenere più di 7 Gig;
   si vince iniziando il proprio turno con 7 o più.
   opts: {gorillaExtra, afterManual} */
function stealEligibleIdx(p, attackerInst, opts) {
  opts = opts || {};
  var rv = S.players[opp(p)], pl = S.players[p];
  var atkPow = attackerInst ? powerOf(p, attackerInst, { attacking: true }) : null;
  var idxs = [];
  rv.gigs.forEach(function (g, j) {
    if (opts.gorillaExtra &&
        pl.gigs.some(function (h) { return h.value === g.value; })) return;
    // Chrome Fang: fino al prossimo turno, le Unit rivali non rubano
    // Gig amici con valore superiore alla loro potenza.
    if (attackerInst && !attackerInst.isLegend && rv.stealProtect &&
        rv.stealProtect.untilTurn >= rv.turns && g.value > atkPow) return;
    // Westbrook Netrunner: le Legend rivali non rubano Gig con valore
    // inferiore alla loro potenza.
    if (attackerInst && attackerInst.isLegend && rv.legendStealProtect &&
        rv.legendStealProtect.untilTurn >= rv.turns && g.value < atkPow) return;
    idxs.push(j);
  });
  return idxs;
}
function performStealOne(p, idx, stolen) {
  var rv = S.players[opp(p)];
  var g = rv.gigs.splice(idx, 1)[0];
  if (!g) return null;
  S.players[p].gigs.push(g);
  stolen.push(g);
  log(pname(p) + " ruba un Gig d" + g.die + " (valore " + g.value +
      ") — ora " + S.players[p].gigs.length + " Gig, Street Cred " +
      streetCred(p) + "; " + pname(opp(p)) + " " + rv.gigs.length +
      " Gig, Street Cred " + streetCred(opp(p)) + ".");
  emitVis("steal", whoVerb(p, "Il bot ti ruba", "Rubi") + " un Gig d" + g.die +
    " (valore " + g.value + ") — Gig " + S.players[p].gigs.length + "–" +
    rv.gigs.length + ".", null, null, "gigs-" + p, !isBotSide(p));
  return g;
}
function finishSteal(p, attackerInst, stolen, opts) {
  opts = opts || {};
  if (stolen.length && attackerInst) {
    // 6th Street Recruits: rubare un d6 aumenta un Gig fino a 6.
    if (stolen.some(function (g) { return g.die === 6; }) &&
        S.players[p].field.some(function (f) { return f.n === "MS01-006"; })) {
      var own = S.players[p].gigs;
      var target = own.slice().sort(function (a, b) { return a.value - b.value; })[0];
      if (target) adjustGig(p, own.indexOf(target), 6, p);
    }
    // Wraith Marauders: ready un'altra Unit amica con potenza = valore Gig.
    var wraith = S.players[p].field.filter(function (f) { return f.n === "MS01-092"; })[0];
    if (wraith) {
      stolen.forEach(function (g) {
        var cand = S.players[p].field.filter(function (f) {
          return f.uid !== wraith.uid && f.spent && powerOf(p, f) === g.value;
        })[0];
        if (cand) { cand.spent = false; log("Wraith Marauders: " + cardOf(cand).name + " torna ready."); }
      });
    }
    // Rogue Amendiares (Unit): prima volta che un'altra Unit amica ruba
    // un Gig con valore inferiore alla sua potenza, ready 2 Eddies.
    var rogue = S.players[p].field.filter(function (f) { return f.n === "MS01-126"; })[0];
    if (rogue && attackerInst.uid !== rogue.uid && !S.players[p].rogueEddiesUsed &&
        stolen.some(function (g) { return g.value < powerOf(p, attackerInst, { attacking: true }); })) {
      S.players[p].rogueEddiesUsed = true;
      var readied = 0;
      S.players[p].eddies.forEach(function (e) {
        if (readied < 2 && e.spent) { e.spent = false; readied++; }
      });
      if (readied) log("Rogue Amendiares: " + readied + " Eddies tornano ready.");
    }
    // Gorilla Arms: prima volta che questa Unit ruba 1+ Gig nel turno,
    // ruba un Gig rivale con valore non condiviso da un Gig amico.
    if (!opts.gorillaExtra && attackerInst.gorillaTurn !== S.players[p].turns &&
        (attackerInst.gear || []).some(function (g) { return S.cards[g].n === "MS01-060"; }) &&
        findField(p, attackerInst.uid)) {
      attackerInst.gorillaTurn = S.players[p].turns;
      if (stealEligibleIdx(p, attackerInst, { gorillaExtra: true }).length) {
        log("Gorilla Arms: furto extra di un Gig con valore non condiviso.");
        return stealGigs(p, 1, attackerInst,
          { gorillaExtra: true, afterManual: opts.afterManual });
      }
    }
  }
  checkOvertime();
  if (opts.afterManual) S.pending = opts.afterManual;
  saveSim(); renderSim();
  return stolen.length;
}
/* Alt Cunningham: Mother of Daemons (MS01-042) — seconda abilità:
   "When a rival Unit would steal a Gig, you may discard 1 with cost
   equal to that Gig's value. If you do, the Gig isn't stolen."
   Interpretazioni letterali dichiarate:
   - una decisione per OGNI singolo Gig che sta per essere rubato
     (power 10+ = 2 tentativi separati; prevenire consuma quel tentativo,
     l'attaccante non sceglie un Gig sostitutivo oltre il conteggio);
   - Legend in Go Solo in campo RUBA come Unit (testo Go Solo: "play it
     as a ready Unit"), quindi il suo furto è prevenibile;
   - furto da effetto senza Unit attaccante (step stealGig, attackerInst
     null, es. Program/manual tool): il testo dice "rival Unit", quindi
     NON prevenibile;
   - Gorilla Arms / Appetite: è la Unit che ruba, prevenibile;
   - più copie di Alt in campo: una sola prevenzione per Gig (un solo
     scarto basta, il Gig non viene rubato);
   - Alt spent o equipaggiata o no: irrilevante, basta sia in campo;
   - scarto con costo ESATTAMENTE pari al valore del Gig (costo nullo
     non conta), va nel trash del difensore; non prevenire non paga nulla. */
function altDiscardOptions(d, value) {
  return S.players[d].hand.filter(function (id) {
    return CARDS[S.cards[id].n].cost === value;
  });
}
function altCanPrevent(p, attackerInst, gig) {
  return !!attackerInst && !!gig && altCountInField(opp(p)) > 0 &&
    altDiscardOptions(opp(p), gig.value).length > 0;
}
/* Valore dello scarto per il bot (duplicati in mano valgono meno). */
function botAltDiscardValue(d, id) {
  var c = CARDS[S.cards[id].n];
  var v = botCardValue(d, c);
  var dup = S.players[d].hand.filter(function (x) { return S.cards[x].n === c.n; }).length;
  if (dup >= 2) v *= 0.55;
  return v;
}
function botAltBestDiscard(d, value) {
  var opts = altDiscardOptions(d, value);
  if (!opts.length) return null;
  var best = null;
  opts.forEach(function (id) {
    var v = botAltDiscardValue(d, id);
    if (!best || v < best.value) best = { uid: id, value: v };
  });
  return best;
}
/* Quanto vale prevenire questo furto per il difensore (euristica bot,
   usata anche dal bot attaccante per prevedere la prevenzione umana). */
function altPreventBenefit(p, gig, remaining) {
  var d = opp(p);
  var benefit = 10 + gig.value * 0.6;
  if (S.players[p].gigs.length + 1 >= 7) benefit += 40;      // settimo Gig: critico
  else if (S.players[p].gigs.length + 1 === 6) benefit += 11;
  if (S.players[d].gigs.length >= 7) benefit += 18;          // tenere il totale vincente
  else if (S.players[d].gigs.length >= 6) benefit += 10;     // non scendere da 6
  if (S.players[d].gigs.length - S.players[p].gigs.length >= 2) benefit += 4;
  if (remaining > 1 && gig.value <= 2) benefit -= 3;         // non sprecare lo scarto sul Gig piccolo
  return benefit;
}
/* Decisione difensore bot: previene solo se il beneficio supera il valore
   della carta scartata più economica a costo esatto (+ margine).
   Ritorna uid da scartare o null. */
function botAltPreventDecision(p, gig, remaining) {
  var d = opp(p);
  if (!altCountInField(d) || !gig) return null;
  var best = botAltBestDiscard(d, gig.value);
  if (!best) return null;
  return altPreventBenefit(p, gig, remaining) > best.value + 2 ? best.uid : null;
}
function doAltPreventDiscard(d, discardUid, gig, attackerInst) {
  S.players[d].hand = S.players[d].hand.filter(function (x) { return x !== discardUid; });
  S.players[d].trash.push(discardUid);
  var dc = CARDS[S.cards[discardUid].n];
  log("Alt Cunningham: " + pname(d) + " scarta " + dc.name + " (costo " + dc.cost +
      " = valore del Gig) e previene il furto del Gig d" + gig.die + " (valore " +
      gig.value + ")" + (attackerInst ? " da parte di " + cardOf(attackerInst).name : "") +
      ". Il Gig resta a " + pname(d) + " (" + S.players[d].gigs.length + " Gig).");
  emitVis("steal", "Alt Cunningham: " + (isBotSide(d) ? "il bot scarta " : "scarti ") +
    dc.name + " e il Gig d" + gig.die + " (valore " + gig.value + ") non viene rubato.",
    null, null, "gigs-" + d, !isBotSide(d));
}
/* Guadagno atteso del bot attaccante per un Gig, tenendo conto di Alt:
   se il difensore prevedibilmente previene, il guadagno è solo forzare
   lo scarto; altrimenti il furto pieno. Così preferisce Gig non
   prevenibili, ma può forzare uno scarto costoso/chiave. */
function botStealGain(p, idx, remaining) {
  var rv = S.players[opp(p)], g = rv.gigs[idx];
  var mineAfter = S.players[p].gigs.concat([g]);
  var rivalAfter = rv.gigs.filter(function (x, k) { return k !== idx; });
  var gain = botGigUtility(p, mineAfter) - botGigUtility(p, S.players[p].gigs) +
    (botGigUtility(opp(p), rv.gigs) - botGigUtility(opp(p), rivalAfter)) * 0.9;
  if (botPro(p)) {
    /* Negare il min Gig/d4 a BBG spegne Pyramid/Alt/Chrome: spesso vale
       più di un Gig alto. Negare coppia avversaria e Gig 8+ a GRR. */
    if (g.die === 4 && g.value <= 2 && botRivalBlue(p)) gain += 8;
    if (g.value >= 8 && botLegendColors(opp(p)).indexOf("red") >= 0) gain += 3;
    var rvCounts = {};
    rv.gigs.forEach(function (x) { rvCounts[x.value] = (rvCounts[x.value] || 0) + 1; });
    if (rvCounts[g.value] >= 2) gain += 3.5; // rompe coppia Pepe/Hanako
  }
  var attackerProbe = { uid: "__probe__" };
  if (altCanPrevent(p, attackerProbe, g)) {
    if (botPro(p) && !S.players[opp(p)].isBot) {
      /* Contro l'umano il bot NON legge la mano: stima probabilistica
         della prevenzione Alt in base alle carte in mano. */
      var prob = Math.min(0.75, 0.18 + rv.hand.length * 0.09);
      gain = gain * (1 - prob) + (4 + g.value * 0.5) * prob;
    } else {
      var discardUid = botAltPreventDecision(p, g, remaining);
      if (discardUid)
        gain = botAltDiscardValue(opp(p), discardUid) * 0.75 + 1;
    }
  }
  return gain;
}
/* Un tentativo di furto su un Gig specifico. Ritorna "pending" se il
   difensore umano deve decidere (pending altPrevent, remaining include
   ancora questo tentativo), altrimenti "done" (remaining decrementato). */
function attemptStealOne(state, idx, attackerInst) {
  var p = state.p, d = opp(p);
  var gig = S.players[d].gigs[idx];
  if (!gig) { state.remaining--; return "done"; }
  if (altCanPrevent(p, attackerInst, gig)) {
    if (S.players[d].isBot) {
      var discardUid = botAltPreventDecision(p, gig, state.remaining);
      state.remaining--;
      if (discardUid) doAltPreventDiscard(d, discardUid, gig, attackerInst);
      else performStealOne(p, idx, state.stolen);
      return "done";
    }
    S.pending = { type: "altPrevent", p: d, attackerP: p,
                  attackerUid: state.attackerUid, gigIdx: idx,
                  gigDie: gig.die, gigValue: gig.value,
                  remaining: state.remaining, total: state.total,
                  stolen: state.stolen, gorillaExtra: state.gorillaExtra,
                  afterManual: state.afterManual };
    saveSim(); renderSim();
    return "pending";
  }
  state.remaining--;
  performStealOne(p, idx, state.stolen);
  return "done";
}
/* Sequenza furto: un Gig alla volta. L'attaccante umano sceglie il Gig
   (anche quando i Gig rubabili sono pari ai tentativi ma Alt può
   prevenire: l'ordine conta), poi il difensore bot decide subito;
   l'attaccante bot sceglie tenendo conto di Alt, poi il difensore umano
   decide nella pending altPrevent con campo visibile. */
function continueSteal(state) {
  var p = state.p, rv = S.players[opp(p)];
  while (state.remaining > 0) {
    var attackerInst = state.attackerUid ? findField(p, state.attackerUid) : null;
    var eligible = stealEligibleIdx(p, attackerInst, { gorillaExtra: state.gorillaExtra });
    if (!eligible.length) break;
    var altPossible = !!attackerInst && altCountInField(opp(p)) > 0 &&
      eligible.some(function (j) { return altDiscardOptions(opp(p), rv.gigs[j].value).length > 0; });
    if (!S.players[p].isBot && (eligible.length > state.remaining || altPossible)) {
      S.pending = { type: "stealChoice", p: p, remaining: state.remaining,
                    total: state.total, attackerUid: state.attackerUid,
                    stolen: state.stolen, gorillaExtra: state.gorillaExtra,
                    afterManual: state.afterManual };
      saveSim(); renderSim();
      return 0;
    }
    var idx = eligible[0];
    if (S.players[p].isBot) {
      var bestGain = -Infinity;
      eligible.forEach(function (j) {
        var gain = botStealGain(p, j, state.remaining);
        if (gain > bestGain) { bestGain = gain; idx = j; }
      });
    } else {
      idx = eligible.slice().sort(function (a, b) { return rv.gigs[b].value - rv.gigs[a].value; })[0];
    }
    if (attemptStealOne(state, idx, attackerInst) === "pending") return 0;
  }
  var attackerFinal = state.attackerUid ? findField(p, state.attackerUid) : null;
  return finishSteal(p, attackerFinal, state.stolen,
    { gorillaExtra: state.gorillaExtra, afterManual: state.afterManual });
}
function stealGigs(p, count, attackerInst, opts) {
  opts = opts || {};
  var rv = S.players[opp(p)];
  var eligible = stealEligibleIdx(p, attackerInst, opts);
  count = Math.min(count, eligible.length);
  if (count <= 0) {
    if (rv.gigs.length) log(pname(p) + " non può rubare Gig (nessun Gig rubabile).");
    return finishSteal(p, attackerInst, [], opts);
  }
  return continueSteal({ p: p, remaining: count, total: count,
    attackerUid: attackerInst ? attackerInst.uid : null, stolen: [],
    gorillaExtra: !!opts.gorillaExtra, afterManual: opts.afterManual || null });
}
function resolveStealChoice(idx) {
  var pend = S.pending;
  if (!pend || pend.type !== "stealChoice") return;
  var p = pend.p;
  var attacker = pend.attackerUid ? findField(p, pend.attackerUid) : null;
  var eligible = stealEligibleIdx(p, attacker, { gorillaExtra: pend.gorillaExtra });
  if (eligible.indexOf(idx) < 0) return;
  S.pending = null;
  var state = { p: p, remaining: pend.remaining, total: pend.total,
                attackerUid: pend.attackerUid, stolen: pend.stolen,
                gorillaExtra: pend.gorillaExtra, afterManual: pend.afterManual };
  if (attemptStealOne(state, idx, attacker) === "pending") return;
  continueSteal(state);
  if (!S.pending) afterPending();
}
/* Risoluzione decisione umana Alt: discardUid = carta da scartare per
   prevenire, null = non prevenire (nessun pagamento, Gig rubato). */
function resolveAltPrevent(discardUid) {
  var pend = S.pending;
  if (!pend || pend.type !== "altPrevent") return;
  var p = pend.attackerP, d = pend.p;
  var attacker = pend.attackerUid ? findField(p, pend.attackerUid) : null;
  var gigs = S.players[d].gigs;
  var idx = pend.gigIdx;
  if (!gigs[idx] || gigs[idx].die !== pend.gigDie || gigs[idx].value !== pend.gigValue) {
    idx = gigs.findIndex(function (g) { return g.die === pend.gigDie && g.value === pend.gigValue; });
  }
  var state = { p: p, remaining: pend.remaining, total: pend.total,
                attackerUid: pend.attackerUid, stolen: pend.stolen,
                gorillaExtra: pend.gorillaExtra, afterManual: pend.afterManual };
  if (idx < 0) {
    S.pending = null;
    state.remaining--;
    continueSteal(state);
    if (!S.pending) afterPending();
    return;
  }
  var gig = gigs[idx];
  if (discardUid) {
    var valid = altCountInField(d) > 0 &&
      S.players[d].hand.indexOf(discardUid) >= 0 &&
      CARDS[S.cards[discardUid].n].cost === gig.value;
    if (!valid) { renderSim(); return; }  // scelta non valida: resta la decisione
    S.pending = null;
    doAltPreventDiscard(d, discardUid, gig, attacker);
  } else {
    S.pending = null;
    log("Alt Cunningham: " + pname(d) + " non previene il furto del Gig d" +
        gig.die + " (valore " + gig.value + ").");
    performStealOne(p, idx, state.stolen);
  }
  state.remaining--;
  continueSteal(state);
  if (!S.pending) afterPending();
}
function botAutoPick(pend) {
  var p = pend.p, pl = S.players[p];
  function pickScore(id) {
    var c = CARDS[S.cards[id].n];
    var v = botCardValue(p, c);
    if (pend.action === "playFreeUnit") v += (c.power || 0) * 0.8;
    if (c.type === "Unit" && (c.cost || 0) <= availableEddies(p) + 2) v += 3;
    if (c.type === "Gear" && !pl.field.length) v -= 5;
    if (BOT_REMOVAL[c.n] && S.players[opp(p)].field.length) v += 4;
    var inHand = pl.hand.filter(function (x) { return S.cards[x].n === c.n; }).length;
    if (inHand >= 2) v -= 4;
    return v;
  }
  var opts = pend.options.slice().sort(function (a, b) {
    return pickScore(b.uid) - pickScore(a.uid);
  });
  var id = opts[0].uid;
  if (pend.action === "trashToHand") {
    pl.trash = pl.trash.filter(function (x) { return x !== id; });
    pl.hand.push(id);
    log(pname(p) + " aggiunge " + CARDS[S.cards[id].n].name + " alla mano.");
  } else if (pend.action === "searchTopPick") {
    pend.pool.forEach(function (x) { pl.deck = pl.deck.filter(function (y) { return y !== x; }); });
    pl.hand.push(id);
    pend.pool.filter(function (x) { return x !== id; })
      .forEach(function (x) { pl.deck.unshift(x); });
    log(pname(p) + " aggiunge " + CARDS[S.cards[id].n].name + " alla mano.");
  } else if (pend.action === "playFreeUnit") {
    playFreeUnit(p, id);
  }
}
function processQueue() {
  while (S.queue.length && !S.pending && !S.over) {
    var step = S.queue.shift();
    executeStep(step);
    if (S.pending && S.pending.type === "pickCard" && S.players[S.pending.p].isBot) {
      var pend = S.pending; S.pending = null; botAutoPick(pend);
    }
  }
  saveSim();
  renderSim();
}
function executeStep(step) {
  var p = step.p, pl = S.players[p];
  switch (step.kind) {
    case "log": log(step.text); break;
    case "draw": drawCards(p, step.n); log(pname(p) + " pesca " + step.n + "."); break;
    case "mill": {
      S.lastMilled = [];
      for (var i = 0; i < step.n && pl.deck.length; i++) {
        var id = pl.deck.pop(); pl.trash.push(id); S.lastMilled.push(id);
      }
      log(pname(p) + " mette " + S.lastMilled.length + " carte nel trash dal deck.");
      break;
    }
    case "addFromMilled": {
      var opts = (S.lastMilled || []).filter(function (id) {
        return CARDS[S.cards[id].n].type === step.type;
      });
      if (!opts.length) { log("Nessuna carta " + step.type + " tra quelle nel trash."); break; }
      S.pending = { type: "pickCard", p: p, label: "Aggiungi alla mano",
        options: opts.map(function (id) { return { uid: id, label: CARDS[S.cards[id].n].name }; }),
        action: "trashToHand" };
      break;
    }
    case "addFromTrash": {
      var opts2 = pl.trash.filter(function (id) {
        var c = CARDS[S.cards[id].n];
        return step.braindance ? /BRAINDANCE/i.test((c.traits || "") + " " + c.name) && c.type === "Program"
                               : true;
      });
      if (!opts2.length) { log("Nessun Program BRAINDANCE nel trash."); break; }
      S.pending = { type: "pickCard", p: p, label: "Aggiungi dal trash alla mano",
        options: opts2.map(function (id) { return { uid: id, label: CARDS[S.cards[id].n].name }; }),
        action: "trashToHand" };
      break;
    }
    case "searchTop": {
      var top = pl.deck.slice(-step.n);
      if (!top.length) break;
      S.pending = { type: "pickCard", p: p, label: "Scegli 1 carta da aggiungere alla mano (le altre in fondo)",
        options: top.map(function (id) { return { uid: id, label: CARDS[S.cards[id].n].name }; }),
        action: "searchTopPick", pool: top };
      break;
    }
    case "target": {
      var cands = targetCandidates(p, step.filter);
      if (!cands.length) { log("Nessun bersaglio valido per: " + step.label); break; }
      if (pl.isBot) applyTargetAction(step, botPickTarget(step, cands));
      else S.pending = { type: "target", p: p, step: step, options: cands };
      break;
    }
    case "choice": {
      if (pl.isBot) {
        var best = step.options.slice().sort(function (a, b) {
          return botChoiceScore(p, b) - botChoiceScore(p, a);
        })[0];
        log("Bot sceglie: " + best.label);
        S.queue = best.steps.concat(S.queue);
      } else S.pending = { type: "choice", p: p, step: step };
      break;
    }
    case "manual": {
      if (pl.isBot) {
        log("⚠ Effetto non automatizzato del bot (" + step.cardName + "): " + step.text + " (saltato)");
      } else {
        S.pending = { type: "manual", p: p, step: step };
      }
      break;
    }
    case "allTempPow":
      S.players[opp(p)].field.forEach(function (f) { f.tempPow = (f.tempPow || 0) + step.amount; });
      log("Tutte le Unit rivali " + step.amount + " potenza questo turno.");
      break;
    case "selfTempPow": {
      var inst = findField(p, step.uid);
      if (inst) { inst.tempPow = (inst.tempPow || 0) + step.amount;
        log(cardOf(inst).name + " +" + step.amount + " potenza questo turno (ora " +
            powerOf(p, inst, { attacking: true }) + " in attacco)."); }
      break;
    }
    case "payAndSelfTempPow": {
      var inst2 = findField(p, step.uid);
      if (inst2 && payCost(p, step.cost)) {
        inst2.tempPow = (inst2.tempPow || 0) + step.amount;
        log(cardOf(inst2).name + ": paghi " + step.cost + " €$, +" + step.amount +
            " potenza (ora " + powerOf(p, inst2, { attacking: true }) + " in attacco).");
      }
      break;
    }
    case "spendAll":
      S.players[opp(p)].field.forEach(function (f) {
        var wasReadyAll = !f.spent; f.spent = true;
        altSpentDraw(opp(p), f, wasReadyAll);
      });
      log("Tutte le Unit rivali vengono spent.");
      break;
    case "gigAdjust": {
      var gigOwner = step.side === "rival" ? opp(p) : p;
      var ownGigs = S.players[gigOwner].gigs;
      if (!ownGigs.length) { log("Nessun Gig da modificare."); break; }
      if (pl.isBot) {
        if (step.side === "rival") {
          var rvIdx = 0;
          ownGigs.forEach(function (g, i) { if (g.value > ownGigs[rvIdx].value) rvIdx = i; });
          adjustGig(gigOwner, rvIdx, -step.amount, p);
        } else {
          var adjBest = botBestGigAdjust(p, step.mode, step.amount);
          if (adjBest) adjustGig(p, adjBest.idx, adjBest.delta, p);
        }
        if (step.faceplate) faceplateDraw(p);
      } else {
        S.pending = { type: "gigAdjust", p: p, step: step };
      }
      break;
    }
    case "bottomLowest": {
      var rv = S.players[opp(p)];
      if (!rv.field.length) break;
      var low = rv.field.slice().sort(function (a, b) {
        return powerOf(opp(p), a) - powerOf(opp(p), b);
      })[0];
      log(cardOf(low).name + " va in fondo al deck del rivale.");
      removeFromField(opp(p), low, "bottom");
      break;
    }
    case "bottomAllZero": {
      var rv2 = S.players[opp(p)];
      rv2.field.filter(function (f) { return powerOf(opp(p), f) === 0; })
        .forEach(function (f) { removeFromField(opp(p), f, "bottom"); });
      log("Unit rivali con potenza 0 in fondo al deck.");
      break;
    }
    case "eachDefeatOwn":
      [p, opp(p)].forEach(function (side) {
        var f = S.players[side].field;
        if (!f.length) return;
        if (S.players[side].isBot) {
          var weakest = f.slice().sort(function (a, b) {
            return botUnitThreat(side, a) - botUnitThreat(side, b);
          })[0];
          defeatUnit(side, weakest, "Live with the Aftermath");
        } else {
          S.queue.unshift({ kind: "target", p: side,
            filter: { side: "friendly", zone: "field" }, action: "defeat",
            label: "Sconfiggi una tua Unit" });
        }
      });
      break;
    case "sellTop":
      if (pl.deck.length) {
        var topId = pl.deck.pop();
        pl.eddies.push({ uid: topId, spent: false });
        log(pname(p) + " vende la carta in cima al deck (nuovo Eddie).");
      }
      break;
    case "discardHandsDraw": {
      var discarded = 0;
      S.players.forEach(function (x) {
        discarded += x.hand.length;
        x.trash = x.trash.concat(x.hand); x.hand = [];
      });
      S.players.forEach(function (x, xi) { drawCards(xi, step.n); });
      log("Entrambi scartano la mano e pescano " + step.n + " (" + discarded + " carte scartate).");
      if (pl.gigs.some(function (g) { return g.value === discarded; })) {
        drawCards(p, 2); log("Shattered Memories: pesca altre 2.");
      }
      break;
    }
    case "playFromTrash": {
      var opts3 = pl.trash.filter(function (id) {
        var c = CARDS[S.cards[id].n];
        return c.type === "Unit" && (c.cost || 0) <= step.maxCost;
      });
      if (!opts3.length) { log("Nessuna Unit valida nel trash."); break; }
      if (pl.isBot) {
        opts3.sort(function (a, b) {
          return botCardValue(p, CARDS[S.cards[b].n]) - botCardValue(p, CARDS[S.cards[a].n]);
        }).slice(0, step.count).forEach(function (id) { playUnitFromTrash(p, id); });
      } else {
        S.pending = { type: "pickCard", p: p, label: "Gioca gratis dal trash (fino a " + step.count + ")",
          options: opts3.map(function (id) { return { uid: id, label: CARDS[S.cards[id].n].name }; }),
          action: "playFromTrash", remaining: step.count - 1, maxCost: step.maxCost };
      }
      break;
    }
    case "setGigValue": {
      if (pl.isBot) {
        var bestSet = null, bestSetGain = 0.01, baseUtil = botGigUtility(p, pl.gigs);
        pl.gigs.forEach(function (g, idx) {
          pl.gigs.concat(S.players[opp(p)].gigs).forEach(function (h) {
            if (h.value > g.die || h.value === g.value) return;
            var copy = pl.gigs.map(function (x, j) {
              return { die: x.die, value: j === idx ? h.value : x.value };
            });
            var gain = botGigUtility(p, copy) - baseUtil;
            if (gain > bestSetGain) { bestSetGain = gain; bestSet = { idx: idx, value: h.value }; }
          });
        });
        if (bestSet) {
          pl.gigs[bestSet.idx].value = bestSet.value;
          log("Bot imposta un Gig a " + bestSet.value + ".");
        }
        if (valuePairs(p) > 0 && step.drawOnPair) drawCards(p, 1);
      } else {
        S.pending = { type: "setGigValue", p: p, step: step };
      }
      break;
    }
    case "defeatUnit": {
      var duInst = findField(step.side, step.uid);
      if (duInst) defeatUnit(step.side, duInst, step.cause);
      break;
    }
    case "stealGig": stealGigs(p, step.count, null); break;
    case "swapGigs": {
      var mine = pl.gigs, theirs = S.players[opp(p)].gigs;
      if (!mine.length || !theirs.length) break;
      if (pl.isBot) {
        var bestSwap = null, bestSwapGain = 0.5, baseU = botGigUtility(p, mine);
        mine.forEach(function (g, gi) {
          theirs.forEach(function (h, hi) {
            var copy = mine.map(function (x, j) { return j === gi ? h : x; });
            var rivalCopy = theirs.map(function (x, j) { return j === hi ? g : x; });
            var gain = botGigUtility(p, copy) - baseU -
              (botGigUtility(opp(p), rivalCopy) - botGigUtility(opp(p), theirs)) * 0.7;
            if (gain > bestSwapGain) { bestSwapGain = gain; bestSwap = { gi: gi, hi: hi }; }
          });
        });
        if (bestSwap) {
          var myG = mine[bestSwap.gi], thG = theirs[bestSwap.hi];
          mine[bestSwap.gi] = thG; theirs[bestSwap.hi] = myG;
          log("Bot scambia un Gig " + myG.value + " con un Gig " + thG.value + ".");
        }
      } else S.pending = { type: "swapGigs", p: p };
      break;
    }
  }
}
function playUnitFromTrash(p, uidCard) {
  var pl = S.players[p];
  pl.trash = pl.trash.filter(function (x) { return x !== uidCard; });
  var inst = { uid: uidCard, n: S.cards[uidCard].n, spent: false, lag: true, gear: [], tempPow: 0 };
  pl.field.push(inst);
  log(pname(p) + " gioca " + cardOf(inst).name + " dal trash gratis.");
  var playText = triggerSegment(cardOf(inst), "Play");
  if (playText) resolveEffectText(playText, p, uidCard, cardOf(inst));
}
function gearSpentTriggers(p, gear) {
  var pl = S.players[p];
  (gear || []).forEach(function (g) {
    var gn = S.cards[g].n;
    if (gn === "MS01-023") maybeRadioport(p);
    else if (gn === "MS01-129") { drawCards(p, 1); log("NetWatch Netdriver: " + pname(p) + " pesca 1."); }
    else if (gn === "MS01-130") {
      var top = pl.deck[pl.deck.length - 1];
      if (top) {
        var tc = CARDS[S.cards[top].n];
        if (pl.isBot) {
          if ((tc.cost || 0) <= 1) { pl.deck.pop(); trashCard(p, top); log("Tetratronic Rippler: il bot manda nel trash la carta in cima."); }
        } else {
          log("Tetratronic Rippler: in cima al tuo deck c'è " + tc.name + " (resta lì; usa gli strumenti manuali per mandarla nel trash).");
        }
      }
    } else if (gn === "MS01-064") {
      S.queue.push({ kind: "gigAdjust", p: p, mode: "adjust", amount: 1,
                     label: "Zetatech Faceplate: modifica un Gig di 1", faceplate: true });
      processQueue();
    }
  });
}
/* Alt Cunningham: Mother of Daemons (MS01-042) — prima abilità:
   "When a friendly equipped Unit or Legend is spent, draw 1."
   Hook centrale: ogni transizione ready->spent di Unit/Legend amica
   EQUIPAGGIATA (Gear presente al momento dello spend) fa pescare 1 per
   ogni copia di Alt in campo del proprietario (testo letterale: due
   copie = due trigger). Alt stessa equipaggiata e spent pesca.
   wasReady=false (già spent) = nessun trigger. La pesca è immediata e
   non apre scelte: nessun loop possibile. */
function altCountInField(p) {
  return S.players[p].field.filter(function (f) { return f.n === "MS01-042"; }).length;
}
function altSpentDraw(p, inst, wasReady) {
  if (wasReady === false || !inst || !(inst.gear || []).length) return;
  var copies = altCountInField(p);
  for (var i = 0; i < copies; i++) {
    if (S.over) return;
    drawCards(p, 1);
    log("Alt Cunningham: " + cardOf(inst).name + " equipaggiata viene spent, " +
        pname(p) + " pesca 1.");
  }
}
function onUnitSpent(p, inst, wasReady) {
  altSpentDraw(p, inst, wasReady);
  gearSpentTriggers(p, inst.gear);
}
function onLegendSpent(p, legend, wasReady) {
  altSpentDraw(p, legend, wasReady);
  gearSpentTriggers(p, legend.gear);
}
function faceplateDraw(p) {
  var vals = {};
  S.players[p].gigs.forEach(function (g) { vals[g.value] = 1; });
  if (Object.keys(vals).length >= 3) {
    drawCards(p, 1);
    log("Zetatech Faceplate: 3+ valori Gig diversi, " + pname(p) + " pesca 1.");
  }
}
function maybeRadioport(p) {
  var pl = S.players[p];
  if (pl.calledThisTurn) return;
  var cand = pl.legends.filter(function (l) {
    if (l.faceUp || l.removed || l.inField) return false;
    var c = CARDS[l.n];
    return /ARASAKA/i.test(c.traits || "") || (c.keywords || []).indexOf("Go Solo") >= 0;
  })[0];
  if (!cand) return;
  pl.calledThisTurn = true;
  cand.faceUp = true;
  log("Arasaka Emergency Radioport: " + pname(p) + " chiama gratis " + CARDS[cand.n].name + ".");
  var callText = triggerSegment(CARDS[cand.n], "Call");
  if (callText) resolveEffectText(callText, p, cand.uid, CARDS[cand.n]);
}

/* Handler specifici: restituiscono step o null per usare il parser generico.
   Coprono le carte GGR/RRG e i Program più giocati nel meta. */
var SPECIFIC = {
  "MS01-005A": function (p) { // V: Streetkid {Call}
    return [{ kind: "mill", p: p, n: 3 }, { kind: "addFromTrash", p: p, braindance: true }];
  },
  "MS01-074": function (p, uidCard, text) { // Padre
    if (/Spend a rival Unit/.test(text)) {
      return [{ kind: "choice", p: p, label: "Padre: scegli un effetto", options: [
        { label: "Spend una Unit rivale", score: 2, steps: [
          { kind: "target", p: p, filter: { side: "rival", zone: "field", readyOnly: true },
            action: "spend", label: "Spend una Unit rivale" }] },
        { label: "Pesca 1", score: 1, steps: [{ kind: "draw", p: p, n: 1 }] }
      ]}];
    }
    return [{ kind: "setGigValue", p: p, label: "Padre {Spend}" }];
  },
  "MS01-016": function (p) { // Royce unit
    var max = streetCred(p) > streetCred(opp(p)) ? 3 : 2;
    return [{ kind: "target", p: p, filter: { side: "rival", zone: "field", maxPower: max },
              action: "defeat", label: "Royce: sconfiggi Unit rivale potenza ≤" + max }];
  },
  "SD02-003": function (p) { // Minotaur
    if (streetCred(p) <= streetCred(opp(p))) return [{ kind: "log", text: "Minotaur: Street Cred non superiore, nessun effetto." }];
    return [{ kind: "target", p: p, filter: { side: "rival", zone: "field", maxPower: 5 },
              action: "defeat", label: "Minotaur: sconfiggi Unit rivale potenza ≤5" }];
  },
  "MS01-022": function (p) { // Yorinobu
    return [{ kind: "playFreeFromHandOrTrash", p: p, maxCost: 4 }];
  },
  "MS01-078": function (p) {
    return streetCred(p) % 2 === 0 ? [{ kind: "draw", p: p, n: 1 }]
      : [{ kind: "log", text: "Field Operator: Street Cred dispari, non pesca." }];
  },
  "MS01-080": function (p) { return [{ kind: "swapGigs", p: p }]; },
  "MS01-086": function (p) { // Pepe Najarro {Attack}
    return [{ kind: "readyMercLegends", p: p, count: 2 }];
  },
  "MS01-093": function (p, sourceUid) { // Overwatch {Quick} {Spend}
    return [{ kind: "overwatchSpend", p: p, gearUid: sourceUid }];
  },
  "MS01-088": function (p) { // Sandayu Oda
    var steps = [];
    for (var i = 0; i < valuePairs(p); i++) {
      steps.push({ kind: "target", p: p, filter: { side: "rival", zone: "field", readyOnly: true },
                   action: "spend", label: "Sandayu Oda: spend una Unit rivale" });
    }
    if (!steps.length) steps.push({ kind: "log", text: "Sandayu Oda: nessuna value-pair, nessuno spend." });
    return steps;
  },
  "MS01-091": function (p, sourceUid) { // Valentino: "another friendly Unit" — mai se stesso
    return [{ kind: "target", p: p, filter: { side: "friendly", zone: "field", maxCost: 5, excludeUid: sourceUid },
              action: "adrenaline", label: "Valentino Street Racer: dai Adrenaline a un'altra tua Unit (costo ≤5)" }];
  },
  "MS01-029": function (p) { // Bonnie and Clyde
    var steps = [{ kind: "target", p: p, filter: { side: "rival", zone: "field", maxPower: 4 },
                   action: "defeat", label: "Bonnie and Clyde: sconfiggi Unit rivale potenza ≤4" }];
    if (S.players[opp(p)].gigs.length >= S.players[p].gigs.length + 2) {
      steps.push({ kind: "target", p: p, filter: { side: "rival", zone: "field", maxPower: 4 },
                   action: "defeat", label: "Bonnie and Clyde: sconfiggi una seconda Unit rivale potenza ≤4" });
    }
    return steps;
  },
  "MS01-030": function (p) {
    return [{ kind: "target", p: p, filter: { side: "rival", zone: "field", lessThanFriendly: true },
              action: "defeat", label: "Carnage at the Colosseum: sconfiggi Unit rivale più debole di una tua Unit" }];
  },
  "MS01-032": function (p) { // Gunpoint Diplomacy
    if (streetCred(p) >= streetCred(opp(p))) {
      return [{ kind: "target", p: p, filter: { side: "friendly", zone: "field" },
                action: "gunpointBoth", label: "Gunpoint Diplomacy: attacca ready e +3 potenza" }];
    }
    return [{ kind: "choice", p: p, label: "Gunpoint Diplomacy: scegli un effetto", options: [
      { label: "Può attaccare Unit ready", steps: [{ kind: "target", p: p,
          filter: { side: "friendly", zone: "field" }, action: "attackReady", label: "Scegli la Unit" }] },
      { label: "+3 potenza questo turno", steps: [{ kind: "target", p: p,
          filter: { side: "friendly", zone: "field" }, action: "tempPow", amount: 3, label: "Scegli la Unit" }] }
    ]}];
  },
  "MS01-033": function (p) {
    var steps = [{ kind: "gigAdjust", p: p, mode: "increase", amount: 4, label: "Industrial Assembly" }];
    if (S.players[p].gigs.some(function (g) { return g.value >= 8; })) steps.push({ kind: "draw", p: p, n: 1 });
    return steps;
  },
  "MS01-065": function (p) {
    var steps = [{ kind: "gigAdjust", p: p, mode: "adjust", amount: 1, label: "Afterparty at Lizzie's" }];
    var vals = {}; S.players[p].gigs.forEach(function (g) { vals[g.value] = 1; });
    if (Object.keys(vals).length >= 2) steps.push({ kind: "draw", p: p, n: 1 });
    return steps;
  },
  "MS01-066": function (p) {
    var steps = [{ kind: "sellTop", p: p }];
    var pl = S.players[p];
    if (pl.gigs.some(function (g) { return g.value % 2 === 0; }) &&
        pl.gigs.some(function (g) { return g.value % 2 === 1; })) steps.push({ kind: "draw", p: p, n: 2 });
    return steps;
  },
  "MS01-099": function (p) { // Fool on the Hill: il rivale sceglie
    return [{ kind: "foolOnHill", p: p }];
  },
  "MS01-100": function (p) {
    var steps = [{ kind: "target", p: p, filter: { side: "rival", zone: "field", readyOnly: true },
                   action: "spendCantReady", label: "Memory Relapse: spend una Unit rivale (non ready fino al tuo prossimo turno)" }];
    if (streetCred(p) % 2 === 0) steps.push({ kind: "draw", p: p, n: 1 });
    return steps;
  },
  "MS01-101": function (p) {
    return [{ kind: "setGigValue", p: p, label: "Peace Offering", drawOnPair: true }];
  },
  "MS01-104": function (p) {
    return [{ kind: "playFromTrash", p: p, count: 2, maxCost: 3 }];
  },
  "MS01-131": function (p) { // Chrome Reverie
    var steps = [{ kind: "target", p: p, filter: { side: "rival", zone: "field" },
                   action: "cantAttack", label: "Chrome Reverie: una Unit rivale non può attaccare" }];
    if (hasMinGig(p) && !S.players[p].calledThisTurn) steps.push({ kind: "callFree", p: p });
    return steps;
  },
  "MS01-134": function (p) { // Nocturne OP55 N1
    return [{ kind: "choice", p: p, label: "Nocturne OP55 N1: scegli un effetto", options: [
      { label: "Pesca 2", score: 2, steps: [{ kind: "draw", p: p, n: 2 }] },
      { label: "Una Unit rivale non può attaccare", score: 1, steps: [
        { kind: "target", p: p, filter: { side: "rival", zone: "field" },
          action: "cantAttack", label: "Scegli la Unit rivale" }] },
      { label: "Go Solo a -2 €$ questo turno", score: 0, steps: [
        { kind: "log", text: "Sconto Go Solo registrato: applicalo a mano se lo usi (strumenti manuali)." },
        { kind: "goSoloDiscount", p: p, amount: 2 }] }
    ]}];
  },
  "MS01-135": function (p) { // Pyramid Song
    var both = S.players[p].gigs.some(function (g) { return g.die === 4 && g.value === 1; });
    var optA = [{ kind: "target", p: p, filter: { side: "rival", zone: "field" },
                  action: "tempPow", amount: -4, label: "Pyramid Song: Unit rivale -4 potenza" }];
    var optB = [{ kind: "target", p: p, filter: { side: "rival", zone: "field", maxPower: 0 },
                  action: "bottom", label: "Pyramid Song: bottom-deck Unit rivale potenza 0" }];
    if (both) return optA.concat(optB);
    return [{ kind: "choice", p: p, label: "Pyramid Song: scegli un effetto", options: [
      { label: "Unit rivale -4 potenza", score: 2, steps: optA },
      { label: "Bottom-deck Unit rivale potenza 0", score: 1, steps: optB }
    ]}];
  },
  "MS01-137": function (p) { // Three Mouths, One Desire
    return [{ kind: "searchTop", p: p, n: 3, extra: S.players[p].gigs.filter(function (g) { return g.value === 1; }).length }];
  },
  "MS01-138": function (p) { // Towerfall
    var both = streetCred(p) < streetCred(opp(p));
    var optA = [{ kind: "allTempPow", p: p, side: "rival", amount: -5 }];
    var optB = [{ kind: "bottomAllZero", p: p }];
    if (both) return optA.concat(optB);
    return [{ kind: "choice", p: p, label: "Towerfall: scegli un effetto", options: [
      { label: "Tutte le Unit rivali -5 potenza", score: 2, steps: optA },
      { label: "Bottom-deck Unit rivali potenza 0", score: 1, steps: optB }
    ]}];
  },
  "MS01-139": function (p) {
    var steps = [{ kind: "gigAdjust", p: p, mode: "decrease", amount: 3, label: "Trust No One" }];
    // Il draw dipende dal min Gig dopo la riduzione: approssimato con controllo successivo.
    steps.push({ kind: "drawIfMinGig", p: p });
    return steps;
  },
  "MS01-140": function (p) { // Unlikely Bond
    return [
      { kind: "target", p: p, filter: { side: "friendly", zone: "field", readyOnly: true },
        action: "bottom", label: "Unlikely Bond: bottom-deck una tua Unit ready" },
      { kind: "target", p: p, filter: { side: "rival", zone: "field", spentOnly: true },
        action: "bottom", label: "Unlikely Bond: bottom-deck una Unit rivale spent" }
    ];
  },
  "MS01-028": function (p) { S.players[p].appetite = true; return [{ kind: "log", text: "Appetite for Destruction attivo questo turno." }]; },
  "MS01-069": function (p) { S.players[p].safetyOverride = true; return [{ kind: "log", text: "Safety Override attivo questo turno." }]; },
  "MS01-136": function (p) { S.players[p].rebootOptics = true; return [{ kind: "log", text: "Reboot Optics attivo questo turno." }]; },
  "MS01-103": function (p) {
    S.players[p].stealMinus = (S.players[p].stealMinus || 0) + 1;
    return [{ kind: "log", text: "Take Control: il rivale ruba 1 Gig in meno questo turno." }];
  },
  "MS01-102": function (p) {
    var n = S.players[p].legends.filter(function (l) { return l.faceUp && !l.removed; }).length;
    return [{ kind: "target", p: p, filter: { side: "friendly", zone: "field" },
              action: "fightBonus", amount: n, label: "Synapse Burnout: +" + n + " potenza in combattimento contro Unit" }];
  },
  "MS01-067": function (p) { // Cyberpsychosis
    return [{ kind: "cyberpsychosis", p: p }];
  },
  "MS01-132": function (p) {
    return [
      { kind: "target", p: p, filter: { side: "rival", zone: "field" },
        action: "tempPow", amount: -1, label: "Floor It: Unit rivale -1 potenza" },
      { kind: "draw", p: p, n: 1 }
    ];
  }
  ,"MS01-002": function (p, uidCard, text) {
    if (/Increase a Gig/.test(text)) return [{ kind: "gigAdjust", p: p, mode: "increase", amount: 2, label: "Dexter DeShawn {Spend}" }];
    return [{ kind: "choice", p: p, label: "Dexter DeShawn: scegli un effetto", options: [
      { label: "Una tua Unit +2 potenza", score: 1, steps: [
        { kind: "target", p: p, filter: { side: "friendly", zone: "field" }, action: "tempPow", amount: 2, label: "Scegli la Unit (+2)" }] },
      { label: "Pesca 1", score: 2, steps: [{ kind: "draw", p: p, n: 1 }] }
    ]}];
  }
  ,"MS01-038": function (p, uidCard, text) {
    if (/Adjust a Gig/.test(text)) return [{ kind: "gigAdjust", p: p, mode: "adjust", amount: 1, label: "Muamar Reyes {Spend}" }];
    return [{ kind: "choice", p: p, label: "Muamar Reyes: scegli un effetto", options: [
      { label: "Una tua Unit non può essere sconfitta in combattimento", score: 1, steps: [
        { kind: "log", text: "Protezione registrata: applicala a mano se serve (strumenti manuali)." }] },
      { label: "Pesca 1", score: 2, steps: [{ kind: "draw", p: p, n: 1 }] }
    ]}];
  }
  ,"MS01-072": function (p) { return [{ kind: "swapGigs", p: p }]; }
  ,"SD01-001": function (p) { return [{ kind: "searchGear", p: p, n: 5, maxCost: 2, count: 2 }]; }
  ,"MS01-070": function (p) {
    return [{ kind: "mill", p: p, n: 4 }, { kind: "addFromMilled", p: p, type: "Gear" }];
  }
  ,"MS01-035": function (p) { return [{ kind: "discardHandsDraw", p: p, n: 5 }]; }
  ,"MS01-034": function (p) {
    var d20 = S.players[p].gigs.filter(function (g) { return g.die === 20; })[0];
    var max = d20 ? d20.value : 0;
    return [{ kind: "target", p: p, filter: { side: "any", zone: "field", maxPower: max },
              action: "defeat", label: "Over the Edge: sconfiggi Unit potenza ≤" + max }];
  }
  ,"MS01-109": function (p, uidCard, text) {
    if (/discards/.test(text)) return [{ kind: "rivalDiscard", p: p }];
    return [{ kind: "sashaAttack", p: p, uid: uidCard }];
  }
  ,"MS01-055": function (p) {
    if (!S.players[p].calledThisTurn) return [{ kind: "callFree", p: p }];
    return [{ kind: "log", text: "T-Bug: hai già chiamato una Legend questo turno." }];
  }
  ,"MS01-118": function (p) {
    var programs = S.players[p].hand.filter(function (id) {
      return CARDS[S.cards[id].n].type === "Program";
    });
    if (programs.length < 2) return [{ kind: "log", text: "Maman Brigitte: meno di 2 Program in mano." }];
    return [{ kind: "mamanBrigitte", p: p }];
  }
  ,"MS01-110": function (p) { // Wakako Okada {Call}
    return [{ kind: "choice", p: p, label: "Wakako Okada: scegli", options: [
      { label: "Unit rivale −2 potenza", steps: [{ kind: "target", p: p,
          filter: { side: "rival", zone: "field" }, action: "tempPow", amount: -2, label: "Scegli la Unit rivale" }] },
      { label: "Pesca 1", steps: [{ kind: "draw", p: p, n: 1 }] }
    ]}];
  }
  ,"MS01-108": function (p, uidCard, text) {
    if (/Trash the top/.test(text)) return [{ kind: "judySpend", p: p }];
    return [{ kind: "target", p: p, filter: { side: "friendly", zone: "field" },
              action: "tempPow", amount: 1, label: "Judy Álvarez: +1 potenza a una tua Unit" }];
  }
  ,"MS01-036": function (p, uidCard, text) { // Dum Dum
    if (/defeat a friendly Gear/.test(text)) return null; // parser/choice generico
    return [{ kind: "target", p: p, filter: { side: "friendly", zone: "field" },
              action: "tempPowPerGear", label: "Dum Dum: +1 potenza per ogni Gear equipaggiata" }];
  }
  ,"MS01-071": function (p, uidCard, text) { // Goro Takemura Legend
    if (/uses \{Blocker\}/.test(text)) return [{ kind: "log", text: "Goro: effetto Blocker/pesca non automatizzato in questo momento." }];
    return [{ kind: "target", p: p, filter: { side: "friendly", zone: "field", maxCost: 4 },
              action: "blockerTemp", amount: valuePairs(p) ? 1 : 0,
              label: "Goro Takemura: {Blocker} a una tua Unit (costo ≤4)" + (valuePairs(p) ? " e +1 potenza (value-pair)" : "") }];
  }
  ,"MS01-126": function (p, uidCard, text) { // Rogue Unit {Quick}{Spend}
    if (/loses power/.test(text))
      return [{ kind: "target", p: p, filter: { side: "rival", zone: "field" },
                action: "losePowerEqualSource", sourceUid: uidCard,
                label: "Rogue Amendiares: Unit rivale perde potenza pari alla sua" }];
    return null;
  }
  ,"MS01-003": function (p) { // Johnny Legend {Spend}
    return [{ kind: "target", p: p, filter: { side: "friendly", zone: "field" },
              action: "johnnyLegendBuff", label: "Johnny: Unit attacca spent il turno in cui è giocata (+2 se ROCKER)" }];
  }
  ,"MS01-008": function (p) { // Chrome Fang {Play}
    S.players[p].stealProtect = { untilTurn: S.players[p].turns + 1 };
    return [{ kind: "log", text: "Chrome Fang: fino al tuo prossimo turno le Unit rivali non rubano tuoi Gig con valore superiore alla loro potenza." }];
  }
  ,"MS01-127": function (p) { // Westbrook Netrunner {Play}
    S.players[p].legendStealProtect = { untilTurn: S.players[p].turns + 1 };
    return [{ kind: "log", text: "Westbrook Netrunner: fino al tuo prossimo turno le Legend rivali non rubano tuoi Gig con valore inferiore alla loro potenza." }];
  }
  ,"MS01-048": function (p, uidCard, text) { // Jackie Ride or Die {Attack}/{Defeated}
    if (/Draw 1 for each/.test(text)) {
      var odd = S.players[p].gigs.filter(function (g) { return g.value % 2 === 1; }).length;
      return odd ? [{ kind: "draw", p: p, n: odd }] : [{ kind: "log", text: "Jackie: nessun Gig dispari, non pesca." }];
    }
    var even = S.players[p].gigs.filter(function (g) { return g.value % 2 === 0; }).length;
    return [{ kind: "selfTempPow", p: p, uid: uidCard, amount: 2 * even }];
  }
  ,"SD02-017": function (p, uidCard) { // Goro Takemura Unit {Attack}
    var allUp = S.players[p].legends.every(function (l) { return l.faceUp || l.removed; });
    return allUp ? [{ kind: "selfTempPow", p: p, uid: uidCard, amount: 5 }]
      : [{ kind: "log", text: "Goro Takemura: non tutte le Legend sono scoperte, nessun +5." }];
  }
  ,"MS01-009": function (p, uidCard) { // El Sombrerón {Attack}
    var maxGig = S.players[p].gigs.reduce(function (m, g) { return Math.max(m, g.value); }, 0);
    if (!maxGig || availableEddies(p) < 2)
      return [{ kind: "log", text: "El Sombrerón: nessun Gig o Eddies insufficienti per il +potenza." }];
    return [{ kind: "choice", p: p, label: "El Sombrerón: paga 2 €$ per +" + maxGig + " potenza?", options: [
      { label: "Paga 2 €$: +" + maxGig + " potenza", score: maxGig >= 6 ? 2 : 0,
        steps: [{ kind: "payAndSelfTempPow", p: p, uid: uidCard, cost: 2, amount: maxGig }] },
      { label: "Non pagare", score: 1, steps: [{ kind: "log", text: "El Sombrerón: non paghi." }] }
    ]}];
  }
  ,"MS01-106": function (p, uidCard, text) {
    if (/next Program/.test(text)) {
      S.players[p].programDiscount = S.players[p].gigs.filter(function (g) { return g.value === 1; }).length;
      return [{ kind: "log", text: "Alt Cunningham: prossimo Program scontato di " + S.players[p].programDiscount + " €$." }];
    }
    return null;
  }

};
/* Step aggiuntivi usati dagli handler specifici */
var _executeStepBase = executeStep;
executeStep = function (step) {
  var p = step.p, pl = S.players[p];
  switch (step.kind) {
    case "playFreeFromHandOrTrash": {
      var opts = pl.hand.concat(pl.trash).filter(function (id) {
        var c = CARDS[S.cards[id].n];
        return c.type === "Unit" && (c.cost || 0) <= step.maxCost;
      });
      if (!opts.length) { log("Yorinobu: nessuna Unit valida in mano/trash."); break; }
      if (pl.isBot) {
        opts.sort(function (a, b) {
          return botCardValue(p, CARDS[S.cards[b].n]) - botCardValue(p, CARDS[S.cards[a].n]);
        });
        playFreeUnit(p, opts[0]);
      } else {
        S.pending = { type: "pickCard", p: p, label: "Yorinobu: gioca gratis una Unit (costo ≤4) da mano o trash",
          options: opts.map(function (id) { return { uid: id, label: CARDS[S.cards[id].n].name +
            (pl.trash.indexOf(id) >= 0 ? " (trash)" : " (mano)") }; }),
          action: "playFreeUnit" };
      }
      break;
    }
    case "foolOnHill": {
      var top = pl.deck.slice(-2);
      if (!top.length) break;
      log("Fool on the Hill rivela: " + top.map(function (id) { return CARDS[S.cards[id].n].name; }).join(", ") + ".");
      // Il rivale sceglie l'opzione peggiore per chi ha giocato la carta.
      top.forEach(function (id) {
        pl.deck = pl.deck.filter(function (x) { return x !== id; });
        pl.trash.push(id);
      });
      drawCards(p, 2);
      log(pname(opp(p)) + " sceglie: carte nel trash, " + pname(p) + " pesca 2.");
      break;
    }
    case "callFree": callLegend(p, true); break;
    case "goSoloDiscount": pl.goSoloDiscount = step.amount; break;
    case "drawIfMinGig": if (hasMinGig(p)) { drawCards(p, 1); log("Min Gig presente: pesca 1."); } break;
    case "cyberpsychosis": {
      var equipped = pl.field.filter(function (f) { return (f.gear || []).length; });
      if (!equipped.length) { log("Cyberpsychosis: nessuna Unit equipaggiata."); break; }
      if (!pl.isBot && equipped.length > 1) {
        S.pending = { type: "target", p: p, step: { kind: "target", p: p,
          filter: { side: "friendly", zone: "field", equipped: true },
          action: "cyberTarget", label: "Cyberpsychosis: scegli la Unit equipaggiata (+3 per Gear)" } };
        break;
      }
      var best = equipped.slice().sort(function (a, b) { return b.gear.length - a.gear.length; })[0];
      best.tempPow = (best.tempPow || 0) + 3 * best.gear.length;
      best.cyberpsychosis = true;
      log("Cyberpsychosis: " + cardOf(best).name + " +" + (3 * best.gear.length) +
          " potenza; sarà sconfitta a fine turno se combatte o ruba.");
      break;
    }
    case "searchGear": {
      var top = pl.deck.slice(-step.n);
      var gears = top.filter(function (id) {
        var c = CARDS[S.cards[id].n];
        return c.type === "Gear" && (c.cost || 0) <= step.maxCost;
      }).slice(0, step.count);
      top.forEach(function (id) { pl.deck = pl.deck.filter(function (x) { return x !== id; }); });
      gears.forEach(function (id) { pl.hand.push(id); });
      top.filter(function (id) { return gears.indexOf(id) < 0; })
        .forEach(function (id) { pl.deck.unshift(id); });
      log(pname(p) + " cerca Gear: aggiunge " + gears.length + " carte alla mano.");
      break;
    }
    case "rivalDiscard": {
      var rv = S.players[opp(p)];
      if (rv.hand.length) {
        var idx = rnd(rv.hand.length);
        var discarded = rv.hand.splice(idx, 1)[0];
        rv.trash.push(discarded);
        log(pname(opp(p)) + " scarta " + CARDS[S.cards[discarded].n].name + ".");
      }
      break;
    }
    case "sashaAttack": {
      if (pl.deck.length) {
        var topId = pl.deck.pop();
        pl.hand.push(topId);
        var inst = findField(p, step.uid);
        if (inst) inst.tempPow = (inst.tempPow || 0) + (CARDS[S.cards[topId].n].cost || 0);
        log("Sasha rivela " + CARDS[S.cards[topId].n].name + " e la aggiunge alla mano (+" +
            (CARDS[S.cards[topId].n].cost || 0) + " potenza).");
      }
      break;
    }
    case "mamanBrigitte": {
      var progs = pl.hand.filter(function (id) { return CARDS[S.cards[id].n].type === "Program"; });
      progs.sort(function (a, b) {
        return botCardValue(p, CARDS[S.cards[a].n]) - botCardValue(p, CARDS[S.cards[b].n]);
      }).slice(0, 2).forEach(function (id) {
        pl.hand = pl.hand.filter(function (x) { return x !== id; });
        pl.trash.push(id);
      });
      log(pname(p) + " scarta 2 Program per Maman Brigitte.");
      S.queue.unshift({ kind: "target", p: p,
        filter: { side: "rival", zone: "field" }, action: "bottom",
        label: "Maman Brigitte: bottom-deck una Unit rivale senza Gear" });
      break;
    }
    case "readyMercLegends": {
      if (!valuePairs(p)) {
        log("Pepe Najarro: nessuna value-pair di Gig, nessuna Legend ready.");
        break;
      }
      var mercCands = botSpentMercLegends(p);
      if (!mercCands.length) {
        log("Pepe Najarro: value-pair presente, ma nessuna MERC Legend spent nell'area Legends.");
        break;
      }
      if (pl.isBot) {
        mercCands.sort(function (a, b) {
          function lv(l) {
            var v = (CARDS[l.n].power || 0);
            if ((l.gear || []).some(function (g) { return S.cards[g].n === "MS01-093"; })) v += 12;
            if (l.faceUp) v += 4;
            if (l.n === "MS01-005A" || l.n === "MS01-073") v += 3;
            return v;
          }
          return lv(b) - lv(a);
        }).slice(0, step.count || 2).forEach(function (l) {
          l.spent = false;
          log("Pepe Najarro: " + CARDS[l.n].name + " torna ready (value-pair).");
        });
      } else {
        S.pending = { type: "pickCard", p: p,
          label: "Pepe Najarro: ready fino a " + (step.count || 2) +
                 " MERC Legends (value-pair presente)",
          options: mercCands.map(function (l) {
            return { uid: l.uid, label: CARDS[l.n].name +
              ((l.gear || []).some(function (g) { return S.cards[g].n === "MS01-093"; })
                ? " (con Overwatch)" : "") + " — ready" };
          }),
          action: "pepeReady", remaining: (step.count || 2) - 1 };
      }
      break;
    }
    case "overwatchSpend": {
      var owTargets = overwatchTargets(p);
      if (!owTargets.length || !pl.hand.length) {
        log("Overwatch: nessun bersaglio spent rivale o mano vuota.");
        break;
      }
      if (pl.isBot) {
        /* In reazione il bersaglio è l'attaccante spent, se lo scarto basta. */
        var owAtk = S.attack && S.attack.p === opp(p)
          ? findField(opp(p), S.attack.attackerUid) : null;
        var owPool = owAtk && owTargets.indexOf(owAtk) >= 0 &&
          pl.hand.some(function (id) {
            return (CARDS[S.cards[id].n].cost || 0) >= (cardOf(owAtk).cost || 0);
          }) ? [owAtk] : owTargets;
        var owBest = null;
        owPool.forEach(function (t) {
          var disc = pl.hand.filter(function (id) {
            return (CARDS[S.cards[id].n].cost || 0) >= (cardOf(t).cost || 0);
          }).sort(function (a, b) {
            return botCardValue(p, CARDS[S.cards[a].n]) -
                   botCardValue(p, CARDS[S.cards[b].n]);
          })[0];
          if (!disc) return;
          var val = botUnitThreat(opp(p), t) -
                    botCardValue(p, CARDS[S.cards[disc].n]) * 0.4;
          if (!owBest || val > owBest.val) owBest = { t: t, disc: disc, val: val };
        });
        if (!owBest) { log("Overwatch: nessuna carta da scartare di costo sufficiente."); break; }
        pl.hand = pl.hand.filter(function (x) { return x !== owBest.disc; });
        pl.trash.push(owBest.disc);
        log("Bot scarta " + CARDS[S.cards[owBest.disc].n].name + " per Overwatch.");
        defeatUnit(opp(p), owBest.t, "Overwatch");
      } else {
        var owHost = overwatchHostsAll(p).filter(function (h) {
          return (h.gear || []).indexOf(step.gearUid) >= 0;
        })[0] || overwatchHostsAll(p)[0];
        var owErr = startOverwatchPick(p, owHost && owHost.uid);
        if (owErr) log("Overwatch: " + owErr + ".");
      }
      break;
    }
    case "judySpend": {
      if (pl.deck.length) {
        var topId2 = pl.deck.pop();
        if (CARDS[S.cards[topId2].n].type === "Program") {
          pl.hand.push(topId2);
          log("Judy Álvarez: " + CARDS[S.cards[topId2].n].name + " va in mano.");
        } else {
          pl.trash.push(topId2);
          log("Judy Álvarez: " + CARDS[S.cards[topId2].n].name + " va nel trash.");
        }
      }
      break;
    }
    default: _executeStepBase(step);
  }
};
function playFreeUnit(p, uidCard) {
  var pl = S.players[p];
  pl.hand = pl.hand.filter(function (x) { return x !== uidCard; });
  pl.trash = pl.trash.filter(function (x) { return x !== uidCard; });
  var inst = { uid: uidCard, n: S.cards[uidCard].n, spent: false, lag: true,
               gear: [], tempPow: 0, canAttackUnitsLag: true };
  pl.field.push(inst);
  log(pname(p) + " gioca gratis " + cardOf(inst).name + " (può attaccare Unit questo turno).");
  var playText = triggerSegment(cardOf(inst), "Play");
  if (playText) resolveEffectText(playText, p, uidCard, cardOf(inst));
}
/* Azioni target aggiuntive */
var _applyTargetBase = applyTargetAction;
applyTargetAction = function (step, cand) {
  var inst = findField(cand.side, cand.uid);
  if (inst && step.action === "adrenaline") {
    inst.lag = false; log(cardOf(inst).name + " guadagna Adrenaline questo turno."); return;
  }
  if (inst && step.action === "tempPowPerGear") {
    var amt = (inst.gear || []).length;
    inst.tempPow = (inst.tempPow || 0) + amt;
    log(cardOf(inst).name + " +" + amt + " potenza (1 per Gear) questo turno.");
    return;
  }
  if (inst && step.action === "blockerTemp") {
    inst.tempBlocker = true;
    if (step.amount) inst.tempPow = (inst.tempPow || 0) + step.amount;
    log(cardOf(inst).name + " guadagna {Blocker} questo turno" +
        (step.amount ? " e +" + step.amount + " potenza" : "") + ".");
    return;
  }
  if (inst && step.action === "losePowerEqualSource") {
    var src = findField(step.p, step.sourceUid);
    var amt2 = src ? powerOf(step.p, src) : 0;
    inst.tempPow = (inst.tempPow || 0) - amt2;
    log(cardOf(inst).name + " -" + amt2 + " potenza questo turno (ora " +
        powerOf(cand.side, inst) + ").");
    return;
  }
  if (inst && step.action === "johnnyLegendBuff") {
    inst.canAttackUnitsLag = true;
    if (/ROCKER/i.test(cardOf(inst).traits || "")) {
      inst.tempPow = (inst.tempPow || 0) + 2;
      log(cardOf(inst).name + " (ROCKER) +2 potenza e può attaccare Unit spent questo turno.");
    } else log(cardOf(inst).name + " può attaccare Unit spent questo turno.");
    return;
  }
  if (inst && step.action === "cyberTarget") {
    var cg = (inst.gear || []).length;
    inst.tempPow = (inst.tempPow || 0) + 3 * cg;
    inst.cyberpsychosis = true;
    log("Cyberpsychosis: " + cardOf(inst).name + " +" + (3 * cg) + " potenza (ora " +
        powerOf(p, inst) + "⚔); sconfitta a fine turno se combatte o ruba.");
    return;
  }
  if (inst && step.action === "gunpointBoth") {
    inst.attackReady = true; inst.tempPow = (inst.tempPow || 0) + 3;
    log(cardOf(inst).name + " può attaccare Unit ready e ha +3 potenza (ora " + powerOf(p, inst) + "⚔).");
    return;
  }
  if (inst && step.action === "attackReady") {
    inst.attackReady = true; log(cardOf(inst).name + " può attaccare Unit ready questo turno."); return;
  }
  if (inst && step.action === "spendCantReady") {
    var wasReadyCant = !inst.spent;
    inst.spent = true; inst.cantReadyUntil = S.players[step.p].turns + 1;
    inst.cantReadyOwner = step.p;
    log(cardOf(inst).name + " viene spent e non può tornare ready fino al prossimo turno di " + pname(step.p) + ".");
    onUnitSpent(cand.side, inst, wasReadyCant);
    return;
  }
  _applyTargetBase(step, cand);
};

/* ---------- Azioni di gioco ---------- */
function playCost(p, card) {
  var cost = card.cost || 0;
  var pl = S.players[p];
  if (card.n === "MS01-030") { // Carnage at the Colosseum
    var big = pl.gigs.filter(function (g) { return g.value >= 8; }).length;
    cost = Math.max(1, cost - big);
  }
  if (card.n === "MS01-104" && S.players[opp(p)].gigs.length >= pl.gigs.length + 2) cost = 3;
  if (card.n === "MS01-134" && pl.fixer.length === 0) cost = 1;
  if (card.n === "MS01-096") { // Zetatech Berserk: -1 per Legend scoperta, min 1
    var fu = pl.legends.filter(function (l) { return l.faceUp && !l.removed; }).length;
    cost = Math.max(1, cost - fu);
  }
  if (card.type === "Program" && pl.programDiscount) {
    cost = Math.max(1, cost - pl.programDiscount);
  }
  return cost;
}
function startTurn(p) {
  var pl = S.players[p];
  S.turn = p;
  pl.turns++;
  pl.soldThisTurn = false;
  pl.calledThisTurn = false;
  pl.programPlayedThisTurn = false;
  pl.yorinobuDrew = false;
  pl.johnnyReadied = false;
  pl.appetite = false; pl.safetyOverride = false; pl.rebootOptics = false;
  pl.stealMinus = 0; pl.goSoloDiscount = 0; pl.rogueEddiesUsed = false;
  log("— Turno " + pl.turns + " di " + pname(p) + " (Gig " + pl.gigs.length +
      "–" + S.players[opp(p)].gigs.length + ") —");
  if (pl.isBot) BOTSEQ = null;
  emitVis("turn", "Turno " + pl.turns + (pl.isBot ? " del bot" : " tuo") +
    " (Gig " + pl.gigs.length + "–" + S.players[opp(p)].gigs.length + ").",
    null, null, "side-" + p, !pl.isBot);
  if (pl.gigs.length >= 7) { endGame(p, "Inizia il turno con " + pl.gigs.length + " Gig."); return; }
  checkOvertime();
  if (S.over) return;
  // Ready (rispettando cantReady)
  pl.field.forEach(function (f) {
    if (f.cantReadyUntil != null && f.cantReadyOwner != null &&
        S.players[f.cantReadyOwner].turns < f.cantReadyUntil) return;
    f.spent = false; f.lag = false; f.tempPow = 0; f.fightBonus = 0; f.tempBlocker = false;
    f.attackReady = false; f.canAttackUnitsLag = false;
  });
  pl.eddies.forEach(function (e) { e.spent = false; });
  /* Regola setup: chi inizia ha 2 Legends spent e restano spent per tutto
     il suo primo turno: la ready phase del turno 1 NON le riattiva.
     Dal suo secondo turno ready normale. Il secondo giocatore parte 0 spent. */
  var firstTurnPenalty = pl.turns === 1 &&
    (S.firstPlayer === p ||
     (S.firstPlayer == null &&
      pl.legends.filter(function (l) { return l.spent; }).length >= 2));
  if (!firstTurnPenalty) {
    pl.legends.forEach(function (l) { if (!l.inField) l.spent = false; });
  } else {
    log(pname(p) + " inizia: 2 Legends restano spent per questo primo turno (1 sola Legend utilizzabile).");
  }
  drawCards(p, 1);
  if (!S.over) emitVis("draw", whoVerb(p, "Il bot pesca", "Peschi") +
    " 1 carta (mano: " + pl.hand.length + " carte).",
    null, null, "hand-" + p, !pl.isBot);
  if (pl.legends.some(function (l) { return l.n === "MS01-072" && l.faceUp && !l.removed; })) {
    var pairs = valuePairs(p);
    if (pairs) { drawCards(p, pairs); log("Hanako Arasaka: pesca " + pairs + " per le value-pair."); }
  }
  if (S.over) return;
  // Gain Gig: scegli un dado (d20 per ultimo)
  if (pl.fixer.length) {
    if (pl.isBot) {
      gainGig(p, botChooseGig(p));
    } else if (pl.fixer.length === 1) {
      gainGig(p, pl.fixer[0]);
    } else {
      S.pending = { type: "gigChoice", p: p };
      saveSim(); renderSim();
      return;
    }
  }
  S.phase = "main";
  saveSim(); renderSim();
  if (pl.isBot) scheduleBot();
}
function gainGig(p, die) {
  var pl = S.players[p];
  pl.fixer = pl.fixer.filter(function (d) { return d !== die; });
  var value = 1 + rnd(die);
  pl.gigs.push({ die: die, value: value });
  log(pname(p) + " guadagna un Gig d" + die + " (valore " + value + ", Street Cred " + streetCred(p) + ").");
  emitVis("gig", whoVerb(p, "Il bot guadagna", "Guadagni") + " un Gig d" + die +
    ": valore " + value + " (Street Cred " + streetCred(p) + ", Gig " +
    pl.gigs.length + " Gig; 7+ a inizio turno vince).", null, null, "gigs-" + p, !isBotSide(p),
    { die: die, value: value, side: p });
  S.phase = "main";
  checkOvertime();
}
function endTurn(p) {
  if (S.punkBoard && p === 0) return punkEndTurn();
  var pl = S.players[p];
  if (!pl.isBot) emitVis("pass", "Passi il turno al bot.", null, null, "side-1", true);
  // Effetti di fine turno noti
  pl.field.slice().forEach(function (f) {
    if (f.n === "MS01-082" && f.spent) { // MaxTac Squadron
      var leg = pl.legends.filter(function (l) { return l.faceUp && l.spent && !l.removed && !l.inField; })[0];
      if (leg) { leg.spent = false; log("MaxTac Squadron: " + CARDS[leg.n].name + " torna ready."); }
    }
    if ((f.gear || []).some(function (g) { return S.cards[g].n === "MS01-095"; })) { // Sandevistan
      f.spent = false; log("Sandevistan: " + cardOf(f).name + " torna ready.");
    }
    if (f.cyberpsychosis && f.foughtThisTurn) {
      f.cyberpsychosis = false;
      S.queue.push({ kind: "defeatUnit", p: p, side: p, uid: f.uid, cause: "Cyberpsychosis" });
    }
    f.foughtThisTurn = false;
  });
  if (pl.field.some(function (f) { return f.n === "MS01-089"; })) { // Saul
    var readied = 0;
    pl.field.forEach(function (f) {
      if (f.spent && readied < 3) { f.spent = false; readied++; }
    });
    if (readied) log("Saul Bright: " + readied + " Unit tornano ready.");
  }
  pl.legends.forEach(function (l) {
    if (l.faceUp && !l.removed && !l.inField &&
        (l.gear || []).some(function (g) { return S.cards[g].n === "MS01-095"; })) {
      l.spent = false; log("Sandevistan: " + CARDS[l.n].name + " torna ready.");
    }
    if ((l.gear || []).some(function (g) { return S.cards[g].n === "MS01-128"; }) &&
        CARDS[l.n].name.split(":")[0].trim() === "V") {
      var rd = 0;
      pl.eddies.forEach(function (e) { if (e.spent && rd < 2) { e.spent = false; rd++; } });
      if (rd) log("Dying Night: " + rd + " Eddies tornano ready.");
    }
  });
  pl.field.forEach(function (f) {
    if ((f.gear || []).some(function (g) { return S.cards[g].n === "MS01-128"; }) &&
        cardOf(f).name.split(":")[0].trim() === "V") {
      var rd2 = 0;
      pl.eddies.forEach(function (e) { if (e.spent && rd2 < 2) { e.spent = false; rd2++; } });
      if (rd2) log("Dying Night: " + rd2 + " Eddies tornano ready.");
    }
  });
  [0, 1].forEach(function (q) {
    S.players[q].field.slice().forEach(function (f) {
      if (q !== p && f.cyberpsychosis && f.foughtThisTurn) {
        f.cyberpsychosis = false;
        S.queue.push({ kind: "defeatUnit", p: q, side: q, uid: f.uid, cause: "Cyberpsychosis" });
      }
      f.foughtThisTurn = false;
      f.tempPow = 0; f.fightBonus = 0; f.tempBlocker = false;
    });
  });
  saveSim();
  if (S.over) { renderSim(); return; }
  if (S.pending || S.queue.length) {
    /* Una decisione (es. protezione Jackie) sospende il cambio turno:
       afterPending avvia il turno successivo a risoluzione finita. */
    S.deferredResume = { kind: "startTurn", p: opp(p) };
    if (!S.pending) processQueue();
    if (!S.pending && !S.queue.length && S.deferredResume) {
      var dr = S.deferredResume; S.deferredResume = null;
      if (!S.over) startTurn(dr.p);
    } else { saveSim(); renderSim(); }
    return;
  }
  startTurn(opp(p));
}
function sellCard(p, uidCard) {
  if (S.punkBoard && p === 0) return punkSell(uidCard);
  var pl = S.players[p];
  var card = CARDS[S.cards[uidCard].n];
  if (pl.soldThisTurn) return "Hai già venduto una carta questo turno.";
  if ((card.keywords || []).indexOf("Sell") < 0) return "Questa carta non ha il tag Sell.";
  pl.hand = pl.hand.filter(function (x) { return x !== uidCard; });
  pl.eddies.push({ uid: uidCard, spent: false });
  pl.soldThisTurn = true;
  if (isBotSide(p)) log(pname(p) + " vende " + card.name + " (Eddies: " + pl.eddies.length + ").");
  else log("Tu vendi una carta (Eddies: " + pl.eddies.length + ").");
  emitVis("sell", isBotSide(p)
      ? "Il bot vende " + card.name + " e guadagna 1 Eddie (ora " + pl.eddies.length + " Eddies)."
      : "Vendi una carta e guadagni 1 Eddie (ora " + pl.eddies.length + " Eddies).",
    uidCard, null, "eddies-" + p, !isBotSide(p));
  saveSim(); renderSim();
  return null;
}
function playCard(p, uidCard, equipTargetUid, payment) {
  if (S.punkBoard && p === 0) return payment ? punkStep({step:"play_card",iid:uidCard,equip_to:equipTargetUid||undefined}, payment) : punkPlay(uidCard, equipTargetUid);
  var pl = S.players[p];
  var card = CARDS[S.cards[uidCard].n];
  var cost = playCost(p, card);
  if (availableEddies(p) < cost) return "Eddies insufficienti (costo " + cost + ").";
  if (card.type === "Gear") {
    if (!equipTargetUid) return "Scegli a chi equipaggiare.";
    var hostCheck = findField(p, equipTargetUid) ||
      pl.legends.filter(function (l) { return l.uid === equipTargetUid && l.faceUp && !l.removed; })[0];
    if (!hostCheck) return "Puoi equipaggiare solo una tua Unit o una Legend scoperta.";
  }
  if (!payment && requestPayment(p, cost,
      { kind: "play", uid: uidCard, equip: equipTargetUid || null })) return null;
  if (!payCostChosen(p, cost, payment)) return "Pagamento non valido.";
  pl.hand = pl.hand.filter(function (x) { return x !== uidCard; });
  if (card.type === "Unit") {
    var inst = { uid: uidCard, n: card.n, spent: false,
                 lag: !innateAdrenaline(card) &&
                      !(card.n === "MS01-083" && S.players[opp(p)].gigs.length > pl.gigs.length) &&
                      card.n !== "MS01-088",
                 gear: [], tempPow: 0,
                 canAttackUnitsLag: card.n === "MS01-088" };
    inst.playedTurn = pl.turns;
    pl.field.push(inst);
    log(pname(p) + " gioca " + card.name + " (" + cost + " €$, potenza " + powerOf(p, inst) + ").");
    emitVis("play", whoVerb(p, "Il bot gioca ", "Giochi ") + card.name + " (" + cost +
      " €$, potenza " + powerOf(p, inst) + ").", uidCard, null, null, !isBotSide(p));
    var playText = triggerSegment(card, "Play");
    if (playText) resolveEffectText(playText, p, uidCard, card);
  } else if (card.type === "Gear") {
    var host = findField(p, equipTargetUid) ||
      pl.legends.filter(function (l) { return l.uid === equipTargetUid; })[0];
    if (!host) { pl.hand.push(uidCard); return "Bersaglio Gear non valido."; }
    host.gear = host.gear || [];
    host.gear.push(uidCard);
    if (card.n === "MS01-059" && host.lag &&
        S.players[opp(p)].gigs.length >= pl.gigs.length + 2) {
      host.lag = false;
      log("Adrenaline Converter: " + CARDS[host.n].name + " guadagna Adrenaline (niente Lag).");
    }
    var hostField = findField(p, host.uid);
    log(pname(p) + " equipaggia " + card.name + " (+" + (card.power || 0) + "⚔) a " +
      CARDS[host.n].name + (hostField ? ": potenza ora " + powerOf(p, hostField) + "⚔." : "."));
    emitVis("equip", whoVerb(p, "Il bot equipaggia ", "Equipaggi ") + card.name + " a " +
      CARDS[host.n].name + ".", uidCard, equipTargetUid, null, !isBotSide(p));
  } else if (card.type === "Program") {
    pl.programPlayedThisTurn = true;
    log(pname(p) + " gioca " + card.name + " (" + cost + " €$).");
    emitVis("program", whoVerb(p, "Il bot gioca il Program ", "Giochi il Program ") +
      card.name + " (" + cost + " €$).", uidCard, null, null, !isBotSide(p));
    trashCard(p, uidCard);
    resolveEffectText(programText(card), p, uidCard, card);
    // Judy Álvarez scoperta: quando giochi un Program BRAINDANCE, +1 a una Unit.
    if (/BRAINDANCE/i.test(card.traits || "") &&
        pl.legends.some(function (l) { return l.n === "MS01-108" && l.faceUp && !l.removed; }) &&
        pl.field.length && !S.pending) {
      S.queue.push({ kind: "target", p: p, filter: { side: "friendly", zone: "field" },
                     action: "tempPow", amount: 1, label: "Judy Álvarez: +1 potenza a una tua Unit" });
      processQueue();
    }
  }
  saveSim(); renderSim();
  return null;
}
function callLegend(p, free, payment, uid) {
  if (S.punkBoard && p === 0) return punkCall(uid);
  var pl = S.players[p];
  if (pl.calledThisTurn) return "Hai già chiamato una Legend questo turno.";
  var faceDown = pl.legends.filter(function (l) { return !l.faceUp && !l.removed && !l.inField; });
  if (!faceDown.length) return "Nessuna Legend coperta da chiamare.";
  if (!free) {
    if (availableEddies(p) < 1) return "Serve 1 €$ per chiamare una Legend.";
    if (!payment && requestPayment(p, 1, { kind: "call" })) return null;
    if (!payCostChosen(p, 1, payment)) return "Pagamento non valido.";
  }
  var leg = (p === 0 && uid && faceDown.filter(function (l) { return l.uid === uid; })[0]) || faceDown[rnd(faceDown.length)];
  leg.faceUp = true;
  pl.calledThisTurn = true;
  log(pname(p) + " chiama una Legend: " + CARDS[leg.n].name + "!");
  emitVis("call", whoVerb(p, "Il bot chiama una Legend: ", "Chiami una Legend: ") +
    CARDS[leg.n].name + "!", leg.uid, null, null, !isBotSide(p));
  var callText = triggerSegment(CARDS[leg.n], "Call");
  if (callText) resolveEffectText(callText, p, leg.uid, CARDS[leg.n]);
  saveSim(); renderSim();
  return null;
}
function goSolo(p, legendUid, payment) {
  if (S.punkBoard && p === 0) return payment ? punkStep({step:"play_legend_solo",iid:legendUid}, payment) : punkGoSolo(legendUid);
  var pl = S.players[p];
  var leg = pl.legends.filter(function (l) { return l.uid === legendUid; })[0];
  if (!leg || leg.removed || leg.inField) return "Legend non disponibile.";
  var card = CARDS[leg.n];
  if ((card.keywords || []).indexOf("Go Solo") < 0) return "Questa Legend non ha Go Solo.";
  var cost = (card.cost || 0) - (pl.goSoloDiscount || 0);
  // Riot Shield rivale: Go Solo costa +2
  if (S.players[opp(p)].field.some(function (f) {
    return (f.gear || []).some(function (g) { return S.cards[g].n === "MS01-094"; });
  })) cost += 2;
  cost = Math.max(1, cost);
  if (availableEddies(p) < cost) return "Eddies insufficienti per Go Solo (" + cost + " €$). " + paymentBreakdown(p, cost);
  if (!payment && requestPayment(p, cost, { kind: "gosolo", uid: legendUid })) return null;
  if (!payCostChosen(p, cost, payment)) return "Pagamento non valido.";
  leg.faceUp = true;
  leg.inField = true;
  var inst = { uid: leg.uid, n: leg.n, spent: false, lag: false,
               gear: leg.gear || [], tempPow: 0, isLegend: true };
  leg.gear = [];
  pl.field.push(inst);
  log(pname(p) + " fa Go Solo con " + card.name + " (" + cost + " €$, potenza " + powerOf(p, inst) + ")!");
  emitVis("gosolo", whoVerb(p, "Il bot fa Go Solo con ", "Fai Go Solo con ") + card.name +
    " (" + cost + " €$, potenza " + powerOf(p, inst) + ")!", leg.uid, null, null, !isBotSide(p));
  var playText = triggerSegment(card, "Play");
  if (playText) resolveEffectText(playText, p, leg.uid, card);
  saveSim(); renderSim();
  return null;
}
/* Abilità {Spend} di Legend/Unit/Gear scoperte e ready. */
function spendAbility(p, uidCard, payment) {
  if (S.punkBoard && p === 0) return punkSpend(uidCard);
  var pl = S.players[p];
  var inst = findField(p, uidCard);
  var leg = pl.legends.filter(function (l) { return l.uid === uidCard; })[0];
  if (!inst && !leg) {
    // Gear equipaggiata: l'host può essere una Unit in campo o una Legend scoperta.
    inst = pl.field.filter(function (f) {
      return (f.gear || []).indexOf(uidCard) >= 0;
    })[0] || null;
    if (!inst) leg = pl.legends.filter(function (l) {
      return (l.gear || []).indexOf(uidCard) >= 0;
    })[0] || null;
  }
  var card = CARDS[S.cards[uidCard].n];
  var text = triggerSegment(card, "Spend");
  if (!text) return "Nessuna abilità Spend.";
  var costMatch = (card.effect || "").match(/(\d+)\s*€\$,\s*\{Spend\}/);
  var cost = costMatch ? +costMatch[1] : 0;
  if (card.n === "MS01-003") {
    cost = Math.max(0, cost - pl.gigs.filter(function (g) { return g.value >= 8; }).length);
  }
  if (card.n === "MS01-093") {
    var owHost2 = inst || leg;
    var owSt = overwatchStatus(p, owHost2 && owHost2.uid);
    if (!owSt.ok) return "Overwatch: " + owSt.reason + ".";
    if (!pl.isBot) {
      /* Niente pagamento anticipato: prima scegli lo scarto (annullabile),
         poi paghi 1 €$, spendi l'host e scegli il bersaglio. */
      return startOverwatchPick(p, owHost2.uid);
    }
  }
  if (!payment && cost > 0 && requestPayment(p, cost, { kind: "spend", uid: uidCard },
      card.n === "MS01-093" ? (inst || leg).uid : null)) return null;
  if (inst) {
    if (inst.spent) return "Carta già spent.";
    if (availableEddies(p, card.n === "MS01-093" ? inst.uid : null) < cost)
      return "Eddies insufficienti.";
    payCostChosen(p, cost, payment, card.n === "MS01-093" ? inst.uid : null);
    inst.spent = true;
    onUnitSpent(p, inst);
  } else if (leg) {
    if (leg.spent || leg.removed || leg.inField) return "Legend già spent.";
    if (!leg.faceUp) return "Legend coperta.";
    if (availableEddies(p, card.n === "MS01-093" ? leg.uid : null) < cost)
      return "Eddies insufficienti.";
    payCostChosen(p, cost, payment, card.n === "MS01-093" ? leg.uid : null);
    leg.spent = true;
    onLegendSpent(p, leg);
  } else return "Carta non trovata.";
  log(pname(p) + " attiva {Spend} di " + card.name + ".");
  emitVis("spend", whoVerb(p, "Il bot attiva l'abilità {Spend} di ",
    "Attivi l'abilità {Spend} di ") + card.name + ".", uidCard, null, null, !isBotSide(p));
  resolveEffectText(text.replace(/^\d+ €\$,?\s*/, ""), p, uidCard, card);
  saveSim(); renderSim();
  return null;
}
function canAttack(p, inst) {
  if (S.punkBoard) return !!(S.punkWaiting && S.punkWaiting.step==="main_phase" && (S.punkWaiting.attackable||[]).indexOf(inst.uid)>=0);
  if (inst.spent) return false;
  if (inst.n === "MS01-115" && !S.players[p].programPlayedThisTurn) return false;
  if (inst.playedTurn === S.players[p].turns &&
      S.players[opp(p)].field.some(function (f) { return f.n === "MS01-050"; })) return false;
  if (cardOf(inst).n === "MS01-076") return false; // Corpo Security
  if (inst.cantAttackUntil != null && inst.cantAttackOwner != null &&
      S.players[inst.cantAttackOwner].turns < inst.cantAttackUntil) return false;
  if (inst.lag && !inst.canAttackUnitsLag) return false;
  return true;
}
function declareAttack(p, attackerUid, targetUid) {
  if (S.punkBoard && p === 0) return punkAttack(attackerUid, targetUid);
  var pl = S.players[p];
  var atk = findField(p, attackerUid);
  if (!atk || !canAttack(p, atk)) return "Questa Unit non può attaccare ora.";
  if (atk.lag && targetUid == null) return "Con Lag può attaccare solo Unit questo turno.";
  if (targetUid) {
    var tgt = findField(opp(p), targetUid);
    if (!tgt) return "Bersaglio non valido.";
    var canHitReady = atk.attackReady ||
      (atk.n === "MS01-021" && streetCred(p) > streetCred(opp(p)) && hasKeyword(tgt, "Blocker"));
    if (!tgt.spent && !canHitReady) return "Puoi attaccare solo Unit spent (salvo effetti).";
  }
  atk.spent = true;
  atk.foughtThisTurn = true;
  onUnitSpent(p, atk);
  S.attack = { p: p, attackerUid: attackerUid, targetUid: targetUid || null, blockedBy: null };
  log(pname(p) + " attacca con " + cardOf(atk).name + " (" + powerOf(p, atk, { attacking: true }) + "⚔) " +
      (targetUid ? "contro " + cardOf(findField(opp(p), targetUid)).name : "l'area Gig rivale") + ".");
  if (isBotSide(p)) emitVis("attack", "Il bot attacca " +
    (targetUid ? cardOf(findField(opp(p), targetUid)).name : "i tuoi Gig") + " con " +
    cardOf(atk).name + " (" + powerOf(p, atk, { attacking: true }) + "⚔).",
    attackerUid, targetUid, targetUid ? null : "gigs-0");
  else emitVis("attack", "Attacchi " +
    (targetUid ? cardOf(findField(opp(p), targetUid)).name : "i Gig del bot") + " con " +
    cardOf(atk).name + " (" + powerOf(p, atk, { attacking: true }) + "⚔).",
    attackerUid, targetUid, targetUid ? null : "gigs-1", true);
  var atkText = triggerSegment(cardOf(atk), "Attack");
  if (atkText) resolveEffectText(atkText, p, attackerUid, cardOf(atk));
  if (atk.n === "MS01-019" && powerOf(p, atk, { attacking: true }) >= 5) {
    drawCards(p, 1);
    log("Swordwise Huscle: potenza 5+, " + pname(p) + " pesca 1.");
  }
  (atk.gear || []).forEach(function (g) {
    var gn = S.cards[g].n;
    if (gn === "MS01-061") { // Kiroshi Optics
      var fd = pl.legends.filter(function (l) { return !l.faceUp && !l.removed; })[0];
      if (fd && !pl.isBot) log("Kiroshi Optics: una tua Legend coperta è " + CARDS[fd.n].name + ".");
      else if (fd) log("Kiroshi Optics: il bot guarda una sua Legend coperta.");
    } else if (gn === "MS01-128") { // Dying Night {Attack}
      S.queue.push({ kind: "gigAdjust", p: p, side: "rival", mode: "decrease", amount: 2,
                     label: "Dying Night: diminuisci un Gig del rivale fino a 2" });
    }
  });
  if (S.queue.length && !S.pending) processQueue();
  if (S.pending) { S.attack.waitingEffect = true; saveSim(); renderSim(); return null; }
  reactionWindow();
  saveSim(); renderSim();
  return null;
}
function reactionWindow() {
  var atk = S.attack;
  if (!atk) return;
  if (!findField(atk.p, atk.attackerUid)) { resolveAttack(); return; }
  var defender = opp(atk.p);
  if (S.players[defender].isBot) {
    /* RISOLUZIONE IMMEDIATA: reazione del bot, combattimento, sconfitte
       (Unit nel Trash subito) e furto Gig avvengono ADESSO, nella stessa
       azione. L'animazione è solo presentazione di uno stato già
       committato: non deve mai rimandare la risoluzione a dopo, né
       essere bloccata da Pausa/coda eventi. */
    VIS.reactionStage = null;
    botReact(defender);
    if (S.attack) resolveAttack();
  } else {
    S.pending = { type: "reaction", p: defender };
  }
}
function resolveAttack() {
  var atk = S.attack;
  if (!atk) return;
  var logStart = S.log.length;
  var atkUid = atk.attackerUid, tgtUid = atk.blockedBy || atk.targetUid;
  S.attack = null;
  var p = atk.p, d = opp(p);
  var attacker = findField(p, atk.attackerUid);
  if (!attacker) { log("L'attaccante non \u00e8 pi\u00f9 in campo: attacco annullato."); afterAttack(p); return; }
  if (!tgtUid) {
    var pow = powerOf(p, attacker, { attacking: true });
    var count = pow === 0 ? 0 : 1 + Math.floor(pow / 10);
    count = Math.max(0, count - (S.players[d].stealMinus || 0));
    if (count === 0) log(cardOf(attacker).name + " non ruba Gig (potenza " + pow + ").");
    else stealGigs(p, count, attacker);
    finishAttackLog(p, d, logStart, atkUid, null);
    return;
  }
  var target = findField(d, tgtUid);
  if (!target) { log("Il bersaglio non \u00e8 pi\u00f9 in campo."); afterAttack(p); return; }
  target.foughtThisTurn = true;
  var aPow = powerOf(p, attacker, { attacking: true, vsLegend: !!target.isLegend, fightingUnit: !target.isLegend });
  var tPow = powerOf(d, target, { vsLegend: !!attacker.isLegend, fightingUnit: !attacker.isLegend });
  var johnnyWins = attacker.n === "MS01-011" && /CORPO/i.test(cardOf(target).traits || "");
  var targetJohnnyWins = target.n === "MS01-011" && /CORPO/i.test(cardOf(attacker).traits || "");
  log("Combattimento: " + cardOf(attacker).name + " " + aPow + "\u2694 vs " +
      cardOf(target).name + " " + tPow + "\u2694.");
  var attackerDies = johnnyWins ? false : (targetJohnnyWins ? true : aPow <= tPow);
  var targetDies = targetJohnnyWins ? false : (johnnyWins ? true : tPow <= aPow);
  if (S.players[d].rebootOptics && targetDies) {
    targetDies = false; S.players[d].rebootOptics = false;
    log("Reboot Optics: " + cardOf(target).name + " non viene sconfitta.");
  }
  if (S.players[p].safetyOverride && attackerDies) {
    S.players[p].safetyOverride = false;
    log("Safety Override: anche " + cardOf(target).name + " viene sconfitta.");
    targetDies = true;
  }
  if (S.players[d].safetyOverride && targetDies && !attackerDies) {
    S.players[d].safetyOverride = false;
    log("Safety Override: anche " + cardOf(attacker).name + " viene sconfitta.");
    attackerDies = true;
  }
  continueCombat({ kind: "combat", stage: "target", p: p, d: d,
    attackerUid: atkUid, targetUid: tgtUid, targetCode: target.n,
    attackerDies: attackerDies, targetDies: targetDies,
    margin: aPow - tPow, logStart: logStart,
    targetDefeated: false, attackerDefeated: false });
}
/* Combattimento a stadi riprendibile: una decisione Jackie dell'umano
   pu\u00f2 sospendere tra sconfitta bersaglio / attaccante / Maelstrom
   senza che il resto della risoluzione vada avanti da solo. */
function continueCombat(st) {
  var p = st.p, d = st.d;
  while (true) {
    if (st.stage === "target") {
      st.stage = "attacker";
      var target = findField(d, st.targetUid);
      if (st.targetDies && target) {
        var r1 = defeatUnit(d, target, "combattimento", { resume: st });
        if (r1 === "pending") return;
        st.targetDefeated = r1 === true;
      }
      continue;
    }
    if (st.stage === "attacker") {
      st.stage = "post";
      var attacker1 = findField(p, st.attackerUid);
      if (st.attackerDies && attacker1) {
        var r2 = defeatUnit(p, attacker1, "combattimento", { resume: st });
        if (r2 === "pending") return;
        st.attackerDefeated = r2 === true;
      }
      continue;
    }
    if (st.stage === "post") {
      st.stage = "maelstrom";
      var attacker2 = findField(p, st.attackerUid);
      if (!st.attackerDies && attacker2) {
        if (attacker2.n === "MS01-011" && !S.players[p].johnnyReadied) {
          S.players[p].johnnyReadied = true;
          attacker2.spent = false;
          log("Johnny Silverhand vince e torna ready.");
        }
        if ((attacker2.gear || []).some(function (g) { return S.cards[g].n === "MS01-026"; })) {
          drawCards(p, 1); log("Satori: " + pname(p) + " pesca 1.");
        }
        if (S.players[p].appetite && st.margin >= 3) {
          S.players[p].appetite = false;
          log("Appetite for Destruction: furto extra.");
          stealGigs(p, 1, attacker2);
          if (S.pending) { S.deferredResume = st; saveSim(); renderSim(); return; }
        }
      }
      continue;
    }
    if (st.stage === "maelstrom") {
      st.stage = "finish";
      var attacker3 = findField(p, st.attackerUid);
      if (st.targetCode === "MS01-079" && st.targetDefeated &&
          !st.attackerDies && attacker3) {
        log("Maelstrom Zealots: l'attaccante viene sconfitto.");
        var r3 = defeatUnit(p, attacker3, "Maelstrom Zealots", { resume: st });
        if (r3 === "pending") return;
      }
      continue;
    }
    finishAttackLog(p, d, st.logStart, st.attackerUid, st.targetUid);
    return;
  }
}
function finishAttackLog(p, d, logStart, atkUid, tgtUid) {
  var lines = S.log.slice(logStart);
  if (lines.length) {
    var ev = emitVis("resolve", "Esito attacco: " + lines[lines.length - 1],
      atkUid, tgtUid, tgtUid ? null : "gigs-" + d);
    ev.lines = lines.slice(0, -1);
  }
  afterAttack(p);
}
function afterAttack(p) {
  saveSim(); renderSim();
  if (S.over) return;
  if (S.players[p].isBot && S.turn === p && !S.pending && !VIS.playing) scheduleBot();
}

/* ---------- Bot euristico (a passi, con eventi visivi) ---------- */
function botHandCounts(p) {
  var counts = {};
  S.players[p].hand.forEach(function (id) {
    var n = S.cards[id].n; counts[n] = (counts[n] || 0) + 1;
  });
  return counts;
}
function botReserve(p) {
  /* Eddies da tenere per risposte difensive / protezione Jackie. */
  var pl = S.players[p], race = botRace(p), reserve = 0;
  var quick = pl.hand.filter(function (id) {
    var c = CARDS[S.cards[id].n];
    return BOT_QUICK_DEFENSE[c.n] && (c.keywords || []).indexOf("Quick") >= 0;
  });
  if (quick.length && (race.theirs >= 4 || race.defendLead ||
      S.players[opp(p)].field.some(function (f) { return powerOf(opp(p), f) >= 8; }))) {
    reserve = Math.min.apply(null, quick.map(function (id) {
      return playCost(p, CARDS[S.cards[id].n]);
    }));
  }
  var jackie = !!jackieProtectionLegend(p);
  if (jackie && pl.field.some(function (f) { return botUnitThreat(p, f) >= 11; }))
    reserve = Math.max(reserve, 1);
  if (botIsGGR(p)) {
    /* Guida: 1 eddie aperto = Jackie protection / Overwatch / Synapse / Call. */
    if (botOverwatchHosts(p).length && pl.hand.length &&
        S.players[opp(p)].field.some(function (f) { return !f.spent && powerOf(opp(p), f) > 0; }))
      reserve = Math.max(reserve, 1);
    if (pl.hand.some(function (id) { return S.cards[id].n === "MS01-102"; }) &&
        pl.legends.some(function (l) { return l.faceUp && !l.removed; }) &&
        pl.field.some(function (f) { return canAttack(p, f); }))
      reserve = Math.max(reserve, 1);
  }
  if (botPro(p)) {
    if (race.mine >= 6 && pl.hand.length) reserve = Math.max(reserve, 1);
  }
  return reserve;
}
function botSellChoice(p) {
  var pl = S.players[p];
  if (pl.soldThisTurn) return null;
  var sellable = pl.hand.filter(function (id) {
    return (CARDS[S.cards[id].n].keywords || []).indexOf("Sell") >= 0;
  });
  if (!sellable.length) return null;
  var counts = botHandCounts(p);
  var race = botRace(p);
  /* La vendita deve sbloccare una giocata vera o essere ramp a basso costo. */
  var avail = availableEddies(p);
  var enables = pl.hand.some(function (id) {
    var c = CARDS[S.cards[id].n];
    return c.type === "Unit" && playCost(p, c) === avail + 1 &&
           botCardValue(p, c) >= 9;
  }) || pl.legends.some(function (l) {
    var c = CARDS[l.n];
    return !l.removed && !l.inField && (c.keywords || []).indexOf("Go Solo") >= 0 &&
           (c.cost || 99) === avail + 1 && (race.closeToWin || race.mustSteal > 0);
  });
  var rampValue = pl.turns <= 2 ? 6.5 : pl.turns <= 4 ? 5.2 : 3.4;
  if (pl.eddies.length >= 7) rampValue -= 2.5;
  if (botIsGGR(p)) {
    /* Guida: vendi fino a 7 eddies, 8 solo se sblocca una giocata vera. */
    if (pl.eddies.length >= 8) rampValue -= 9;
    else if (pl.eddies.length >= 7 && !enables) rampValue -= 6;
    else if (pl.eddies.length < 7) rampValue += 1.2;
  }
  if (pl.hand.length >= 8) rampValue += 2.5;
  if (enables) rampValue += 6;
  var best = null, bestScore = 0.8;
  sellable.forEach(function (id) {
    var c = CARDS[S.cards[id].n];
    var loss = botCardValue(p, c);
    if (counts[c.n] > 1) loss *= 0.45;              // duplicato: vendibile
    if ((c.keywords || []).indexOf("Quick") >= 0 && race.theirs >= 4) loss += 4;
    if (BOT_REMOVAL[c.n] && S.players[opp(p)].field.length) loss += 3;
    if (c.type === "Unit" && (c.cost || 0) <= 4 && pl.turns <= 3) loss += 2.5;
    if (botIsGGR(p)) {
      if (c.n === "MS01-100") loss += 9;        // Memory Relapse: non venderla
      if (c.n === "MS01-093" || c.n === "MS01-095") loss += 5;
      if (c.n === "MS01-011" || c.n === "MS01-086" || c.n === "MS01-098") loss += 4;
      if (c.n === "MS01-102" || c.n === "MS01-103") loss += 3.5;
      if (pl.hand.length <= 4) loss += 2;       // munizioni Overwatch
    }
    var score = rampValue - loss * 0.62;
    if (score > bestScore) { bestScore = score; best = { uid: id, score: score }; }
  });
  return best;
}
function botRemovalTarget(p, c) {
  var rv = S.players[opp(p)];
  var cands = rv.field.slice();
  if (c.n === "MS01-029") cands = cands.filter(function (f) { return powerOf(opp(p), f) <= 4; });
  if (c.n === "MS01-030") {
    var bestFriendly = Math.max.apply(null, S.players[p].field.map(function (f) {
      return powerOf(p, f);
    }).concat([0]));
    cands = cands.filter(function (f) { return powerOf(opp(p), f) < bestFriendly; });
  }
  if (c.n === "MS01-105" || c.n === "MS01-140")
    cands = cands.filter(function (f) { return f.spent; });
  if (c.n === "MS01-034") {
    var d20 = S.players[p].gigs.filter(function (g) { return g.die === 20; })[0];
    cands = cands.filter(function (f) { return powerOf(opp(p), f) <= (d20 ? d20.value : 0); });
  }
  if (!cands.length) return null;
  return cands.sort(function (a, b) {
    return botUnitThreat(opp(p), b) - botUnitThreat(opp(p), a);
  })[0];
}
function botProgramScore(p, c, postCombat) {
  var pl = S.players[p], rv = S.players[opp(p)], race = botRace(p);
  var cost = playCost(p, c);
  var readyThreats = rv.field.filter(function (f) { return !f.spent && powerOf(opp(p), f) > 0; });
  var biggest = readyThreats.slice().sort(function (a, b) {
    return botUnitThreat(opp(p), b) - botUnitThreat(opp(p), a);
  })[0];
  switch (c.n) {
    case "MS01-029": case "MS01-030": case "MS01-105": case "MS01-034": {
      var t = botRemovalTarget(p, c);
      if (!t) return -99;
      var threat = botUnitThreat(opp(p), t);
      /* Non sprecare removal chiave su bersagli irrilevanti. */
      if (threat < 7 && !hasKeyword(t, "Blocker") && race.theirs < 5 && pl.turns < 6) return -4;
      var remScore = threat * 0.95 - cost * 0.7 + (hasKeyword(t, "Blocker") && !t.spent ? 4 : 0) +
             (race.mustSteal > 0 ? 4 : 0);
      return remScore;
    }
    case "MS01-098": { // Reaper: spend all + defeat
      if (!rv.field.length) return -99;
      var myAttackers = pl.field.filter(function (f) {
        return canAttack(p, f) && powerOf(p, f, { attacking: true }) > 0;
      }).length;
      /* Guida: Reaper solo con board per attaccare dopo. Senza board, tienila. */
      if (!pl.field.length || (!myAttackers && !postCombat)) return -8;
      return botFieldThreat(opp(p)) * 0.55 - cost * 0.6 +
             (readyThreats.length >= 2 ? 6 : 0) + myAttackers * 2.5 +
             (botIsGGR(p) && pl.field.length > rv.field.length ? 3 : 0);
    }
    case "MS01-068": { // Live with the Aftermath: giocabile anche con un campo vuoto (FAQ)
      if (!rv.field.length) return -99; // sconfiggerebbe solo una propria Unit
      // Il rivale sceglie la propria Unit da sconfiggere: sacrificherà la più debole.
      var theirWeak = Math.min.apply(null, rv.field.map(function (f) { return botUnitThreat(opp(p), f); }));
      if (!pl.field.length) return theirWeak * 0.9 - cost * 0.5 + 3; // rimozione a senso unico
      var myWeak = Math.min.apply(null, pl.field.map(function (f) { return botUnitThreat(p, f); }));
      return (theirWeak - myWeak) * 0.9 - cost * 0.5 + (rv.field.length > pl.field.length ? 3 : -3);
    }
    case "MS01-133": { // Les Élémens: bottom-deck la più debole
      if (!rv.field.length) return -99;
      var low = rv.field.slice().sort(function (a, b) {
        return powerOf(opp(p), a) - powerOf(opp(p), b);
      })[0];
      var lowThreat = botUnitThreat(opp(p), low);
      if (lowThreat < 6 && rv.field.length > 1 && !hasKeyword(low, "Blocker")) return -3;
      return lowThreat * 0.85 - cost * 0.6;
    }
    case "MS01-140": { // Unlikely Bond
      var spentT = rv.field.filter(function (f) { return f.spent; });
      var readyMine = pl.field.filter(function (f) { return !f.spent; });
      if (!spentT.length || !readyMine.length) return -99;
      return Math.max.apply(null, spentT.map(function (f) { return botUnitThreat(opp(p), f); })) * 0.8 -
             Math.min.apply(null, readyMine.map(function (f) { return botUnitThreat(p, f); })) * 0.7 - 1;
    }
    case "MS01-097": case "MS01-100": { // Spend / Memory Relapse
      var cands = readyThreats.filter(function (f) {
        return c.n !== "MS01-097" || (cardOf(f).cost || 0) <= 4;
      });
      if (!cands.length) return -99;
      var bt = cands.sort(function (a, b) { return botUnitThreat(opp(p), b) - botUnitThreat(opp(p), a); })[0];
      var spendScore = botUnitThreat(opp(p), bt) * 0.62 - cost * 0.55 +
             (hasKeyword(bt, "Blocker") ? 4 : 0) + (postCombat ? -2 : 2) +
             (bt.n === "MS01-011" || bt.n === "MS01-086" ? 4 : 0) +
             (c.n === "MS01-100" && streetCred(p) % 2 === 0 ? 2.5 : 0);
      if (botPro(p) && c.n === "MS01-100") {
        /* Relapse è la carta che vince le race: non spenderla presto su
           minacce medie, tienila per attacker decisivo/blocker lethal. */
        if (pl.turns < 5 && race.theirs < 5 && botUnitThreat(opp(p), bt) < 11 &&
            !hasKeyword(bt, "Blocker")) spendScore -= 3;
        if (race.theirs >= 6) spendScore += 6;
        if (botOvertimeNow()) spendScore += 8;
      }
      return spendScore;
    }
    case "MS01-131": // Chrome Reverie
      if (!biggest) return hasMinGig(p) && !pl.calledThisTurn ? 5 : -99;
      return botUnitThreat(opp(p), biggest) * 0.6 - cost * 0.5 +
             (hasMinGig(p) && !pl.calledThisTurn ? 4 : 0);
    case "MS01-135": case "MS01-138": { // Pyramid Song / Towerfall
      if (!rv.field.length) return -99;
      var zero = rv.field.filter(function (f) { return powerOf(opp(p), f) <= (c.n === "MS01-135" ? 4 : 5); }).length;
      return 2 + rv.field.length * 1.6 + zero * 2 - cost * 0.55 + (postCombat ? -3 : 1);
    }
    case "MS01-027": case "MS01-070": case "MS01-137": case "MS01-099":
      return (pl.hand.length <= 4 ? 8.5 : 5.5) - cost * 0.5;
    case "MS01-134":
      return (pl.hand.length <= 4 ? 9 : 6) - cost * 0.5;
    case "MS01-066": // Bootleg: sell top + eventuale draw 2
      return 5.5 + (pl.gigs.some(function (g) { return g.value % 2 === 0; }) &&
                    pl.gigs.some(function (g) { return g.value % 2 === 1; }) ? 6 : 0) - cost * 0.45;
    case "MS01-033": case "MS01-065": case "MS01-101": case "MS01-139": {
      var adj = c.n === "MS01-101" ? null :
        botBestGigAdjust(p, c.n === "MS01-139" ? "decrease" : c.n === "MS01-033" ? "increase" : "adjust",
                         c.n === "MS01-033" ? 4 : c.n === "MS01-139" ? 3 : 1);
      var gain = adj ? adj.gain : (valuePairs(p) ? 2 : 4);
      return 2.5 + gain - cost * 0.4;
    }
    case "MS01-104": { // We Gotta Live Together
      var units = pl.trash.filter(function (id) {
        var tc = CARDS[S.cards[id].n];
        return tc.type === "Unit" && (tc.cost || 0) <= 3;
      });
      if (!units.length) return -99;
      return units.slice(0, 2).reduce(function (s, id) {
        return s + botCardValue(p, CARDS[S.cards[id].n]) * 0.7;
      }, 0) - cost * 0.5;
    }
    case "MS01-035": // Shattered Memories: punisce chi pesca molto
      if (rv.hand.length >= 6 && pl.hand.length <= 4) return 9;
      return pl.hand.length <= 3 && rv.hand.length >= 5 ? 7 : -6;
    case "MS01-028": { // Appetite: serve un fight vinto di 3+
      var can = pl.field.some(function (a) {
        return canAttack(p, a) && rv.field.some(function (t) {
          return t.spent && powerOf(p, a, { attacking: true }) - powerOf(opp(p), t) >= 3;
        });
      });
      return can && !postCombat ? 7 : -99;
    }
    case "MS01-032": { // Gunpoint Diplomacy
      var killReady = pl.field.some(function (a) {
        return canAttack(p, a) && rv.field.some(function (t) {
          return !t.spent && powerOf(p, a, { attacking: true }) > powerOf(opp(p), t);
        });
      });
      return killReady && !postCombat ? 8 : -4;
    }
    case "MS01-031": { // Detonate (Quick): solo Gear che conta
      var gears = [];
      rv.field.forEach(function (f) {
        (f.gear || []).forEach(function (g) {
          var gc = CARDS[S.cards[g].n];
          if ((gc.power || 0) <= 2) gears.push({ host: f, card: gc });
        });
      });
      if (!gears.length) return -99;
      return Math.max.apply(null, gears.map(function (x) {
        return botCardValue(p, x.card) + botUnitThreat(opp(p), x.host) * 0.25;
      })) - 2;
    }
    case "MS01-067": { // Cyberpsychosis: solo se ribalta steal/fight
      var eq = pl.field.filter(function (f) { return (f.gear || []).length && canAttack(p, f); });
      var flips = eq.some(function (f) {
        var pow = powerOf(p, f, { attacking: true });
        return botStealCount(pow + 3 * f.gear.length) > botStealCount(pow) ||
               rv.field.some(function (t) {
                 return t.spent && pow <= powerOf(opp(p), t) &&
                        pow + 3 * f.gear.length > powerOf(opp(p), t);
               });
      });
      return flips && !postCombat ? 8 : -99;
    }
    case "MS01-102": { // Synapse Burnout
      var n = pl.legends.filter(function (l) { return l.faceUp && !l.removed; }).length;
      var flips2 = n > 0 && pl.field.some(function (a) {
        return canAttack(p, a) && rv.field.some(function (t) {
          return t.spent && powerOf(p, a, { attacking: true }) <= powerOf(opp(p), t) &&
                 powerOf(p, a, { attacking: true }) + n > powerOf(opp(p), t);
        });
      });
      return flips2 && !postCombat ? 7 : -99;
    }
    case "MS01-132": // Floor It in proprio turno: cycle solo con Eddies in eccesso
      return availableEddies(p) >= 6 && pl.hand.length <= 4 ? 3.5 : -99;
    case "MS01-103": case "MS01-136": case "MS01-069":
      return -99; // Quick difensivi: si tengono per la reazione
    default:
      return botCardValue(p, c) * 0.55 - cost * 0.6;
  }
}
function botUnitPlayScore(p, c, postCombat) {
  var pl = S.players[p], rv = S.players[opp(p)], race = botRace(p);
  var cost = playCost(p, c);
  var score = botCardValue(p, c) * 0.82 - cost * 0.62;
  var kw = c.keywords || [];
  if (kw.indexOf("Blocker") >= 0)
    score += race.theirs >= 4 || race.defendLead ? 5 : 2;
  if (innateAdrenaline(c) && !postCombat && rv.gigs.length)
    score += 3 + botProfile(p).aggro * 2;
  /* Effetti Play condizionali: non giocare removal su campo vuoto. */
  if (c.n === "MS01-001" || c.n === "MS01-041") {
    if (!rv.field.length && c.n === "MS01-001") score -= 6;
    if (c.n === "MS01-041")
      score += botFieldThreat(opp(p)) * 0.5 - botFieldThreat(p) * 0.45;
  }
  if ((c.n === "MS01-016" || c.n === "SD02-003") &&
      !rv.field.some(function (f) { return powerOf(opp(p), f) <= 5; })) score -= 4;
  if (c.n === "MS01-118" && pl.hand.filter(function (id) {
    return CARDS[S.cards[id].n].type === "Program";
  }).length < 2) score -= 4;
  if (c.n === "MS01-088") score += valuePairs(p) * 3;
  if (c.n === "MS01-078") score += streetCred(p) % 2 === 0 ? 2.5 : -1;
  if (c.n === "MS01-046") score += pl.gigs.length >= 2 ? 3 : 0;
  if (c.n === "MS01-051" && !rv.field.some(function (f) { return !f.spent; })) score -= 3;
  if (c.n === "MS01-115")
    score += pl.programPlayedThisTurn || pl.hand.some(function (id) {
      return CARDS[S.cards[id].n].type === "Program";
    }) ? 2.5 : -3.5;
  if ((c.n === "MS01-118" || c.n === "MS01-123") && rv.field.length)
    score += Math.max.apply(null, rv.field.map(function (f) {
      return botUnitThreat(opp(p), f);
    })) * 0.45;
  if (botIsGGR(p)) {
    if (c.n === "MS01-076" && pl.turns <= 1 && botRivalBlue(p)) score -= 9;
    if (c.n === "MS01-086") score += botPepeReadyValue(p) * 0.8 +
      (valuePairs(p) ? 2.5 : 0.5);
    if (c.n === "MS01-011") score += rv.field.some(function (f) {
      return /CORPO/i.test(cardOf(f).traits || "");
    }) ? 4 : 1.5;
    if (c.n === "MS01-082") score += pl.legends.some(function (l) {
      return l.faceUp && l.spent && !l.removed && !l.inField;
    }) ? 3.5 : 0.5;
    if (c.n === "MS01-076" && !botRivalBlue(p)) score += 2;
    if (pl.field.length < rv.field.length) score += 2; // tempo: recuperare board
  }
  if (botRivalIsGGR(p) && (kw.indexOf("Blocker") >= 0)) score += 2.5;
  if (pl.field.length >= 4 && !triggerSegment(c, "Play")) score -= 3; // overextend
  if (postCombat && innateAdrenaline(c)) score -= 2;
  return score;
}
function botGearChoice(p, c) {
  var pl = S.players[p], rv = S.players[opp(p)], race = botRace(p);
  var best = null, bestScore = -99;
  pl.field.concat(pl.legends.filter(function (l) {
    return l.faceUp && !l.removed && !l.inField;
  })).forEach(function (host) {
    var pow = powerOf(p, host, { attacking: true });
    var score = botCardValue(p, c) * 0.7 - playCost(p, c) * 0.55;
    score += botUnitThreat(p, host) * 0.22;
    if (canAttack(p, host)) {
      score += 3;
      if (botStealCount(pow + (c.power || 0)) > botStealCount(pow)) score += 6;
      if (rv.field.some(function (t) {
        return t.spent && pow <= powerOf(opp(p), t) && pow + (c.power || 0) > powerOf(opp(p), t);
      })) score += 4;
    }
    if (hasKeyword(host, "Blocker") && (race.theirs >= 4 || race.defendLead)) score += 3;
    if ((c.keywords || []).indexOf("Blocker") >= 0 && !host.spent &&
        (race.theirs >= 4 || race.defendLead)) score += 4;
    if (innateAdrenaline(c) && host.lag) score += 4;
    if (host.spent) score -= 2.5;
    if ((host.gear || []).length >= 2) score -= 1.5;
    if (c.n === "MS01-093") { // Overwatch: V/Jackie/Johnny, non corpi deboli
      if (host.n === "MS01-005A") score += 10;
      else if (host.n === "MS01-073" || host.n === "MS01-011") score += 7;
      else if (host.n === "MS01-076") score -= 8;
      if (pow + 4 >= 10) score += 5;
      if (!pl.hand.length) score -= 4; // servono munizioni da scartare
    }
    if (c.n === "MS01-095") { // Sandevistan: porta Johnny/AV/Jackie a 10
      if (host.n === "MS01-011" || host.n === "MS01-080" || host.n === "MS01-073") score += 6;
      if (pow + 2 >= 10) score += 4;
    }
    if (host.inField === false && host.faceUp && !canAttack(p, host) &&
        c.n !== "MS01-093" && c.n !== "MS01-095") score -= 3;
    if (score > bestScore) { bestScore = score; best = { host: host, score: score }; }
  });
  return best;
}
function botCallScore(p) {
  var pl = S.players[p];
  if (pl.calledThisTurn || availableEddies(p) < 1) return -99;
  var faceDown = pl.legends.filter(function (l) { return !l.faceUp && !l.removed && !l.inField; });
  if (!faceDown.length) return -99;
  var values = faceDown.map(function (l) {
    switch (l.n) {
      case "MS01-074": return S.players[opp(p)].field.some(function (f) { return !f.spent; }) ? 10 : 7;
      case "MS01-072": return 5 + valuePairs(p) * 3;
      case "MS01-106": return pl.hand.some(function (id) {
        return CARDS[S.cards[id].n].type === "Program";
      }) ? 8.5 : 5;
      case "MS01-038": return 7;
      case "MS01-039": return pl.hand.some(function (id) {
        var c = CARDS[S.cards[id].n];
        return c.type === "Gear" && (c.cost || 0) <= 2;
      }) ? 8 : 5;
      case "SD01-001": return 7.5;
      case "MS01-005A": return pl.trash.some(function (id) {
        return /BRAINDANCE/i.test(CARDS[S.cards[id].n].name);
      }) ? 8 : (botIsGGR(p) && botRivalBlue(p) ? 7 : 4.5);
      case "MS01-073": return pl.field.some(function (f) {
          return botUnitThreat(p, f) >= 10;
        }) ? 7 : 5.5; // scoprirlo attiva la protezione
      default: return 4.5;         // corpi Go Solo
    }
  });
  var expected = values.reduce(function (a, b) { return a + b; }, 0) / values.length;
  var callScore = expected - 1.2 + (pl.turns <= 3 ? 1.2 : 0);
  if (botPro(p) && pl.turns >= 4 &&
      !pl.legends.some(function (l) { return l.faceUp && !l.removed; }))
    callScore += 3.5; // Legend scoperta entro midgame o perdi motore/protezione
  return callScore;
}
function botGoSoloCost(p, leg) {
  var pl = S.players[p], c = CARDS[leg.n];
  var cost = (c.cost || 0) - (pl.goSoloDiscount || 0);
  if (S.players[opp(p)].field.some(function (f) {
    return (f.gear || []).some(function (g) { return S.cards[g].n === "MS01-094"; });
  })) cost += 2;
  return Math.max(1, cost);
}
function botGoSoloScore(p, leg, postCombat) {
  var pl = S.players[p], rv = S.players[opp(p)], race = botRace(p);
  var c = CARDS[leg.n], cost = botGoSoloCost(p, leg);
  if (availableEddies(p) < cost) return -99;
  var pow = c.power || 0;
  var score = pow * 1.05 - cost * 0.72;
  if (!postCombat && rv.gigs.length && pow > 0) score += 3 + botStealCount(pow) * 2;
  if (c.n === "MS01-001") { // Adam: defeat a rival Unit
    var t = rv.field.slice().sort(function (a, b) {
      return botUnitThreat(opp(p), b) - botUnitThreat(opp(p), a);
    })[0];
    score += t ? botUnitThreat(opp(p), t) * 0.75 : -7;
  }
  if (c.n === "MS01-073") score -= botIsGGR(p) &&
    pl.field.some(function (f) { return botUnitThreat(p, f) >= 10; }) ? 8 : 4;
  if (c.n === "MS01-005A" && botIsGGR(p)) {
    var hasOverwatch = pl.hand.some(function (id) { return S.cards[id].n === "MS01-093"; });
    if (hasOverwatch && availableEddies(p) >= cost + 4) score += 11; // V+Overwatch=10, ruba 2
    else if (hasOverwatch) score += 4;
    if (botRivalBlue(p) && pl.turns <= 3) score += 4; // vs blu: Go Solo presto
    if (botRivalYellowRed(p)) score += 2.5;
  }
  var blockers = rv.field.filter(function (f) { return !f.spent && hasKeyword(f, "Blocker"); });
  if (blockers.some(function (f) { return powerOf(opp(p), f) >= pow; }) &&
      c.n !== "MS01-001") score -= 5;
  if (race.mustSteal > 0 || pl.gigs.length + botStealCount(pow) >= 7) score += 7;
  /* Un corpo Go Solo generico non vale una Legend a inizio partita:
     serve race, lethal o un effetto Play che cambia il campo. */
  else if (c.n !== "MS01-001" && pl.gigs.length + botStealCount(pow) < 6) score -= 4;
  if (pl.turns <= 2 && cost >= 7) score -= 4;
  return score;
}
function botSpendCandidates(p, postCombat) {
  var pl = S.players[p], out = [];
  function consider(uidCard, card, isLegend, inst) {
    var text = triggerSegment(card, "Spend");
    if (!text) return;
    var costM = (card.effect || "").match(/(\d+) €\$, \{Spend\}/);
    var cost = costM ? +costM[1] : 0;
    if (availableEddies(p) < cost) return;
    var score = -99;
    if (card.n === "MS01-074") { // Padre: set Gig value
      score = valuePairs(p) ? 2 : 7.5;
    } else if (card.n === "MS01-072") { // Hanako: swap Gig
      var mine = pl.gigs, theirs = S.players[opp(p)].gigs;
      if (mine.length && theirs.length) {
        var bestGain = -99;
        mine.forEach(function (g, gi) {
          theirs.forEach(function (h, hi) {
            var copy = mine.map(function (x, j) { return j === gi ? h : x; });
            var rivalCopy = theirs.map(function (x, j) { return j === hi ? g : x; });
            var gain = botGigUtility(p, copy) - botGigUtility(p, mine) -
              (botGigUtility(opp(p), rivalCopy) - botGigUtility(opp(p), theirs)) * 0.7;
            if (gain > bestGain) bestGain = gain;
          });
        });
        score = bestGain > 0.5 ? 3 + bestGain : -99;
      }
    } else if (card.n === "MS01-106") { // Alt: sconto Program / replay
      if (/next Program/.test(text))
        score = pl.hand.some(function (id) { return CARDS[S.cards[id].n].type === "Program"; }) &&
                hasMinGig(p) ? 7 : -99;
      else score = -99; // replay dal trash: non automatizzato in modo affidabile
    } else if (card.n === "MS01-038") { // Muamar: adjust Gig
      var adj = botBestGigAdjust(p, "adjust", 1);
      score = adj ? 3 + adj.gain : 1.5;
    } else if (card.n === "MS01-039") { // River: Gear gratis
      score = pl.hand.some(function (id) {
        var c = CARDS[S.cards[id].n];
        return c.type === "Gear" && (c.cost || 0) <= 2;
      }) && pl.field.length ? 7 : -99;
    } else if (card.n === "MS01-093") { // Overwatch: defeat spent rival
      var targets = S.players[opp(p)].field.filter(function (f) { return f.spent; });
      var discards = pl.hand.filter(function (id) { return true; });
      if (targets.length && discards.length) {
        var bt = targets.sort(function (a, b) {
          return botUnitThreat(opp(p), b) - botUnitThreat(opp(p), a);
        })[0];
        score = botUnitThreat(opp(p), bt) * 0.8 - 4 +
          (bt.n === "MS01-011" || bt.n === "MS01-086" ? 4 : 0);
      }
    } else if (!isLegend && inst) {
      /* Unit {Spend}: solo se non è un attaccante/blocker utile. */
      score = canAttack(p, inst) || hasKeyword(inst, "Blocker") ? -99 : 5;
    } else {
      score = 4;
    }
    if (isLegend) score -= postCombat ? 0.4 : 1.4; // Legend = 1 Eddie
    if (score > 1) out.push({ uid: uidCard, score: score, kind: "spend" });
  }
  pl.legends.forEach(function (l) {
    if (l.faceUp && !l.spent && !l.removed && !l.inField) {
      consider(l.uid, CARDS[l.n], true, null);
      (l.gear || []).forEach(function (g) { consider(g, CARDS[S.cards[g].n], false, l); });
    }
  });
  pl.field.forEach(function (f) {
    if (!f.spent) {
      consider(f.uid, cardOf(f), false, f);
      (f.gear || []).forEach(function (g) { consider(g, CARDS[S.cards[g].n], false, f); });
    }
  });
  return out;
}
/* Sceglie ed esegue la migliore azione non-attacco. Ritorna true se agito. */
function botMainAction(p, postCombat) {
  var pl = S.players[p];
  var reserve = postCombat ? botReserve(p) : 0;
  var candidates = [];
  var sell = botSellChoice(p);
  if (sell) candidates.push({ kind: "sell", uid: sell.uid, score: sell.score });
  pl.hand.forEach(function (id) {
    var c = CARDS[S.cards[id].n];
    var cost = playCost(p, c);
    if (availableEddies(p) < cost) return;
    var score, host = null;
    if (c.type === "Unit") score = botUnitPlayScore(p, c, postCombat);
    else if (c.type === "Gear") {
      var g = botGearChoice(p, c);
      if (!g) return;
      score = g.score; host = g.host.uid;
    } else if (c.type === "Program") score = botProgramScore(p, c, postCombat);
    else return;
    /* Riserva difensiva: non spendere gli Eddies delle risposte Quick
       per una giocata mediocre quando il rivale è vicino a vincere. */
    if (c.type === "Program" && cost > 1 && hasMinGig(p) &&
        pl.legends.some(function (l) {
          return l.n === "MS01-106" && l.faceUp && !l.spent && !l.removed;
        })) score -= 3.5;
    if (c.type === "Gear" && cost <= 2 &&
        pl.legends.some(function (l) {
          return l.n === "MS01-039" && l.faceUp && !l.spent && !l.removed;
        })) score -= 3;
    if (reserve && availableEddies(p) - cost < reserve &&
        !(c.type === "Unit" && (c.keywords || []).indexOf("Blocker") >= 0))
      score -= botPro(p) ? 7 : 6;
    candidates.push({ kind: "play", uid: id, host: host, score: score });
  });
  var callScore = botCallScore(p);
  if (callScore > -90) candidates.push({ kind: "call", score: callScore });
  pl.legends.forEach(function (l) {
    var c = CARDS[l.n];
    if (!l.removed && !l.inField && (c.keywords || []).indexOf("Go Solo") >= 0) {
      var s = botGoSoloScore(p, l, postCombat);
      if (s > -90) candidates.push({ kind: "gosolo", uid: l.uid, score: s });
    }
  });
  candidates = candidates.concat(botSpendCandidates(p, postCombat));
  candidates.sort(function (a, b) { return b.score - a.score; });
  var best = candidates[0];
  if (!best || best.score < (botPro(p) ? 1.3 : 2.2)) return false;
  if (best.kind === "sell") sellCard(p, best.uid);
  else if (best.kind === "play") playCard(p, best.uid, best.host);
  else if (best.kind === "call") callLegend(p, false);
  else if (best.kind === "gosolo") goSolo(p, best.uid);
  else if (best.kind === "spend") spendAbility(p, best.uid);
  return true;
}
/* Valuta un attacco ai Gig tenendo conto del blocker che il rivale
   userebbe davvero (il più economico sufficiente). */
function botStealOutcome(p, attacker) {
  var rv = S.players[opp(p)], race = botRace(p);
  var aPow = powerOf(p, attacker, { attacking: true });
  var count = Math.min(botStealCount(aPow), rv.gigs.length);
  if (!count) return { score: -99, count: 0, blocked: false };
  var stealValue = count * 13;
  if (race.mustSteal > 0) stealValue += Math.min(count, race.mustSteal) * 22;
  if (S.players[p].gigs.length + count >= 7) stealValue += 26;
  if (S.players[p].gigs.length + count >= 6) stealValue += 8;
  /* Alt Cunningham del difensore: se può prevenire, il furto vale meno
     (resta il valore di forzare lo scarto). */
  if (altCountInField(opp(p)) > 0 &&
      rv.gigs.some(function (g) { return botAltPreventDecision(p, g, count); }))
    stealValue = stealValue * 0.65 + 4;
  var blockers = rv.field.filter(function (f) { return !f.spent && hasKeyword(f, "Blocker"); });
  if (!blockers.length) return { score: stealValue, count: count, blocked: false };
  /* Il rivale blocca se gli conviene: valuta il suo miglior blocco. */
  var bestBlock = null;
  blockers.forEach(function (b) {
    var bPow = powerOf(opp(p), b, { vsLegend: !!attacker.isLegend });
    var attackerDies = aPow <= bPow, blockerDies = bPow <= aPow;
    var rivalGain = stealValue * 0.85 +
      (attackerDies ? botUnitThreat(p, attacker) * 0.8 : 0) -
      (blockerDies ? botUnitThreat(opp(p), b) * 0.8 : 2);
    if (!bestBlock || rivalGain > bestBlock.rivalGain)
      bestBlock = { blocker: b, rivalGain: rivalGain, attackerDies: attackerDies, blockerDies: blockerDies };
  });
  if (bestBlock.rivalGain <= 4)
    return { score: stealValue - 2, count: count, blocked: false };
  var score = (bestBlock.blockerDies ? botUnitThreat(opp(p), bestBlock.blocker) * 0.85 : 0) -
              (bestBlock.attackerDies ? botUnitThreat(p, attacker) * 0.85 : 1);
  /* Bait: se un altro attaccante può poi rubare, sacrificare il primo
     attacco per spendere il blocker ha valore. */
  var others = S.players[p].field.filter(function (f) {
    return f.uid !== attacker.uid && canAttack(p, f) && !f.lag &&
           powerOf(p, f, { attacking: true }) > 0;
  });
  if (others.length && blockers.length === 1) score += 7;
  return { score: score, count: 0, blocked: true, blocker: bestBlock.blocker };
}
function botAttackChoice(p) {
  var pl = S.players[p], rv = S.players[opp(p)], race = botRace(p);
  var attackers = pl.field.filter(function (f) { return canAttack(p, f); });
  if (!attackers.length) return null;
  var best = null;
  attackers.forEach(function (atk) {
    var aPow = powerOf(p, atk, { attacking: true });
    /* Costo opportunità: tenere un blocker ready in difesa. */
    var holdValue = 0;
    if (hasKeyword(atk, "Blocker") && (race.theirs >= 4 || race.defendLead)) {
      holdValue += 7;
      var oppStealPotential = rv.field.filter(function (f) {
        return !f.spent && powerOf(opp(p), f) > 0;
      }).reduce(function (sum, f) { return sum + botStealCount(powerOf(opp(p), f)); }, 0);
      var otherBlockers = pl.field.filter(function (f) {
        return f.uid !== atk.uid && !f.spent && hasKeyword(f, "Blocker");
      }).length;
      if (!otherBlockers && oppStealPotential >= 2) holdValue += 6;
      if (race.defendLead) holdValue += 4;
    }
    if (race.defendLead && botUnitThreat(p, atk) >= 10) holdValue += 3;
    if (!atk.lag && rv.gigs.length) {
      var steal = botStealOutcome(p, atk);
      var score = steal.score - holdValue;
      if (botPro(p)) {
        var totalSteal = pl.field.filter(function (f) {
          return canAttack(p, f) && !f.lag && powerOf(p, f, { attacking: true }) > 0;
        }).reduce(function (sum, f) {
          return sum + botStealCount(powerOf(p, f, { attacking: true }));
        }, 0);
        var need = 7 - pl.gigs.length;
        if (need > 0 && totalSteal >= need) score += 12; // lethal multi-attaccante
        if (botOvertimeNow()) score += 18;               // 7 vince subito
        else if (pl.turns >= 7 && pl.gigs.length >= 6) score += 8;
        /* Bait order: contro Blocker/Overwatch/Safety pronti manda prima
           l'attaccante sacrificabile, tieni la minaccia vera per dopo. */
        var rivalTrap = rv.field.some(function (f) {
              return !f.spent && hasKeyword(f, "Blocker");
            }) || (botOverwatchHosts(opp(p)).length && rv.hand.length &&
                   availableEddies(opp(p)) >= 1) ||
            (rv.hand.length >= 2 && availableEddies(opp(p)) >= 2 &&
             botLegendColors(opp(p)).indexOf("yellow") >= 0);
        var atkThreat = botUnitThreat(p, atk);
        if (rivalTrap && totalSteal < need) {
          if (atkThreat <= 8) score += 3;
          else if (atkThreat >= 11) score -= 3;
        }
      }
      /* Rischio Quick rivale quando il furto è critico: piccolo sconto. */
      if (rv.hand.length >= 2 && availableEddies(opp(p)) >= 2 && race.mustSteal > 0)
        score -= 2;
      if (atk.n === "MS01-086") score += botPepeReadyValue(p);
      if (botRivalIsGGR(p) && botOverwatchHosts(opp(p)).length &&
          S.players[opp(p)].hand.length && availableEddies(opp(p)) >= 1) {
        /* Anti-GGR: l'attaccante spent può morire di Overwatch. Bait economico ok,
           minaccia costosa solo se il furto vale il rischio. */
        score -= botUnitThreat(p, atk) >= 10 ? 7 : 1.5;
      }
      if (!best || score > best.score)
        best = { attacker: atk, target: null, score: score, steal: steal };
    }
    rv.field.forEach(function (t) {
      var canHitReady = atk.attackReady ||
        (atk.n === "MS01-021" && streetCred(p) > streetCred(opp(p)) && hasKeyword(t, "Blocker"));
      if (!t.spent && !canHitReady) return;
      var tPow = powerOf(opp(p), t, { vsLegend: !!atk.isLegend });
      var johnny = atk.n === "MS01-011" && /CORPO/i.test(cardOf(t).traits || "");
      var targetDies = johnny || tPow <= aPow;
      var attackerDies = !johnny && aPow <= tPow;
      if (!targetDies) return; // mai attacchi suicidi senza guadagno
      var score = botUnitThreat(opp(p), t) * 0.92 -
                  (attackerDies ? botUnitThreat(p, atk) * 0.88 : 0.8) - holdValue;
      if (atk.n === "MS01-086") score += botPepeReadyValue(p);
      if (t.n === "MS01-011" || t.n === "MS01-086") score += 4;
      if ((t.gear || []).some(function (g) { return S.cards[g].n === "MS01-093"; })) score += 5;
      if (botJackieProtection(opp(p)) && !t.isLegend &&
          (tPow >= 5 || (cardOf(t).cost || 0) >= 5)) score -= 4;
      if (hasKeyword(t, "Blocker") && !t.spent) score += 5; // apre la strada ai furti
      if (atk.n === "MS01-011" && !attackerDies) score += 4; // Johnny torna ready
      if (pl.appetite && aPow - tPow >= 3) score += 9;
      if (!best || score > best.score)
        best = { attacker: atk, target: t, score: score };
    });
  });
  if (!best) return null;
  /* Soglia: attacca solo se guadagna davvero, salvo race disperata. */
  var threshold = race.mustSteal > 0 ? -2 : 3.2;
  if (botPro(p) && !botRivalBlue(p) && (pl.gigs.length >= 4 || pl.turns >= 5 || botOvertimeNow()))
    threshold = Math.min(threshold, 1.0); // pressione: un umano forte non lascia attacchi gratis
  return best.score >= threshold ? best : null;
}
/* Una reazione del bot: Quick/Overwatch e/o Blocker, scelti per valore. */
function botReactStep(d) {
  var atk = S.attack;
  if (!atk || atk._botReacted) return false;
  var attacker = findField(atk.p, atk.attackerUid);
  if (!attacker) return false;
  atk._botReacted = true;
  var pl = S.players[d], race = botRace(d);
  var aPow = powerOf(atk.p, attacker, { attacking: true });
  var stealing = !atk.targetUid;
  var stealCount = stealing ? Math.min(botStealCount(aPow), pl.gigs.length) : 0;
  var target = atk.targetUid ? findField(d, atk.targetUid) : null;
  var acted = false;
  /* Quanto vale fermare questo attacco? */
  var stopValue = 0;
  if (stealing) {
    stopValue = stealCount * 13;
    if (S.players[atk.p].gigs.length + stealCount >= 7) stopValue += 30;
    if (pl.gigs.length - stealCount <= 5 && race.mine >= 6) stopValue += 18;
    if (race.mine - stealCount < 0) stopValue += 0;
    /* Alt Cunningham pronta a prevenire: non sprecare blocco/Quick. */
    if (altCountInField(d) > 0 &&
        pl.gigs.some(function (g) { return botAltPreventDecision(atk.p, g, stealCount); }))
      stopValue *= 0.55;
  } else if (target) {
    var tPow = powerOf(d, target, { vsLegend: !!attacker.isLegend });
    if (tPow <= aPow) stopValue = botUnitThreat(d, target) * 0.9;
  }
  /* Overwatch equipaggiata: sconfitta diretta dell'attaccante spent. */
  var overwatchHost = botOverwatchHosts(d)[0];
  var holdOverwatch = false;
  if (botPro(d) && overwatchHost && stealing) {
    /* Non sparare Overwatch sul primo bait se un blocker economico
       risolve: Overwatch si tiene per la minaccia vera. Sparala se
       l'attaccante è grosso, il furto è critico o manca il blocker. */
    var cheapBlock = pl.field.some(function (f) {
      return !f.spent && hasKeyword(f, "Blocker") &&
        (powerOf(d, f) > aPow || botUnitThreat(d, f) <= 8);
    });
    if (cheapBlock && botUnitThreat(atk.p, attacker) <= 9 && stopValue < 28)
      holdOverwatch = true;
    if ((cardOf(attacker).cost || 0) <= 3 && stopValue < 20 && cheapBlock)
      holdOverwatch = true;
  }
  if (overwatchHost && !holdOverwatch && stopValue >= 12 &&
      overwatchStatus(d, overwatchHost.uid).ok) {
    var discardable = pl.hand.filter(function (id) {
      return (CARDS[S.cards[id].n].cost || 0) >= (cardOf(attacker).cost || 0);
    }).sort(function (a, b) {
      return botCardValue(d, CARDS[S.cards[a].n]) - botCardValue(d, CARDS[S.cards[b].n]);
    })[0];
    if (discardable) {
      var gearUid = overwatchHost.gear.filter(function (g) {
        return S.cards[g].n === "MS01-093";
      })[0];
      spendAbility(d, gearUid); // handler: scarto + sconfitta bersaglio
      return true;
    }
  }
  /* Quick dalla mano: solo se cambiano davvero l'esito. */
  var quicks = pl.hand.filter(function (id) {
    var c = CARDS[S.cards[id].n];
    return (c.keywords || []).indexOf("Quick") >= 0 && availableEddies(d) >= playCost(d, c);
  });
  var bestQuick = null, bestQuickScore = 4;
  quicks.forEach(function (id) {
    var c = CARDS[S.cards[id].n], score = -99;
    if (c.n === "MS01-132") { // Floor It: -1 potenza + pesca
      if (stealing && botStealCount(aPow - 1) < botStealCount(aPow)) score = stopValue * 0.8;
      else if (target && aPow - 1 <= powerOf(d, target) && aPow > powerOf(d, target))
        score = stopValue * 0.55;
      else score = -99; // non sprecarla per un -1 irrilevante
    } else if (c.n === "MS01-103") { // Take Control
      if (stealing && stealCount >= 1)
        score = stopValue >= 24 || stealCount >= 2 ? stopValue * 0.75 : -99;
    } else if (c.n === "MS01-136") { // Reboot Optics
      if (target && powerOf(d, target) <= aPow && aPow > powerOf(d, target))
        score = botUnitThreat(d, target) * 0.85 - 3;
    } else if (c.n === "MS01-069") { // Safety Override
      if (target && powerOf(d, target) <= aPow && aPow > powerOf(d, target))
        score = botUnitThreat(atk.p, attacker) * 0.8 - 3;
    } else if (c.n === "MS01-067" || c.n === "MS01-102") { // buff difensivo
      if (target) {
        var buff = c.n === "MS01-067" ? 3 * (target.gear || []).length
          : pl.legends.filter(function (l) { return l.faceUp && !l.removed; }).length;
        if (buff > 0 && powerOf(d, target) <= aPow && powerOf(d, target) + buff > aPow)
          score = stopValue * 0.7;
      }
    } else if (c.n === "MS01-031") { // Detonate sul Gear dell'attaccante
      var gear = (attacker.gear || []).map(function (g) { return CARDS[S.cards[g].n]; })
        .filter(function (gc) { return (gc.power || 0) <= 2; })[0];
      if (gear && stealing && botStealCount(aPow - (gear.power || 0)) < botStealCount(aPow))
        score = stopValue * 0.7;
      else if (gear && target && aPow - (gear.power || 0) <= powerOf(d, target) &&
               aPow > powerOf(d, target)) score = stopValue * 0.6;
    }
    score -= botCardValue(d, c) * 0.35;
    if (score > bestQuickScore) { bestQuickScore = score; bestQuick = id; }
  });
  if (bestQuick) {
    log("Bot reagisce con " + CARDS[S.cards[bestQuick].n].name + ".");
    playCard(d, bestQuick);
    acted = true;
    if (!findField(atk.p, atk.attackerUid)) return true;
    /* Dopo il Quick ricalcola: se il furto è già fermato, niente blocco. */
    aPow = powerOf(atk.p, attacker, { attacking: true });
    stealCount = stealing ? Math.min(Math.max(0, botStealCount(aPow) - (pl.stealMinus || 0)),
                                       pl.gigs.length) : 0;
    if (stealing && stealCount === 0) return true;
  }
  /* Blocker: il più economico sufficiente, solo se vale la pena. */
  if (stealing && stealCount > 0 && !atk.blockedBy) {
    var blockers = pl.field.filter(function (f) { return !f.spent && hasKeyword(f, "Blocker"); });
    var bestBlock = null, bestBlockScore = 3;
    blockers.forEach(function (b) {
      var bPow = powerOf(d, b, { vsLegend: !!attacker.isLegend });
      var blockerDies = bPow <= aPow, attackerDies = aPow <= bPow;
      var score = stopValue * 0.85 +
        (attackerDies ? botUnitThreat(atk.p, attacker) * 0.8 : 0) -
        (blockerDies ? botUnitThreat(d, b) * 0.85 : 1.5);
      if (b.n === "MS01-013") score += 3;  // La Llorona: +Gig
      if (b.n === "MS01-043") score += 3;  // Augmented: rivale scarta
      if (score > bestBlockScore) { bestBlockScore = score; bestBlock = b; }
    });
    if (bestBlock) {
      bestBlock.spent = true;
      atk.blockedBy = bestBlock.uid;
      log("Bot blocca con " + cardOf(bestBlock).name + ".");
      emitVis("block", "Il bot blocca l'attacco con " + cardOf(bestBlock).name +
        " (" + powerOf(d, bestBlock) + "⚔).", bestBlock.uid, atk.attackerUid);
      if (bestBlock.n === "MS01-013" && pl.gigs.length) {
        var adj = botBestGigAdjust(d, "increase", 3);
        if (adj) adjustGig(d, adj.idx, adj.delta, d);
      }
      if (bestBlock.n === "MS01-043") {
        var rv = S.players[atk.p];
        if (rv.hand.length) {
          var discarded = rv.hand.splice(rnd(rv.hand.length), 1)[0];
          rv.trash.push(discarded);
          log("Augmented Negotiators: " + pname(atk.p) + " scarta " +
              CARDS[S.cards[discarded].n].name + ".");
        }
      }
      onUnitSpent(d, bestBlock);
      acted = true;
    }
  }
  return acted;
}
function botReact(d) {
  var guard = 0;
  while (guard++ < 4 && botReactStep(d)) { /* tutte le reazioni, headless */ }
}
/* Macchina a fasi del turno bot: ogni chiamata esegue UNA azione visibile.
   Fasi: 0 azioni pre-combat, 1 attacchi, 2 azioni post-combat, 3 fine.
   Ritorna: "more" | "pending" | "done" | "over". */
function botStepOnce() {
  if (!S || S.over) return "over";
  if (S.pending) return "pending";
  var p = S.turn;
  if (!S.players[p].isBot) return "done";
  if (!BOTSEQ) BOTSEQ = { phase: 0, guard: 0 };
  var evBefore = VIS.events.length;
  VIS.capturing = true; VIS.logBuffer = [];
  var acted = false, finished = false;
  while (!acted && !finished && !S.over && !S.pending) {
    if (BOTSEQ.guard++ > 40) { BOTSEQ.phase = 3; }
    if (BOTSEQ.phase === 0) {
      if (botMainAction(p, false)) acted = true;
      else BOTSEQ.phase = 1;
    } else if (BOTSEQ.phase === 1) {
      var choice = botAttackChoice(p);
      if (choice) {
        declareAttack(p, choice.attacker.uid, choice.target ? choice.target.uid : null);
        acted = true;
      } else BOTSEQ.phase = 2;
    } else if (BOTSEQ.phase === 2) {
      if (botMainAction(p, true)) acted = true;
      else BOTSEQ.phase = 3;
    } else {
      finished = true;
      log("Bot passa il turno.");
      emitVis("pass", "Il bot passa il turno. Tocca a te!", null, null, "side-0");
      BOTSEQ = null;
      endTurn(p);
      acted = true;
    }
  }
  VIS.capturing = false;
  if (acted && VIS.events.length === evBefore) {
    emitVis("action", VIS.logBuffer[VIS.logBuffer.length - 1] || "Il bot agisce.", null);
  }
  if (VIS.events.length > evBefore) {
    var ev = VIS.events[VIS.events.length - 1];
    var extra = VIS.logBuffer.filter(function (l) { return ev.lines.indexOf(l) < 0; });
    ev.lines = ev.lines.concat(extra);
  }
  saveSim(); renderSim();
  if (S.over) return "over";
  if (S.pending) return "pending";
  if (finished || S.turn !== p) return "done";
  return "more";
}
/* Turno bot completo sincrono (test headless e pulsante Salta). */
function botTurn() {
  var guard = 0;
  while (guard++ < 80) {
    var r = botStepOnce();
    if (r !== "more") break;
  }
}
/* Riproduzione animata in browser: un passo alla volta con banner. */
function scheduleBot() {
  if (typeof document !== "undefined" && simPhonePortrait()) { VIS.portraitPaused = true; return; }
  if (S && S.punkBoard) { punkScheduleBot(); return; }
  if (typeof window === "undefined") { botTurn(); return; }
  if (VIS.timer || VIS.paused) { VIS.playing = true; renderSim(); return; }
  VIS.playing = true;
  VIS.timer = setTimeout(botPlaybackTick, 350);
  renderSim();
}
function botPlaybackTick() {
  VIS.timer = null;
  if (!S || VIS.paused) { renderSim(); return; }
  /* Eventi in coda (inizio turno bot, pesca, Gig, attacco tuo):
     mostrali uno alla volta prima di eseguire il passo successivo. */
  if (VIS.queue.length) {
    setVisCurrent(VIS.queue.shift());
    renderSim();
    animateEvent(VIS.current, null);
    VIS.timer = setTimeout(botPlaybackTick,
      VIS.current.human ? 480 : visDelay());
    return;
  }
  if (!S.players[S.turn].isBot && !VIS.reactionStage) {
    VIS.playing = false; clearVisCurrent(); renderSim(); return;
  }
  if (S.over) { VIS.playing = false; clearVisCurrent(); renderSim(); return; }
  if (S.pending) { VIS.playing = false; renderSim(); return; } // tocca a te reagire/scegliere
  /* Reazione del bot al tuo attacco, passo-passo */
  if (VIS.reactionStage != null && S.attack) {
    if (VIS.reactionStage === 0) {
      VIS.reactionStage = 1;
      var beforeR = captureRects();
      VIS.capturing = true; VIS.logBuffer = [];
      var acted = botReactStep(opp(S.attack.p));
      VIS.capturing = false;
      if (!acted) emitVis("noreact", "Il bot non reagisce all'attacco.", null);
      setVisCurrent(VIS.queue.shift() || VIS.current);
      renderSim();
      animateEvent(VIS.current, beforeR);
      VIS.timer = setTimeout(botPlaybackTick, visDelay());
      return;
    }
    VIS.reactionStage = null;
    var beforeRes = captureRects();
    resolveAttack(); // emette evento esito
    setVisCurrent(VIS.queue.shift() || VIS.current);
    if (S.pending) { VIS.playing = false; renderSim(); animateEvent(VIS.current, beforeRes); return; }
    renderSim();
    animateEvent(VIS.current, beforeRes);
    VIS.timer = setTimeout(botPlaybackTick, visDelay());
    return;
  }
  if (!S.players[S.turn].isBot) { VIS.playing = false; renderSim(); return; }
  var beforeStep = captureRects();
  var r = botStepOnce();
  setVisCurrent(VIS.queue.shift() || VIS.current);
  renderSim();
  animateEvent(VIS.current, beforeStep);
  if (r === "more" || VIS.queue.length) {
    VIS.timer = setTimeout(botPlaybackTick, visDelay());
  } else if (VIS.queue.length) {
    VIS.timer = setTimeout(botPlaybackTick, 480);
  } else {
    /* Ultimo banner (passaggio turno/esito) resta visibile un attimo */
    VIS.timer = setTimeout(function () {
      VIS.timer = null; VIS.playing = false;
      if (!S.pending) clearVisCurrent();
      renderSim();
    }, visDelay());
  }
}
function botPlaybackPause() {
  VIS.paused = !VIS.paused;
  if (S && S.punkBoard) {
    if (VIS.paused && botTimer) { clearTimeout(botTimer); botTimer = null; }
    else if (!VIS.paused && S.punkWaiting && S.punkWaiting.owner === "p2") scheduleBot();
    renderSim(); return;
  }
  if (typeof document !== "undefined" && document.getAnimations) {
    document.getAnimations().forEach(function (a) {
      try { if (VIS.paused) a.pause(); else a.play(); } catch (e) {}
    });
  }
  if (VIS.paused && VIS.timer) { clearTimeout(VIS.timer); VIS.timer = null; }
  if (!VIS.paused && VIS.playing) scheduleBot();
  renderSim();
}
function botPlaybackStep() {
  if (S && S.punkBoard) {
    if (botTimer) { clearTimeout(botTimer); botTimer = null; }
    VIS.paused = true;
    if (S.punkWaiting && S.punkWaiting.owner === "p2") punkBotStep();
    renderSim(); return;
  }
  if (VIS.timer) { clearTimeout(VIS.timer); VIS.timer = null; }
  VIS.paused = true; VIS.playing = true;
  var wasPaused = VIS.paused;
  VIS.paused = false;
  botPlaybackTick();
  VIS.paused = wasPaused;
  if (VIS.timer) { clearTimeout(VIS.timer); VIS.timer = null; }
  renderSim();
}
function botPlaybackSkip() {
  if (S && S.punkBoard) {
    if (botTimer) { clearTimeout(botTimer); botTimer = null; }
    VIS.paused = false;
    var guard = 0;
    while (!S.over && S.punkWaiting && S.punkWaiting.owner === "p2" && guard++ < 80) punkBotStep();
    renderSim(); return;
  }
  if (VIS.timer) { clearTimeout(VIS.timer); VIS.timer = null; }
  if (typeof document !== "undefined") {
    document.querySelectorAll(".sim-fly,.sim-dieroll").forEach(function (el) { el.remove(); });
  if (VIS.dieTimer) { clearInterval(VIS.dieTimer); VIS.dieTimer = null; }
    if (document.getAnimations) document.getAnimations().forEach(function (a) {
      try { a.finish(); } catch (e) {}
    });
  }
  VIS.paused = false; VIS.skipping = true;
  if (VIS.reactionStage != null && S && S.attack) {
    VIS.reactionStage = null;
    botReact(opp(S.attack.p));
    resolveAttack();
  }
  VIS.queue = [];
  if (S && !S.over && !S.pending && S.players[S.turn].isBot) botTurn();
  VIS.queue = []; clearVisCurrent(); VIS.playing = false; VIS.skipping = false;
  saveSim(); renderSim();
}
function botHandScore(p) {
  var pl = S.players[p], prof = botProfile(p);
  var cards = pl.hand.map(function (id) { return CARDS[S.cards[id].n]; });
  var sellable = cards.filter(function (c) {
    return (c.keywords || []).indexOf("Sell") >= 0;
  }).length;
  var units = cards.filter(function (c) { return c.type === "Unit"; });
  var cheapUnits = units.filter(function (c) { return (c.cost || 9) <= 3; }).length;
  var midUnits = units.filter(function (c) { return (c.cost || 9) >= 4 && (c.cost || 9) <= 5; }).length;
  var expensive = cards.filter(function (c) { return (c.cost || 0) >= 7; }).length;
  var gear = cards.filter(function (c) { return c.type === "Gear"; }).length;
  var programs = cards.filter(function (c) { return c.type === "Program"; }).length;
  var removal = cards.filter(function (c) { return BOT_REMOVAL[c.n]; }).length;
  var draw = cards.filter(function (c) {
    return ["MS01-027", "MS01-065", "MS01-070", "MS01-099", "MS01-101",
            "MS01-134", "MS01-137"].indexOf(c.n) >= 0;
  }).length;
  var score = 10;
  score += sellable === 0 ? -9 : sellable <= 2 ? sellable * 4 : 8 - (sellable - 2) * 2;
  score += cheapUnits * 4.5 + midUnits * 2.5;
  if (!units.length) score -= prof.program > 0.8 ? 4 : 11;
  score += removal * 2.5 + draw * 2.5;
  score += programs * (prof.program > 0.8 ? 1.6 : 0.4);
  if (gear && units.length) score += Math.min(gear, 2) * (prof.gear > 0.8 ? 2.5 : 1.2);
  if (gear >= 3 && !units.length) score -= 7;
  score -= Math.max(0, expensive - 1) * 4;
  var avgCost = cards.reduce(function (s, c) { return s + (c.cost || 0); }, 0) /
                Math.max(1, cards.length);
  if (avgCost > 4.2) score -= (avgCost - 4.2) * 4;
  score += cards.reduce(function (s, c) {
    return s + Math.min(4, (BOT_KEY_VALUE[c.n] || 0) * 0.35);
  }, 0);
  return score;
}
function botMulligan(p) {
  var pl = S.players[p], prof = botProfile(p);
  var cards = pl.hand.map(function (id) { return CARDS[S.cards[id].n]; });
  var sellable = cards.filter(function (c) {
    return (c.keywords || []).indexOf("Sell") >= 0;
  }).length;
  var units = cards.filter(function (c) { return c.type === "Unit"; });
  var cheap = units.filter(function (c) { return (c.cost || 9) <= 4; }).length;
  if (botPro(p) && botIsGGR(p)) {
    /* Mulligan GGR Cer0/Chippin: attacker entro turno 2 + vendite pulite.
       Solo Corpo Security o solo bombe costose = mulligan. */
    var attackers = units.filter(function (c) {
      return c.n !== "MS01-076" && (c.cost || 9) <= 5;
    }).length;
    var early = units.some(function (c) {
      return c.n !== "MS01-076" && (c.cost || 9) <= 4;
    });
    if (!attackers) return true;
    if (attackers >= 2 && sellable >= 2) return false;
    if (attackers >= 1 && sellable >= 3) return false;
  }
  if (!sellable && !cheap) return true;
  if (!units.length && prof.program <= 0.8) return true;
  if (cards.filter(function (c) { return (c.cost || 0) >= 7; }).length >= 4) return true;
  return botHandScore(p) < 24;
}
function doMulligan(p) {
  if (S.punkBoard) { punkMulligan(p); log(pname(p) + " fa mulligan."); return; }
  var pl = S.players[p];
  pl.deck = shuffle(pl.deck.concat(pl.hand));
  pl.hand = [];
  for (var i = 0; i < 6; i++) pl.hand.push(pl.deck.pop());
  log(pname(p) + " fa mulligan.");
  emitVis("mulligan", whoVerb(p, "Il bot fa mulligan", "Fai mulligan") +
    ": rimescola e pesca 6 nuove carte.", null, null, "hand-" + p, !isBotSide(p));
}

/* ---------- Preset mazzi top tier (ricostruiti da meta.json) ---------- */
function archetypeDeck(arch, variantIdx) {
  var archCodes = arch.legends.map(function (l) { return l.n; });
  var isGGRArch = archCodes.indexOf("MS01-073") >= 0 &&
                  archCodes.indexOf("MS01-074") >= 0 &&
                  archCodes.indexOf("MS01-005A") >= 0;
  if (variantIdx == null && arch.variants && arch.variants.length && !isGGRArch) variantIdx = 0;
  if (variantIdx == null && isGGRArch && arch.variants) {
    /* Default GGR: lista reale Top 16 Chicago #7 Cer0 (database ufficiale
       Tournament Decks su cyberpunktcg.com, recap WeirdCo 15/12/2026). La variante guida Chippin Cards resta
       selezionabile esplicitamente come variante (kind "guide"). */
    var realIdx = -1;
    arch.variants.forEach(function (v, i) { if (realIdx < 0 && v.kind === "real") realIdx = i; });
    if (realIdx >= 0) variantIdx = realIdx;
  }
  if (variantIdx != null && arch.variants && arch.variants[variantIdx]) {
    var v = arch.variants[variantIdx];
    var vc = arch.legends.map(function (l) { return l.color[0].toUpperCase(); }).sort().join("");
    return {
      name: arch.legends.map(function (l) { return l.name.split(":")[0]; }).join(" / ") +
            " (" + vc + ") — " + v.title,
      legends: arch.legends.map(function (l) { return l.n; }),
      main: v.main.map(function (e) { return { n: e.n, qty: e.qty }; }),
      side: (v.side || []).map(function (e) { return { n: e.n, qty: e.qty }; }),
      meta: { lists: arch.lists, share: arch.share, winRate: arch.winRate, colors: vc },
      reconstructed: v.kind !== "official" && v.kind !== "real", official: v.kind === "official", real: v.kind === "real"
    };
  }
  if (arch.official && arch.official.main) {
    var oc = arch.legends.map(function (l) { return l.color[0].toUpperCase(); }).sort().join("");
    return {
      name: arch.legends.map(function (l) { return l.name.split(":")[0]; }).join(" / ") +
            " (" + oc + ") — lista ufficiale Chicago " + arch.official.place + "° (" + arch.official.player + ")",
      legends: arch.legends.map(function (l) { return l.n; }),
      main: arch.official.main.map(function (e) { return { n: e.n, qty: e.qty }; }),
      side: (arch.official.side || []).map(function (e) { return { n: e.n, qty: e.qty }; }),
      meta: { lists: arch.lists, share: arch.share, winRate: arch.winRate, colors: oc },
      reconstructed: false, official: true
    };
  }
  // Lista legale ricostruita: copie = round(avg) cappate a 3, ordinate per
  // inclusione; riempie fino a 40, taglia oltre 44 mantenendo le più giocate.
  var entries = arch.main.map(function (x) {
    return { n: x.n, qty: Math.max(1, Math.min(3, Math.round(x.avg))),
             pct: x.pct == null ? (x.core ? 100 : 0) : x.pct };
  }).sort(function (a, b) { return b.pct - a.pct; });
  var total = entries.reduce(function (s, e) { return s + e.qty; }, 0);
  var i = 0;
  while (total > 44 && entries.length) {
    var last = entries[entries.length - 1];
    if (last.qty > 1) { last.qty--; total--; }
    else { entries.pop(); total--; }
  }
  while (total < 40) {
    var e = entries[i % entries.length];
    if (e.qty < 3) { e.qty++; total++; }
    i++;
    if (i > 200) break;
  }
  var colors = arch.legends.map(function (l) { return l.color[0].toUpperCase(); }).sort().join("");
  return {
    name: arch.legends.map(function (l) { return l.name.split(":")[0]; }).join(" / ") +
          " (" + colors + ")",
    legends: arch.legends.map(function (l) { return l.n; }),
    main: entries.map(function (e) { return { n: e.n, qty: e.qty }; }),
    meta: { lists: arch.lists, share: arch.share, winRate: arch.winRate, colors: colors },
    reconstructed: true
  };
}
function savedDeckSpec(deck) {
  if (!deck) return null;
  var legends = [], main = [], side = [];
  (deck.cards || []).forEach(function (e) {
    if (!CARDS[e.cardNumber]) return;
    if (e.zone === "legend") legends.push(e.cardNumber);
    else if (e.zone === "main") main.push({ n: e.cardNumber, qty: e.quantity });
    else if (e.zone === "side") side.push({ n: e.cardNumber, qty: e.quantity });
  });
  return { name: deck.name, legends: legends, main: main, side: side, reconstructed: false };
}
function deckEntryTotal(entries) {
  return (entries || []).reduce(function (t, e) { return t + (+e.qty || +e.quantity || 0); }, 0);
}
function savedDeckCounts(deck) {
  var counts = { legend: 0, main: 0, side: 0 }, copies = {}, unknown = 0, badQty = false;
  ((deck && deck.cards) || []).forEach(function (e) {
    var q = +e.quantity || 0;
    if (counts[e.zone] == null) return;
    counts[e.zone] += q;
    if (!CARDS[e.cardNumber]) unknown++;
    if (q <= 0) badQty = true;
    if (e.zone !== "legend") copies[e.cardNumber] = (copies[e.cardNumber] || 0) + q;
  });
  var overCopies = Object.keys(copies).some(function (n) { return copies[n] > 3; });
  var legendCodes = ((deck && deck.cards) || []).filter(function (e) { return e.zone === "legend"; })
    .map(function (e) { return e.cardNumber; });
  var legendsOk = legendCodes.length === 3 && new Set(legendCodes).size === 3 &&
    legendCodes.every(function (n) { return CARDS[n] && CARDS[n].type === "Legend"; });
  counts.valid = legendsOk && counts.main === 40 && counts.side >= 0 && counts.side <= 7 && !unknown && !badQty && !overCopies;
  counts.legendsOk = legendsOk;
  return counts;
}
function parseDecklist(text) {
  var legends = [], main = [], side = [], unmatched = [], deckName = "", zone = "main";
  var lines = String(text || "").split(/\r?\n/);
  function norm(s) {
    return String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, " ").trim();
  }
  function headerZone(rawLine) {
    var s = rawLine.trim().replace(/^\/\/+\s*/, "").replace(/^#+\s*/, "").trim();
    var m = s.match(/^([A-Za-zÀ-ÿ][A-Za-zÀ-ÿ ]*?)(?:\s*\(\d+\))?\s*:?\s*$/);
    if (!m) return null;
    var h = norm(m[1]);
    if (h === "legend" || h === "legends") return "legend";
    if (h === "side" || h === "sideboard" || h === "side board") return "side";
    if (h === "main" || h === "main deck" || h === "maindeck" || h === "deck" || h === "mazzo") return "main";
    if (["unit", "units", "unita", "program", "programs", "programma", "programmi",
         "gear", "gears", "altre", "other", "others"].indexOf(h) >= 0) return "category";
    return null;
  }
  var firstIdx = lines.findIndex(function (l) { return l.trim(); });
  var titleIdx = -1;
  if (firstIdx >= 0) {
    var first = lines[firstIdx].trim();
    var hasSection = lines.slice(firstIdx + 1).some(function (l) { return headerZone(l); });
    if (hasSection && !headerZone(first) && !/^\d/.test(first) && !/^\/\//.test(first)) {
      deckName = first.replace(/^#+\s*/, "").trim();
      titleIdx = firstIdx;
    }
  }
  function pushEntry(list, n, qty) {
    var e = list.filter(function (x) { return x.n === n; })[0];
    if (e) e.qty += qty; else list.push({ n: n, qty: qty });
  }
  lines.forEach(function (rawLine, idx) {
    if (idx === titleIdx) return;
    var t = rawLine.trim();
    if (!t) return;
    var hz = headerZone(t);
    if (hz === "category") { if (zone === "legend") zone = "main"; return; }
    if (hz) { zone = hz; return; }
    if (/^(\/\/|#)/.test(t) || /^[A-Za-zÀ-ÿ][A-Za-zÀ-ÿ ]*\(\d+\)\s*:?$/.test(t)) {
      zone = "unknown";
      unmatched.push(t + " (sezione non riconosciuta)");
      return;
    }
    var qty = 1, namePart = t, m;
    if ((m = t.match(/^(\d+)\s*[x×]?\s*(.+)$/))) { qty = parseInt(m[1], 10); namePart = m[2]; }
    else if ((m = t.match(/^(.+?)\s*[x×]\s*(\d+)$/))) { namePart = m[1]; qty = parseInt(m[2], 10); }
    namePart = namePart.replace(/\s*\([A-Za-z0-9-]+\)\s*$/, "").trim();
    var codeMatch = t.toUpperCase().match(/\b([A-Z]{2,}\d*-\d{3}[A-Z]?)\b/);
    var card = codeMatch && CARDS[codeMatch[1]] ? CARDS[codeMatch[1]] :
      Object.keys(CARDS).map(function (k) { return CARDS[k]; })
        .filter(function (c) { return norm(c.name) === norm(namePart); })[0];
    if (!card || zone === "unknown") { unmatched.push(t); return; }
    if (zone === "side") pushEntry(side, card.n, qty);
    else if (zone === "legend" && card.type === "Legend") { if (legends.indexOf(card.n) < 0) legends.push(card.n); }
    else if (zone === "main" && card.type === "Legend") { if (legends.indexOf(card.n) < 0) legends.push(card.n); }
    else pushEntry(main, card.n, qty);
  });
  return { name: deckName || "Mazzo importato", legends: legends.slice(0, 3),
           main: main, side: side, unmatched: unmatched, reconstructed: false };
}

/* ---------- Interfaccia ---------- */
var SIM_CSS = [
"#view-sim{--cp-yellow:#fcee0a;--cp-cyan:#37c8e8;--cp-green:#8dff2e;--cp-magenta:#ff2a6d;--cp-night:#04101d;--cp-panel:rgba(6,24,40,.92);font-family:'Arial Narrow','Helvetica Neue Condensed',Arial,sans-serif}",
"#view-sim .panel{background:var(--cp-panel);border:1px solid rgba(55,200,232,.45);border-radius:14px}",
"#view-sim h3{color:var(--cp-green);text-transform:uppercase;letter-spacing:.08em}",
/* Board: notte blu con griglia sottile, due metà speculari */
"#view-sim .sim-board{position:relative;display:flex;flex-direction:column;gap:6px;padding:10px;border:1px solid rgba(55,200,232,.5);border-radius:16px;background:linear-gradient(rgba(55,200,232,.055) 1px,transparent 1px),linear-gradient(90deg,rgba(55,200,232,.055) 1px,transparent 1px),radial-gradient(120% 90% at 50% 0%,#0a2438 0%,var(--cp-night) 65%);background-size:34px 34px,34px 34px,100% 100%;box-shadow:inset 0 0 60px rgba(0,0,0,.65)}",
"#view-sim .sim-side{display:grid;grid-template-columns:minmax(240px,320px) 1fr 128px;gap:10px;align-items:start;background:rgba(4,18,32,.55);border:1px solid rgba(55,200,232,.28);border-radius:14px;padding:8px 10px}",
"#view-sim .sim-side.you{border-color:rgba(141,255,46,.45)}",
"#view-sim .sim-side .who{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:6px 14px;align-items:center;text-transform:uppercase;letter-spacing:.08em;font-size:13px;color:#cfeef8}",
"#view-sim .sim-side .who b{color:#fff;font-size:15px}",
"#view-sim .sim-side .who .turno{color:var(--cp-green);font-weight:800}",
"#view-sim .sim-legends{display:flex;gap:6px;align-items:flex-start;min-height:128px}",
"#view-sim .sim-dice{display:flex;gap:7px;margin-top:8px;align-items:center}",
"#view-sim .sim-die{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border:1.5px solid rgba(207,238,248,.75);color:#cfeef8;font-size:11px;font-weight:800;background:rgba(0,0,0,.35)}",
"#view-sim .sim-die.d4{clip-path:polygon(50% 0,100% 100%,0 100%)}",
"#view-sim .sim-die.d6{border-radius:6px}",
"#view-sim .sim-die.d8{clip-path:polygon(50% 0,100% 50%,50% 100%,0 50%)}",
"#view-sim .sim-die.d10{clip-path:polygon(50% 0,100% 38%,82% 100%,18% 100%,0 38%)}",
"#view-sim .sim-die.d12{clip-path:polygon(50% 0,93% 25%,93% 75%,50% 100%,7% 75%,7% 25%)}",
"#view-sim .sim-die.d20{clip-path:polygon(25% 0,75% 0,100% 50%,75% 100%,25% 100%,0 50%)}",
"#view-sim .sim-die.gone{opacity:.22}",
"#view-sim .sim-fieldzone{min-height:128px;border:1px solid rgba(55,200,232,.22);border-radius:12px;padding:6px;background:rgba(0,0,0,.22)}",
"#view-sim .sim-row{display:flex;flex-wrap:wrap;gap:8px;align-items:flex-start;min-height:44px}",
"#view-sim .sim-gigbar{display:flex;align-items:center;gap:10px;margin-bottom:6px}",
"#view-sim .sim-gigcount{border:1.5px solid var(--cp-cyan);border-radius:10px;padding:3px 12px;text-align:center;color:var(--cp-cyan);font-weight:900;font-size:19px;line-height:1.05;background:rgba(0,0,0,.4)}",
"#view-sim .sim-side.you .sim-gigcount{border-color:#facc15;color:#fde68a}",
"#view-sim .sim-gigcount small{display:block;font-size:10px;letter-spacing:.12em;color:#cfeef8}",
"#view-sim .sim-gig{display:inline-flex;flex-direction:column;align-items:center;justify-content:center;width:46px;height:46px;background:rgba(0,0,0,.5);border:2px solid var(--cp-cyan);color:#fff;font-weight:900;font-size:18px;border-radius:10px}",
"#view-sim .sim-gig small{font-size:9px;color:var(--cp-cyan)}",
"#view-sim .sim-rail{display:flex;flex-direction:column;gap:8px}",
"#view-sim .sim-stat{border:1px solid rgba(55,200,232,.5);border-radius:12px;padding:6px 10px;background:rgba(0,0,0,.42);color:#cfeef8;text-transform:uppercase;letter-spacing:.1em;font-size:11px}",
"#view-sim .sim-stat b{display:block;font-size:21px;color:var(--cp-cyan);letter-spacing:0}",
"#view-sim .sim-side.you .sim-stat b{color:var(--cp-green)}",
/* Carte */
"#view-sim .sim-card{position:relative;width:104px;border:2px solid rgba(207,238,248,.35);background:#081826;color:#f5f5f0;padding:4px;cursor:pointer;text-align:left;font-size:11px;line-height:1.25;border-radius:9px;transition:transform .15s,box-shadow .15s}",
"#view-sim .sim-card.big{width:150px;font-size:12px}",
"#view-sim .sim-card img{width:100%;display:block;aspect-ratio:63/88;object-fit:cover;background:#10283c;border-radius:6px}",
"#view-sim .sim-card .nm{font-weight:800;margin-top:3px;text-transform:uppercase}",
"#view-sim .sim-card .meta{color:#b9d9e6}",
"#view-sim .sim-card .tx{display:none;margin-top:4px;color:#e8f6fb;white-space:pre-wrap;max-height:180px;overflow:auto}",
"#view-sim .sim-card.noimg .tx{display:block}",
"#view-sim .sim-card.noimg img{display:none}",
"#view-sim .sim-card .cost{position:absolute;top:6px;left:6px;background:var(--cp-yellow);color:#000;font-weight:900;padding:2px 7px;font-size:14px;z-index:2;border-radius:4px}",
"#view-sim .sim-card.spent{filter:grayscale(.65) brightness(.72)}",
"#view-sim .sim-card .spenttag{position:absolute;inset:auto 4px 42% 4px;z-index:3;background:rgba(0,0,0,.82);border:1.5px solid var(--cp-magenta);color:#ff7aa5;font-weight:900;letter-spacing:.18em;text-align:center;padding:3px 0;transform:rotate(-8deg);font-size:13px}",
"#view-sim .sim-card.lag{outline:2px dashed var(--cp-magenta)}",
"#view-sim .sim-card.sel{border-color:var(--cp-green);box-shadow:0 0 0 2px rgba(141,255,46,.55),0 8px 22px rgba(0,0,0,.6)}",
/* Dorso carta giallo/nero (disegno CSS nostro) */
"#view-sim .sim-card.facedown{background:repeating-linear-gradient(115deg,var(--cp-yellow) 0 16px,#0a0a0a 16px 21px);color:#000;min-height:132px;overflow:hidden}",
"#view-sim .sim-card.facedown .backlogo{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;writing-mode:vertical-rl;transform:rotate(180deg);font-weight:900;font-style:italic;letter-spacing:.22em;font-size:17px;color:#0a0a0a;text-shadow:1px 1px 0 rgba(252,238,10,.7)}",
"#view-sim .sim-card.facedown .nm{position:absolute;left:4px;bottom:22px;background:#000;color:var(--cp-yellow);padding:2px 6px;font-size:10px;z-index:2}",
"#view-sim .sim-card.facedown .meta{position:absolute;left:4px;bottom:4px;background:#000;color:#fff;padding:1px 6px;font-size:10px;text-transform:uppercase;letter-spacing:.12em;z-index:2}",
"#view-sim .sim-card.facedown.spent{transform:rotate(90deg) scale(.74);margin:14px -8px}",
/* Mani a ventaglio */
"#view-sim .sim-fan{display:flex;justify-content:center;align-items:flex-end;padding:14px 6px 2px;min-height:120px}",
"#view-sim .sim-fan .sim-card{width:132px;margin-left:-38px;transform-origin:50% 130%;box-shadow:-6px 8px 18px rgba(0,0,0,.55)}",
"#view-sim .sim-fan .sim-card:first-child{margin-left:0}",
"#view-sim .sim-fan .sim-card:nth-child(1){transform:rotate(-9deg) translateY(10px)}",
"#view-sim .sim-fan .sim-card:nth-child(2){transform:rotate(-6deg) translateY(4px)}",
"#view-sim .sim-fan .sim-card:nth-child(3){transform:rotate(-3deg)}",
"#view-sim .sim-fan .sim-card:nth-child(4){transform:rotate(0deg)}",
"#view-sim .sim-fan .sim-card:nth-child(5){transform:rotate(3deg)}",
"#view-sim .sim-fan .sim-card:nth-child(6){transform:rotate(6deg) translateY(4px)}",
"#view-sim .sim-fan .sim-card:nth-child(7){transform:rotate(9deg) translateY(10px)}",
"#view-sim .sim-fan .sim-card:nth-child(n+8){transform:rotate(11deg) translateY(14px)}",
"#view-sim .sim-fan .sim-card:active,#view-sim .sim-fan .sim-card.sel{transform:rotate(0deg) translateY(-16px) scale(1.06);z-index:5}",
"#view-sim .sim-fan.opp{min-height:64px;padding:2px 6px 0;align-items:flex-start}",
"#view-sim .sim-fan.opp .sim-back{width:64px;height:90px;margin-left:-30px;border:2px solid rgba(0,0,0,.6);border-radius:7px;background:repeating-linear-gradient(115deg,var(--cp-yellow) 0 11px,#0a0a0a 11px 15px);box-shadow:-4px 5px 12px rgba(0,0,0,.5);transform-origin:50% -30%}",
"#view-sim .sim-fan.opp .sim-back:first-child{margin-left:0}",
"#view-sim .sim-fan.opp .sim-back:nth-child(odd){transform:rotate(7deg)}",
"#view-sim .sim-fan.opp .sim-back:nth-child(even){transform:rotate(-7deg)}",
"#view-sim .sim-hand{display:flex;flex-wrap:wrap;gap:10px;justify-content:center;padding:10px}",
"#view-sim .sim-label{font-size:11px;text-transform:uppercase;letter-spacing:.16em;color:var(--cp-cyan);margin:6px 0 4px;font-weight:700}",
"#view-sim .sim-log{max-height:150px;overflow:auto;font-size:13px;line-height:1.45;background:rgba(0,0,0,.5);border:1px solid rgba(55,200,232,.3);border-radius:10px;padding:10px}",
"#view-sim .sim-actions{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0}",
"#view-sim .btn{min-height:48px;padding:10px 18px;font-weight:800;text-transform:uppercase;letter-spacing:.06em;border-radius:10px;border:1.5px solid rgba(55,200,232,.6);background:rgba(4,24,40,.9);color:#e8f6fb}",
"#view-sim .btn.primary{background:rgba(20,46,10,.92);color:var(--cp-green);border-color:var(--cp-green)}",
"#view-sim .sim-modal{position:fixed;inset:0;background:rgba(2,8,16,.78);z-index:90;display:flex;align-items:center;justify-content:center;padding:14px}",
"#view-sim .sim-modal .box{background:#050f1a;border:2px solid var(--cp-green);border-radius:20px;box-shadow:0 0 34px rgba(141,255,46,.28);max-width:980px;width:100%;max-height:92dvh;overflow:auto;padding:20px;color:#eef9ff;text-align:left}",
"#view-sim .sim-modal .box h3{color:var(--cp-green);font-size:22px;margin-top:0}",
"#view-sim .sim-modal .sim-actions{justify-content:center}",
"#view-sim .sim-modal .btn{min-width:190px;min-height:58px;font-size:17px;border-radius:14px}",
/* Barra decisionale integrata nel layout: il campo si restringe ma resta
   SEMPRE visibile (mai popup a tutto schermo durante le decisioni) */
"#view-sim .sim-decisionbar{flex:0 0 auto;max-height:32dvh;overflow:auto;overscroll-behavior:contain;touch-action:pan-y;background:rgba(3,14,8,.97);border:2px solid var(--cp-green);border-radius:14px;padding:7px 10px;margin:2px 0;color:#eef9ff;box-shadow:0 -6px 24px rgba(0,0,0,.55)}",
"#view-sim .sim-decisionbar h3{margin:0 0 3px;font-size:16px;color:var(--cp-green)}",
"#view-sim .sim-decisionbar p{margin:2px 0 6px;font-size:13px;line-height:1.3}",
"#view-sim .sim-decisionbar .sim-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center}",
"#view-sim .sim-decisionbar .btn{min-height:44px;padding:6px 12px;font-size:14px;flex:1 1 auto}",
"#view-sim .sim-decisionbar .btn.primary{background:rgba(20,46,10,.95);color:var(--cp-green);border-color:var(--cp-green)}",
"#view-sim .sim-card.can-block,#view-sim .sim-card.can-target{border-color:var(--cp-green);box-shadow:0 0 0 3px rgba(141,255,46,.9),0 0 26px rgba(141,255,46,.75);cursor:pointer}",
"#view-sim .sim-card .blocktag{position:absolute;left:2px;right:2px;bottom:2px;z-index:4;background:rgba(3,20,8,.92);border:1.5px solid var(--cp-green);color:var(--cp-green);font-weight:900;font-size:10px;letter-spacing:.06em;text-align:center;padding:2px 0;border-radius:5px}",
/* Badge potenza effettiva: sempre visibile su Unit/Legend/Gear */
"#view-sim .sim-card .powbadge{position:absolute;top:5px;right:5px;z-index:3;background:#0a2438;border:2px solid var(--cp-cyan);color:#fff;font-weight:900;padding:1px 6px;font-size:14px;border-radius:999px;line-height:1.25;text-shadow:0 1px 2px #000}",
"#view-sim .sim-card .powbadge.buffed{border-color:var(--cp-green);color:var(--cp-green)}",
"#view-sim .sim-card .powbadge.nerfed{border-color:var(--cp-magenta);color:#ff7aa5}",
"#view-sim .sim-stage .sim-card .powbadge{font-size:12px;padding:0 5px;top:3px;right:3px}",
"#view-sim .sim-stage .sim-card .gearmeta{bottom:16px}",
"#view-sim .sim-zoom img{width:min(72vw,420px);display:block;margin:0 auto;border-radius:12px}",
"#view-sim select,#view-sim textarea{width:100%;padding:12px;background:#04101d;color:#fff;border:1px solid rgba(55,200,232,.5);border-radius:10px;margin:4px 0 10px;font-size:16px}",
"#view-sim .sim-progress{height:14px;background:#10283c;border:1px solid rgba(55,200,232,.5);border-radius:8px;margin:8px 0;overflow:hidden}",
"#view-sim .sim-progress i{display:block;height:100%;background:var(--cp-green);width:0}",
"@media (min-width:900px){#view-sim .sim-card{width:118px;font-size:12px}#view-sim .sim-fan .sim-card{width:148px}}",
"@media (max-width:760px){#view-sim .sim-side{grid-template-columns:1fr 104px}#view-sim .sim-fieldzone{grid-column:1/-1;order:3}#view-sim .sim-fan .sim-card{width:104px;margin-left:-44px}#view-sim .sim-legends .sim-card{width:82px}}",
/* Board a tutto schermo, proporzioni tipo tavolo da gioco (layout nostro) */
"#view-sim .sim-board{width:calc(100vw - 12px);margin-left:calc(50% - 50vw + 6px);min-height:calc(100dvh - 190px)}",
"#view-sim .sim-side{grid-template-columns:minmax(300px,380px) 1fr 118px;background:transparent;border:0;padding:4px 6px}",
"#view-sim .sim-legends .sim-card{width:112px}",
"#view-sim .sim-card.facedown{min-height:150px}",
"#view-sim .sim-fieldzone{min-height:196px;background:repeating-linear-gradient(90deg,transparent 0 158px,rgba(55,200,232,.16) 158px 160px),rgba(0,0,0,.18)}",
"#view-sim .sim-fan .sim-card{width:158px;margin-left:-52px}",
"#view-sim .sim-fan.opp .sim-back{width:76px;height:106px;margin-left:-36px}",
"#view-sim .sim-rail .sim-stat{text-align:center}",
"#view-sim .sim-rail .sim-stat b{font-size:26px}",
"#view-sim .sim-gigcount{font-size:24px;padding:6px 16px}",
/* Banner mossa avversario + controlli riproduzione */
"#view-sim .sim-banner{position:sticky;top:6px;z-index:60;display:flex;gap:14px;align-items:center;background:rgba(3,14,8,.94);border:2px solid var(--cp-green);border-radius:18px;box-shadow:0 0 30px rgba(141,255,46,.35);padding:12px 16px;margin-bottom:8px;color:#eef9ff;animation:simBannerIn .28s ease-out}",
"@keyframes simBannerIn{from{opacity:0;transform:translateY(-12px) scale(.98)}to{opacity:1;transform:none}}",
"#view-sim .sim-banner img{width:74px;aspect-ratio:63/88;object-fit:cover;border-radius:8px;border:2px solid var(--cp-green);flex:0 0 auto}",
"#view-sim .sim-banner .bt{font-size:20px;font-weight:800;line-height:1.25}",
"#view-sim .sim-banner .bl{font-size:13px;color:#b9d9e6;margin-top:4px;white-space:pre-line}",
"#view-sim .sim-controls{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 0 8px}",
"#view-sim .sim-controls .btn{min-height:44px;padding:8px 14px}",
"#view-sim .sim-controls .btn.on{background:rgba(20,46,10,.95);color:var(--cp-green);border-color:var(--cp-green)}",
"#view-sim .sim-controls .lbl{color:var(--cp-cyan);text-transform:uppercase;letter-spacing:.12em;font-size:12px;font-weight:800}",
/* Evidenziazione carta/bersaglio della mossa in corso */
"#view-sim .sim-card.vis-src{border-color:var(--cp-green);box-shadow:0 0 0 3px rgba(141,255,46,.8),0 0 34px rgba(141,255,46,.65);transform:scale(1.07);z-index:6;position:relative}",
"#view-sim .sim-card.vis-tgt{border-color:var(--cp-magenta);box-shadow:0 0 0 3px rgba(255,42,109,.85),0 0 34px rgba(255,42,109,.7);transform:scale(1.05);z-index:6;position:relative}",
"#view-sim .vis-zone{outline:3px solid var(--cp-magenta);outline-offset:2px;border-radius:12px}",
"#view-sim .sim-arrow{color:var(--cp-magenta);font-weight:900;font-size:22px}",
/* Overlay carta in volo (animazioni mosse) */
".sim-fly{position:fixed;z-index:120;pointer-events:none;border-radius:10px;overflow:hidden;box-shadow:0 18px 44px rgba(0,0,0,.7);transform-origin:50% 50%;will-change:transform,opacity}",
".sim-fly img{width:100%;height:100%;object-fit:cover;display:block}",
".sim-fly .flyback{position:absolute;inset:0;background:repeating-linear-gradient(115deg,#fcee0a 0 16px,#0a0a0a 16px 21px)}",
".sim-fly .flyback span{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;writing-mode:vertical-rl;transform:rotate(180deg);font-weight:900;font-style:italic;letter-spacing:.22em;color:#0a0a0a;font-family:'Arial Narrow',Arial,sans-serif}",
"@media (prefers-reduced-motion:reduce){#view-sim .sim-banner{animation:none}#view-sim .sim-card{transition:none}}",
"#view-sim button.sim-stat{font:inherit;cursor:pointer;text-align:center}",
"#view-sim button.sim-stat:active{border-color:var(--cp-green);color:var(--cp-green)}",
"#view-sim .sim-trash-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(104px,1fr));gap:10px;max-height:calc(var(--sim-vh,100svh)*.62);overflow:auto;overscroll-behavior:contain;touch-action:pan-y;padding:4px}",
"#view-sim .sim-trash-grid .sim-card{width:100%}",
".sim-dieroll{position:fixed;left:50%;top:42%;z-index:130;pointer-events:none;display:flex;flex-direction:column;align-items:center;gap:6px;transform:translate(-50%,-50%);will-change:transform,opacity;font-family:'Arial Narrow',Arial,sans-serif}",
".sim-dieroll .die{width:104px;height:104px;display:flex;align-items:center;justify-content:center;background:linear-gradient(145deg,#123a52,#04101d 70%);border:3px solid #37c8e8;color:#fff;font-size:46px;font-weight:900;text-shadow:0 0 18px rgba(55,200,232,.9);box-shadow:0 22px 50px rgba(0,0,0,.75),0 0 34px rgba(55,200,232,.45)}",
".sim-dieroll .die{background:linear-gradient(145deg,#ffe4f1,#f472b6 55%,#be185d);border-color:#f9a8d4;color:#30001a;text-shadow:none;box-shadow:0 22px 50px rgba(0,0,0,.75),0 0 34px rgba(236,72,153,.5)}",
".sim-dieroll.you .die{background:linear-gradient(145deg,#fff7ae,#facc15 55%,#b45309);border-color:#fde68a;color:#231a00;text-shadow:none;box-shadow:0 22px 50px rgba(0,0,0,.75),0 0 34px rgba(250,204,21,.55)}",
".sim-dieroll.you .lbl{border-color:rgba(250,204,21,.85);color:#fde68a}",
".sim-dieroll:not(.you) .lbl{border-color:rgba(236,72,153,.85);color:#f9a8d4}",
".sim-dieroll .die.d4{clip-path:polygon(50% 0,100% 100%,0 100%);padding-top:34px}",
".sim-dieroll .die.d6{border-radius:18px}",
".sim-dieroll .die.d8{clip-path:polygon(50% 0,100% 50%,50% 100%,0 50%)}",
".sim-dieroll .die.d10{clip-path:polygon(50% 0,100% 38%,82% 100%,18% 100%,0 38%)}",
".sim-dieroll .die.d12{clip-path:polygon(50% 0,93% 25%,93% 75%,50% 100%,7% 75%,7% 25%)}",
".sim-dieroll .die.d20{clip-path:polygon(25% 0,75% 0,100% 50%,75% 100%,25% 100%,0 50%)}",
".sim-dieroll .lbl{color:#eef9ff;font-weight:900;letter-spacing:.14em;text-transform:uppercase;font-size:14px;background:rgba(2,10,18,.85);border:1.5px solid rgba(55,200,232,.7);border-radius:999px;padding:4px 14px}",
"#view-sim .sim-firstroll{display:flex;gap:28px;justify-content:center;align-items:flex-start;margin:14px 0}",
"#view-sim .sim-firstroll .who-roll{display:flex;flex-direction:column;align-items:center;gap:8px;color:#cfeef8;text-transform:uppercase;letter-spacing:.12em;font-weight:800}",
"#view-sim .sim-firstroll .die{width:118px;height:118px;display:flex;align-items:center;justify-content:center;background:linear-gradient(145deg,#123a52,#04101d 70%);border:3px solid var(--cp-cyan);color:#fff;font-size:52px;font-weight:900;clip-path:polygon(25% 0,75% 0,100% 50%,75% 100%,25% 100%,0 50%);text-shadow:0 0 18px rgba(55,200,232,.9)}",
"#view-sim .sim-firstroll .who-roll.you .die{border-color:var(--cp-green);text-shadow:0 0 18px rgba(141,255,46,.9)}",
"#view-sim .sim-firstroll .die.rolling{animation:simDieTumble .55s ease-in-out infinite}",
"#view-sim .sim-firstroll .die.winner{box-shadow:0 0 44px rgba(252,238,10,.85);border-color:var(--cp-yellow);color:var(--cp-yellow)}",
"@keyframes simDieTumble{0%{transform:rotate(-16deg) translateY(0) scale(1)}30%{transform:rotate(14deg) translateY(-22px) scale(1.08)}55%{transform:rotate(-10deg) translateY(6px) scale(.96)}80%{transform:rotate(8deg) translateY(-10px) scale(1.04)}100%{transform:rotate(-16deg) translateY(0) scale(1)}}",
"@media (prefers-reduced-motion:reduce){#view-sim .sim-firstroll .die.rolling{animation:none}}",
/* ===== Schermata unica compatta v9: zero scroll, viewport reale iOS ===== */
"html.sim-playing,body.sim-playing{position:fixed;inset:0;width:100%;height:var(--sim-vh,100svh);overflow:hidden;overscroll-behavior:none}",
"body.sim-playing{padding:0!important;margin:0;touch-action:none}",
"body.sim-playing header.top,body.sim-playing footer,body.sim-playing nav.bottom{display:none!important}",
"body.sim-playing main.wrap{max-width:none;padding:0;margin:0;height:var(--sim-vh,100svh);overflow:hidden}",
"body.sim-playing #view-sim{padding:0;height:var(--sim-vh,100svh);overflow:hidden}",
"body.sim-playing #simRoot{height:var(--sim-vh,100svh);overflow:hidden}",
"#view-sim .sim-stage{position:fixed;left:0;top:0;width:var(--sim-vw,100vw);height:var(--sim-vh,100svh);max-height:var(--sim-vh,100svh);display:flex;flex-direction:column;overflow:hidden;overscroll-behavior:none;touch-action:none;background:#04101d;padding:calc(2px + env(safe-area-inset-top,0px)) calc(4px + env(safe-area-inset-right,0px)) calc(2px + env(safe-area-inset-bottom,0px)) calc(4px + env(safe-area-inset-left,0px));z-index:45;box-sizing:border-box}",
"#view-sim .sim-stage .sim-controls{flex:0 0 32px;height:32px;margin:0 0 2px;flex-wrap:nowrap;overflow:hidden;gap:4px;align-items:center}",
"#view-sim .sim-stage .sim-controls .lbl{display:none}",
"#view-sim .sim-stage .sim-controls .btn{min-height:30px;height:30px;padding:2px 9px;font-size:12px;white-space:nowrap;flex:1 1 auto;min-width:0}",
"#view-sim .sim-stage .sim-banner{position:absolute;top:calc(40px + env(safe-area-inset-top,0px));left:50%;transform:translateX(-50%);z-index:65;width:min(620px,92vw);padding:6px 12px;pointer-events:none}",
"#view-sim .sim-stage .sim-banner img{width:44px}",
"#view-sim .sim-stage .sim-banner .bt{font-size:15px}",
"#view-sim .sim-stage .sim-banner .bl{font-size:11px}",
"#view-sim .sim-stage .sim-board{flex:1 1 auto;width:100%;margin:0;min-height:0;display:grid;grid-template-rows:minmax(0,.92fr) minmax(0,1.08fr);gap:2px;padding:3px;border-radius:10px;overflow:hidden}",
"#view-sim .sim-stage .sim-side{display:grid;grid-template-columns:clamp(186px,23.5vw,292px) minmax(0,1fr) 62px;grid-template-rows:14px minmax(0,1fr);gap:1px 6px;height:100%;min-height:0;overflow:hidden;padding:1px 3px}",
"#view-sim .sim-stage .sim-side.you{grid-template-rows:14px minmax(0,1fr) auto}",
"#view-sim .sim-stage .sim-side .who{font-size:10px;gap:2px 10px;line-height:14px;height:14px;flex-wrap:nowrap;white-space:nowrap;overflow:hidden}",
"#view-sim .sim-stage .sim-side .who b{font-size:12px}",
"#view-sim .sim-stage .sim-leftcol{display:flex;flex-direction:column;justify-content:flex-start;min-height:0;overflow:hidden}",
"#view-sim .sim-stage .sim-legends{min-height:0;align-items:flex-start;gap:4px}",
"#view-sim .sim-stage .sim-card{padding:0;border-width:1.5px;overflow:hidden}",
"#view-sim .sim-stage .sim-card img{height:100%;aspect-ratio:auto}",
"#view-sim .sim-stage .sim-card .nm,#view-sim .sim-stage .sim-card .meta{display:none}",
"#view-sim .sim-stage .sim-card.noimg .nm,#view-sim .sim-stage .sim-card.noimg .meta{display:block;font-size:9px;padding:0 3px}",
"#view-sim .sim-stage .sim-card .gearmeta{display:block;position:absolute;left:0;right:0;bottom:0;background:rgba(0,0,0,.78);color:#cfeef8;font-size:9px;padding:1px 3px;z-index:2}",
"#view-sim .sim-stage .sim-legends .sim-card{height:min(calc(var(--sim-vh,100svh)*.112),118px);width:auto;aspect-ratio:63/88;flex:0 0 auto}",
"#view-sim .sim-stage .sim-card.facedown{min-height:0}",
"#view-sim .sim-stage .sim-card.facedown .nm{display:block;font-size:8px;bottom:16px}",
"#view-sim .sim-stage .sim-card.facedown .meta{display:block;font-size:8px}",
"#view-sim .sim-stage .sim-card.facedown.spent{margin:auto -12px}",
"#view-sim .sim-stage .sim-dice{margin-top:2px;gap:4px}",
"#view-sim .sim-stage .sim-die{width:20px;height:20px;font-size:7px}",
"#view-sim .sim-stage .sim-fieldzone{min-height:0;height:100%;display:flex;flex-direction:column;padding:2px 4px;overflow:hidden}",
"#view-sim .sim-stage .sim-gigbar{margin-bottom:1px;gap:6px;flex:0 0 auto;min-height:0}",
"#view-sim .sim-stage .sim-gigcount{font-size:15px;padding:1px 9px}",
"#view-sim .sim-stage .sim-gigcount small{font-size:8px}",
"#view-sim .sim-stage .sim-gig{width:28px;height:28px;font-size:13px}",
"#view-sim .sim-stage .sim-gig small{font-size:7px}",
"#view-sim .sim-stage .sim-fieldrow{flex:1 1 auto;min-height:0;display:flex;flex-wrap:nowrap;gap:0;align-items:flex-start;overflow:hidden;padding-top:1px}",
"#view-sim .sim-stage .sim-fieldrow .sim-card{height:min(calc(var(--sim-vh,100svh)*.104),112px);width:auto;aspect-ratio:63/88;flex:0 1 auto;margin-left:-8px}",
"#view-sim .sim-stage .sim-fieldrow .sim-card:first-child{margin-left:0}",
"#view-sim .sim-stage .sim-fieldrow .muted{font-size:11px}",
"#view-sim .sim-stage .sim-rail{gap:3px;min-height:0;overflow:hidden}",
"#view-sim .sim-stage .sim-stat{padding:2px 4px;font-size:8px;border-radius:8px}",
"#view-sim .sim-stage .sim-rail .sim-stat b{font-size:15px;line-height:1.05}",
"#view-sim .sim-stage .sim-fan.opp{min-height:0;height:calc(var(--sim-vh,100svh)*.052);padding:0 4px;overflow:hidden}",
"#view-sim .sim-stage .sim-fan.opp .sim-back{height:calc(var(--sim-vh,100svh)*.05);width:auto;aspect-ratio:63/88;margin-left:-20px}",
"#view-sim .sim-stage .sim-handwrap{grid-column:1/-1;min-height:0;overflow:hidden}",
"#view-sim .sim-stage .sim-handwrap .sim-label{display:none}",
"#view-sim .sim-stage .sim-fan{height:calc(var(--sim-vh,100svh)*.142);min-height:0;padding:2px 4px 0;align-items:flex-end;overflow:hidden}",
"#view-sim .sim-stage .sim-fan .sim-card{height:calc(var(--sim-vh,100svh)*.134);width:auto;aspect-ratio:63/88;margin-left:calc(var(--sim-vh,100svh)*-.028);flex:0 1 auto}",
"#view-sim .sim-stage .sim-fan .sim-card:first-child{margin-left:0}",
"#view-sim .sim-actionbar{flex:0 0 40px;height:40px;display:flex;gap:5px;align-items:center;overflow:hidden;padding:3px 1px 1px}",
"#view-sim .sim-actionbar .btn{min-height:36px;height:36px;padding:4px 11px;white-space:nowrap;font-size:13px;flex:0 1 auto;min-width:0}",
"#view-sim .sim-actionbar .matchup{color:#b9d9e6;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1 1 auto;min-width:0;max-width:24vw}",
"#view-sim .sim-drawer{position:absolute;left:8px;right:8px;bottom:calc(46px + env(safe-area-inset-bottom,0px));z-index:70;background:rgba(3,14,24,.97);border:2px solid var(--cp-cyan);border-radius:16px;padding:10px 12px;max-height:calc(var(--sim-vh,100svh)*.62);overflow:auto;overscroll-behavior:contain;touch-action:pan-y;box-shadow:0 18px 50px rgba(0,0,0,.7)}",
"#view-sim .sim-drawer .sim-log{max-height:calc(var(--sim-vh,100svh)*.42)}",
"#view-sim .sim-drawer-head{display:flex;justify-content:space-between;align-items:center;gap:10px}",
"#view-sim .sim-drawer-head .x{min-width:44px;min-height:44px;font-size:20px}",
"#view-sim .sim-modal{height:var(--sim-vh,100svh);max-height:var(--sim-vh,100svh);overflow:hidden;touch-action:none}",
"#view-sim .sim-modal .box{max-height:calc(var(--sim-vh,100svh)*.94);overflow:auto;overscroll-behavior:contain;touch-action:pan-y}",
"#view-sim #simZoom{z-index:200;cursor:pointer}",
"#view-sim #simZoom .box{position:relative;cursor:default}",
"#view-sim .sim-zoom-x{position:fixed;top:calc(12px + env(safe-area-inset-top,0px));right:calc(12px + env(safe-area-inset-right,0px));z-index:210;width:64px;height:64px;border-radius:50%;border:3px solid var(--cp-green);background:rgba(3,14,8,.95);color:var(--cp-green);font-size:34px;font-weight:900;line-height:1;display:flex;align-items:center;justify-content:center;box-shadow:0 0 26px rgba(141,255,46,.55)}",
"#view-sim .sim-zoom-hint{text-align:center;color:#b9d9e6;font-size:14px;margin:10px 0 0;text-transform:uppercase;letter-spacing:.1em}",
"#view-sim .sim-zoom img{width:min(66vw,400px);max-height:calc(var(--sim-vh,100svh)*.6);object-fit:contain}",
"#view-sim #simMenu{z-index:190}",
"#view-sim #simMenu .box{position:relative}",
"#view-sim #simMenu .sim-zoom-x{position:absolute;top:8px;right:8px;width:56px;height:56px;font-size:30px}",
"#view-sim .sim-modal .box .sim-hand .sim-card.big{width:auto;height:min(calc(var(--sim-vh,100svh)*.26),220px);aspect-ratio:63/88}",
"#view-sim .sim-modal .box .sim-hand .sim-card.big img{height:100%}",
"@media (orientation:portrait){#view-sim .sim-stage .sim-side{grid-template-columns:clamp(148px,33vw,238px) minmax(0,1fr) 52px}#view-sim .sim-stage .sim-legends .sim-card{height:min(calc(var(--sim-vh,100svh)*.088),150px)}#view-sim .sim-stage .sim-fieldrow .sim-card{height:min(calc(var(--sim-vh,100svh)*.082),142px)}#view-sim .sim-stage .sim-fan{height:calc(var(--sim-vh,100svh)*.122)}#view-sim .sim-stage .sim-fan .sim-card{height:calc(var(--sim-vh,100svh)*.115);margin-left:calc(var(--sim-vh,100svh)*-.02)}#view-sim .sim-stage .sim-fan.opp{height:calc(var(--sim-vh,100svh)*.04)}#view-sim .sim-stage .sim-fan.opp .sim-back{height:calc(var(--sim-vh,100svh)*.038)}#view-sim .sim-stage .sim-die{width:17px;height:17px;font-size:6px}#view-sim .sim-stage .sim-rail .sim-stat b{font-size:13px}#view-sim .sim-actionbar .matchup{display:none}}",
"@media (max-height:520px){#view-sim .sim-stage .sim-controls{flex-basis:28px;height:28px}#view-sim .sim-stage .sim-controls .btn{min-height:26px;height:26px;font-size:11px}#view-sim .sim-actionbar{flex-basis:36px;height:36px}#view-sim .sim-actionbar .btn{min-height:32px;height:32px;font-size:12px}}",


"#view-sim .sim-stage.stage-on{background:radial-gradient(1000px 600px at 50% -10%,#0d2b3a,#040b12 60%);border:1px solid rgba(0,229,255,.35);border-radius:14px}",
"#view-sim .sim-stage.stage-on .sim-board{display:grid;grid-template-columns:minmax(0,1fr) 300px;grid-template-rows:minmax(0,1fr);gap:6px}",
"#view-sim .sim-stage.stage-on .sim-maincol{display:grid;grid-template-rows:minmax(0,.92fr) minmax(0,1.08fr);gap:2px;min-height:0}",
"#view-sim .sim-stage.stage-on .sim-side{background:rgba(6,20,30,.72);border:1px solid rgba(0,229,255,.22);border-radius:12px}",
"#view-sim .sim-stage.stage-on .sim-fieldzone{background:rgba(0,229,255,.04);border:1px solid rgba(0,229,255,.18);border-radius:10px}",
"#view-sim .sim-stage.stage-on .sim-gigbar{background:linear-gradient(90deg,rgba(255,230,0,.10),rgba(0,229,255,.08));border:1px solid rgba(255,230,0,.35);border-radius:10px;padding:3px 6px}",
"#view-sim .sim-stage.stage-on .sim-gig.die{position:relative;width:46px;height:46px;border:none;border-radius:0;background:linear-gradient(145deg,#fff7ae,#ffe600 45%,#b89b00);color:#141000;filter:drop-shadow(0 5px 6px rgba(0,0,0,.65));display:inline-flex;flex-direction:column;align-items:center;justify-content:center;transition:transform .25s}",
"#view-sim .sim-stage.stage-on .sim-side.you .sim-gig.die{background:linear-gradient(145deg,#d8ffe9,#00e08a 45%,#006644);color:#02140c}",
"#view-sim .sim-stage.stage-on .sim-gig.die b{font-size:19px;line-height:1}",
"#view-sim .sim-stage.stage-on .sim-gig.d4{clip-path:polygon(50% 2%,98% 92%,2% 92%)}",
"#view-sim .sim-stage.stage-on .sim-gig.d6{clip-path:inset(4% round 18%)}",
"#view-sim .sim-stage.stage-on .sim-gig.d8{clip-path:polygon(50% 0,96% 50%,50% 100%,4% 50%)}",
"#view-sim .sim-stage.stage-on .sim-gig.d10{clip-path:polygon(50% 0,92% 28%,78% 96%,22% 96%,8% 28%)}",
"#view-sim .sim-stage.stage-on .sim-gig.d12{clip-path:polygon(50% 0,98% 35%,80% 98%,20% 98%,2% 35%)}",
"#view-sim .sim-stage.stage-on .sim-gig.d20{clip-path:polygon(50% 0,93% 25%,93% 75%,50% 100%,7% 75%,7% 25%);width:54px;height:54px}",
"#view-sim .sim-stage.stage-on .sim-die{clip-path:polygon(50% 0,93% 25%,93% 75%,50% 100%,7% 75%,7% 25%);background:#12303f;color:#9beaff;border:none}",
"#view-sim .sim-stage.stage-on .sim-die.gone{opacity:.25}",
"#view-sim .sim-stage.stage-on .sim-card{transition:transform .22s,box-shadow .22s;touch-action:none}",
"#view-sim .sim-stage.stage-on .sim-card:hover{transform:translateY(-5px) scale(1.04);box-shadow:0 10px 24px rgba(0,0,0,.6),0 0 16px rgba(0,229,255,.35);z-index:5}",
"#view-sim .sim-coachpanel{background:rgba(4,16,24,.94);border:1px solid rgba(0,229,255,.4);border-radius:12px;color:#dff6ff;padding:9px 11px;overflow:auto;min-height:0;font-size:13px;line-height:1.45}",
"#view-sim .sim-coachpanel h4{margin:2px 0 6px;color:#ffe600;letter-spacing:.05em}",
"#view-sim .sim-coachpanel .coach{background:rgba(0,255,170,.08);border-left:3px solid #00ffaa;padding:6px 8px;margin:6px 0;border-radius:6px}",
"#view-sim .sim-coachpanel .sim-log{border-top:1px dashed rgba(0,229,255,.3);margin-top:8px;padding-top:7px;color:#a9d8e8;max-height:none}",
"#view-sim .sim-coachpanel .sim-log div{margin:3px 0}",
"#view-sim .drag-ghost{position:fixed;z-index:999;pointer-events:none;opacity:.92;transform:translate(-50%,-60%) rotate(-3deg) scale(1.05);filter:drop-shadow(0 14px 22px rgba(0,0,0,.7))}",
"#view-sim .drop-hot{outline:3px solid #ffe600!important;outline-offset:-3px;box-shadow:0 0 22px rgba(255,230,0,.55)!important}",
"#view-sim .sim-selldrop{margin:2px auto 4px;padding:7px 12px;max-width:560px;text-align:center;border:2px dashed rgba(255,230,0,.65);border-radius:12px;color:#ffe600;background:rgba(60,50,0,.35);font-size:13px;touch-action:none}",
"#view-sim .sim-selldrop.sell-hot{background:rgba(255,230,0,.9);color:#111;outline:3px solid #fff;box-shadow:0 0 26px rgba(255,230,0,.8)}",
"@media (max-width:900px){#view-sim .sim-stage.stage-on .sim-board{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr) auto}#view-sim .sim-coachpanel{max-height:24svh}#view-sim .sim-stage.stage-on .sim-gig.die{width:38px;height:38px}#view-sim .sim-stage.stage-on .sim-gig.d20{width:44px;height:44px}}",
"@media (prefers-reduced-motion:reduce){#view-sim .sim-stage.stage-on .sim-card,#view-sim .sim-stage.stage-on .sim-gig.die{transition:none}}",
/* ===== Redesign riferimento approvato 2026-12-19 ===== */
"#view-sim .sim-card.facedown{background:var(--cp-yellow);color:#000;border-color:#000}",
"#view-sim .sim-card.facedown .backlogo{writing-mode:horizontal-tb;transform:rotate(-90deg);font-family:'Arial Black','Arial Narrow',Arial,sans-serif;font-weight:900;font-style:italic;letter-spacing:.06em;font-size:15px;color:#000;text-shadow:none;white-space:nowrap}",
"#view-sim .sim-fan.opp .sim-back{background:var(--cp-yellow);border-color:#000;position:relative;overflow:hidden}",
"#view-sim .sim-fan.opp .sim-back::after{content:'CYBERPUNK';position:absolute;inset:0;display:flex;align-items:center;justify-content:center;transform:rotate(-90deg);font-family:'Arial Black','Arial Narrow',Arial,sans-serif;font-weight:900;font-style:italic;font-size:8px;letter-spacing:.05em;color:#000;white-space:nowrap}",
".sim-fly .flyback{background:#fcee0a}",
".sim-fly .flyback span{writing-mode:horizontal-tb;transform:rotate(-90deg);font-family:'Arial Black','Arial Narrow',Arial,sans-serif;font-style:italic;letter-spacing:.06em;color:#000;white-space:nowrap}",
"#view-sim .sim-stage.stage-on .sim-card .nm,#view-sim .sim-stage.stage-on .sim-card .meta,#view-sim .sim-stage.stage-on .sim-card .gearmeta,#view-sim .sim-stage.stage-on .sim-card .cost{display:none!important}",
"#view-sim .sim-stage.stage-on .sim-card.noimg .nm,#view-sim .sim-stage.stage-on .sim-card.noimg .meta{display:block!important}",
"#view-sim .sim-stage.stage-on .sim-fieldrow .sim-card.spent,#view-sim .sim-stage.stage-on .sim-legends .sim-card.spent{transform:rotate(90deg) scale(.76);filter:grayscale(.55) brightness(.68);margin-left:2px;margin-right:2px}",
"#view-sim .sim-stage.stage-on .sim-fieldrow .sim-card.spent:hover,#view-sim .sim-stage.stage-on .sim-legends .sim-card.spent:hover{transform:rotate(90deg) scale(.82)}",
"#view-sim .sim-stage.stage-on .sim-banner{display:none!important}",
/* v47 strip: fixed al centro del viewport, mai tagliata in alto, non copre le Legends avversarie */
"#view-sim .sim-intent{position:fixed;top:47%;left:50%;transform:translate(-50%,-50%);z-index:190;display:flex;gap:10px;align-items:center;width:min(640px,92vw);max-height:22dvh;box-sizing:border-box;pointer-events:none;background:rgba(3,14,24,.95);border:2.5px solid var(--cp-cyan);border-radius:16px;padding:10px 14px;color:#eef9ff;box-shadow:0 18px 48px rgba(0,0,0,.7);animation:simIntentIn .28s cubic-bezier(.2,.9,.3,1.2)}",
"@keyframes simIntentIn{from{opacity:0;transform:translate(-50%,-42%) scale(.94)}to{opacity:1;transform:translate(-50%,-50%) scale(1)}}",
"@media (max-height:520px){#view-sim .sim-intent{top:46%;width:min(560px,94vw);padding:6px 10px}#view-sim .sim-intent .it{font-size:14px!important}#view-sim .sim-intent img{width:30px!important}}",
".sim-impact{position:fixed;z-index:195;pointer-events:none;border:4px solid #ff2a6d;border-radius:50%;box-shadow:0 0 34px rgba(255,42,109,.9),inset 0 0 24px rgba(255,230,0,.7);will-change:transform,opacity}",
".sim-fragment{position:fixed;z-index:194;pointer-events:none;background:linear-gradient(135deg,#ffe600,#ff2a6d);clip-path:polygon(50% 0,100% 100%,0 78%);will-change:transform,opacity}",
"#view-sim .sim-paybar{position:fixed;left:50%;bottom:calc(27dvh + env(safe-area-inset-bottom,0px));transform:translateX(-50%);z-index:210;display:flex;align-items:center;gap:12px;width:min(680px,94vw);box-sizing:border-box;background:rgba(3,14,24,.97);border:2.5px solid #a3e635;border-radius:16px;padding:10px 14px;color:#eef9ff;box-shadow:0 18px 48px rgba(0,0,0,.75)}",
"#view-sim .sim-paybar .paytxt{flex:1 1 auto;min-width:0;font-size:15px;font-weight:800;line-height:1.3}",
"#view-sim .sim-paybar .paytxt small{display:block;font-size:12px;font-weight:600;color:#b9d9e6}",
"#view-sim .sim-paybar .paycount{flex:0 0 auto;font-size:24px;font-weight:900;color:#ffe600;border:2px solid #ffe600;border-radius:999px;padding:2px 14px}",
"#view-sim .sim-paybar .btn.pay-confirm{flex:0 0 auto;min-height:52px;padding:10px 26px;font-size:17px;font-weight:900;border-radius:999px;background:#365314;color:#ecfccb;border:2px solid #a3e635;cursor:pointer}",
"#view-sim .sim-paybar .btn.pay-confirm[disabled]{opacity:.4;cursor:not-allowed}",
"#view-sim .sim-paybar .btn.pay-cancel{flex:0 0 auto;min-height:40px;padding:6px 12px;font-size:13px;border-radius:999px;background:transparent;color:#b9d9e6;border:1.5px solid rgba(185,217,230,.55);cursor:pointer}",
"@media (max-height:520px){#view-sim .sim-paybar{bottom:27dvh;padding:6px 10px;gap:8px}#view-sim .sim-paybar .paytxt{font-size:13px}#view-sim .sim-paybar .btn.pay-confirm{min-height:44px;padding:6px 18px;font-size:15px}#view-sim .sim-paybar .paycount{font-size:19px;padding:0 10px}}",
"#view-sim .sim-eddieback.pay-eligible,#view-sim .sim-card.pay-eligible{outline:2.5px dashed rgba(163,230,53,.9);outline-offset:2px;cursor:pointer}",
"#view-sim .sim-eddieback.pay-sel,#view-sim .sim-card.pay-sel{outline:4px solid #ffe600!important;outline-offset:2px;box-shadow:0 0 26px rgba(255,230,0,.95)!important;transform:translateY(-7px) scale(1.14);z-index:8;position:relative}",
".sim-shock{position:fixed;z-index:197;pointer-events:none;border:5px solid #ffe600;border-radius:50%;box-shadow:0 0 42px rgba(255,230,0,.95),inset 0 0 34px rgba(255,42,109,.85);will-change:transform,opacity}",
".sim-shock.r2{border-color:#ff2a6d;border-width:3px}",
".sim-flash{position:fixed;z-index:193;pointer-events:none;background:radial-gradient(circle,rgba(255,255,255,.95) 0%,rgba(255,230,0,.55) 42%,transparent 72%);border-radius:50%;will-change:transform,opacity}",
".sim-spark{position:fixed;z-index:198;pointer-events:none;background:linear-gradient(90deg,#fff,#ffe600,#ff2a6d);border-radius:999px;will-change:transform,opacity}",
".sim-power-vs{position:fixed;z-index:196;pointer-events:none;transform:translate(-50%,-50%);background:rgba(3,14,24,.95);border:2px solid #ffe600;color:#fff;font-weight:900;font-size:22px;padding:6px 14px;border-radius:999px;box-shadow:0 12px 34px rgba(0,0,0,.65);white-space:nowrap}",
"#view-sim .vis-gigtgt{outline:4px solid #ff2a6d!important;outline-offset:3px;box-shadow:0 0 30px rgba(255,42,109,.9)!important}",
"#view-sim .sim-intent.bot{border-color:#ff2a6d}",
"#view-sim .sim-intent.you{border-color:var(--cp-green)}",
"#view-sim .sim-intent img{width:40px;aspect-ratio:63/88;object-fit:cover;border-radius:6px;flex:0 0 auto}",
"#view-sim .sim-intent .it{font-size:16px;font-weight:800;line-height:1.25}",
"#view-sim .sim-intent .il{font-size:12px;color:#b9d9e6;margin-top:2px}",
"#view-sim .vis-src{outline:3px solid #ffe600!important;outline-offset:2px;box-shadow:0 0 22px rgba(255,230,0,.75)!important;z-index:6}",
"#view-sim .vis-tgt{outline:3px solid #ff2a6d!important;outline-offset:2px;box-shadow:0 0 22px rgba(255,42,109,.8)!important}",

"#view-sim .sim-selldrop{display:none}",
"#view-sim.dragging-sell .sim-selldrop{display:block}",
"#view-sim .sim-rightcol{display:flex;flex-direction:column;gap:6px;min-height:0;overflow:auto}",
"#view-sim .sim-selectionpanel{background:rgba(4,16,24,.96);border:1.5px solid var(--cp-magenta);border-radius:12px;color:#dff6ff;padding:9px 11px;font-size:13px;line-height:1.4}",
"#view-sim .sim-selectionpanel h4{margin:0 0 5px;color:#fff;text-transform:uppercase;letter-spacing:.06em}",
"#view-sim .sim-selectionpanel .sim-actions{flex-direction:column;align-items:stretch}",
"#view-sim .sim-selectionpanel .btn{min-height:44px}",
"#view-sim .sim-rightcol .sim-decisionbar{max-height:none;overflow:visible}",
"#view-sim .sim-coachpanel details summary{cursor:pointer;color:#ffe600;font-weight:900;letter-spacing:.06em;padding:4px 0}",
"#view-sim .sim-stat[data-zone^='eddies-']{background:var(--cp-yellow);color:#000;border-color:#000;font-weight:900}",
"#view-sim .sim-stat[data-zone^='eddies-'] b{color:#000!important}",
"#view-sim .sim-stat[data-zone^='deck-']{background:var(--cp-yellow);color:#000;border-color:#000}",
"#view-sim .sim-stat[data-zone^='deck-'] b{color:#000!important}",
"@media (max-width:900px){#view-sim .sim-stage.stage-on .sim-board{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr) auto}#view-sim .sim-rightcol{max-height:30svh;flex-direction:column}#view-sim .sim-coachpanel{max-height:16svh}}",

"#view-sim .sim-card .selltab{position:absolute;top:-8px;right:-4px;z-index:4;background:var(--cp-yellow);color:#000;font-weight:900;font-size:11px;padding:2px 6px;border:1.5px solid #000;border-radius:4px;transform:rotate(6deg)}",
"#view-sim .sim-eddies{display:flex;flex-wrap:wrap;gap:3px;justify-content:center;padding:4px 2px}",
"#view-sim .sim-eddieback{width:26px;height:37px;background:var(--cp-yellow);border:1.5px solid #000;border-radius:4px;color:#000;font-family:'Arial Black',Arial,sans-serif;font-style:italic;font-size:5px;font-weight:900;display:flex;align-items:center;justify-content:center;overflow:hidden;cursor:pointer;padding:0}",
"#view-sim .sim-eddieback span{transform:rotate(-90deg);white-space:nowrap}",
"#view-sim .sim-eddieback.spent{transform:rotate(90deg) scale(.82);filter:grayscale(.5) brightness(.65)}",
"#view-sim .sim-eddieback.pay-sel,#view-sim .sim-card.pay-sel{outline:3px solid var(--cp-magenta);outline-offset:1px;box-shadow:0 0 18px rgba(255,42,109,.8)}",
"#view-sim .sim-card.call-choice{outline:3px solid #b6ff00;outline-offset:2px;box-shadow:0 0 22px rgba(182,255,0,.85);cursor:pointer}",
"#view-sim .sim-gig.stealable{cursor:pointer;outline:3px solid #facc15;outline-offset:2px}",
/* ===== Fidelity mockup approvato v38: griglia 3x4 come mockup-landscape ===== */
"#view-sim .sim-stage.mockup{padding:8px;background:#030a12;background-image:linear-gradient(rgba(34,211,238,.045) 1px,transparent 1px),linear-gradient(90deg,rgba(34,211,238,.045) 1px,transparent 1px);background-size:44px 44px;border:0;border-radius:0;font-family:'Arial Narrow',Arial,sans-serif}",
"#view-sim .sim-stage.mockup .sim-board{flex:1 1 auto;display:grid;grid-template-columns:27fr 46fr 27fr;grid-template-rows:19fr 27fr 27fr 27fr;gap:8px;padding:0;background:transparent;border:0;min-height:0}",
"#view-sim .sim-stage.mockup .zone{border:1.5px solid rgba(34,211,238,.38);border-radius:16px;background:rgba(6,24,38,.58);padding:8px;position:relative;overflow:hidden;min-height:0;min-width:0}",
"#view-sim .sim-stage.mockup .z-youfield{border-color:rgba(163,230,53,.75)}",
"#view-sim .sim-stage.mockup .sim-legends{display:flex;gap:10px;align-items:center;justify-content:center;height:100%}",
"#view-sim .sim-stage.mockup .sim-legends .sim-card{height:96%;width:auto;aspect-ratio:63/88;flex:0 1 auto}",
"#view-sim .sim-stage.mockup .sim-card.facedown{height:82%;aspect-ratio:63/88;background:#f7e81c;border:2px solid #f7e81c;border-radius:9px;overflow:hidden;padding:0}",
"#view-sim .sim-stage.mockup .sim-card.facedown.spent{transform:none;filter:brightness(.55) saturate(.7);margin:0}",
"#view-sim .backlogo{position:absolute;inset:0;display:block}",
"#view-sim .backsvg{width:100%;height:100%;display:block}",
"#view-sim .backsvg text{font-family:'Arial Black','Arial Narrow',Arial,sans-serif;font-weight:900;font-style:italic;font-size:19px;fill:#000;letter-spacing:.02em}",
".sim-fly .flyback{background:#f7e81c}",
".sim-fly .backsvg{width:100%;height:100%}",
".sim-fly .backsvg text{font-family:'Arial Black','Arial Narrow',Arial,sans-serif;font-weight:900;font-style:italic;font-size:19px;fill:#000}",
"#view-sim .sim-stage.mockup .sim-fan.opp{height:100%;min-height:0;display:flex;align-items:center;justify-content:flex-start;padding:0}",
"#view-sim .sim-stage.mockup .sim-fan.opp .sim-back{height:72%;width:auto;aspect-ratio:63/88;margin-left:-34px;background:#f7e81c;border:2px solid #f7e81c;border-radius:9px;overflow:hidden;flex:0 1 auto;transform:none;box-shadow:0 8px 18px rgba(0,0,0,.55)}",
"#view-sim .sim-stage.mockup .sim-fan.opp .sim-back:first-child{margin-left:0}",
"#view-sim .sim-stage.mockup .sim-fieldrow{height:100%;display:flex;gap:10px;align-items:center;justify-content:center;padding:0;overflow:hidden}",
"#view-sim .sim-stage.mockup .sim-fieldrow .sim-card{height:96%;width:auto;aspect-ratio:63/88;flex:0 1 auto;margin:0}",
"#view-sim .sim-stage.mockup .sim-card.spent{transform:rotate(90deg) scale(.72);filter:brightness(.62) saturate(.75)}",
"#view-sim .sim-stage.mockup .sim-card.sel{border-color:#f472b6;box-shadow:0 0 0 2px #f472b6}",
"#view-sim .sim-stage.mockup .sim-fan{height:100%;min-height:0;display:flex;align-items:center;justify-content:flex-start;padding:0}",
"#view-sim .sim-stage.mockup .sim-fan .sim-card{height:96%;width:auto;aspect-ratio:63/88;margin-left:-30px;flex:0 1 auto;transform:none;transition:transform .18s}",
"#view-sim .sim-stage.mockup .sim-fan .sim-card:first-child{margin-left:0}",
"#view-sim .sim-stage.mockup .sim-fan .sim-card:hover,#view-sim .sim-stage.mockup .sim-fan .sim-card.sel{transform:translateY(-14px) scale(1.05);z-index:5}",
"#view-sim .sim-stage.mockup .sim-fixerrow{display:flex;justify-content:space-between;align-items:center;height:44%}",
"#view-sim .sim-stage.mockup .sim-gigrow{display:flex;gap:14px;align-items:center;height:48%}",
"#view-sim .sim-stage.mockup .sim-die{width:52px;height:52px;display:grid;place-items:center;font-size:17px;font-weight:800;color:#67e8f9;background:rgba(8,47,73,.55);clip-path:polygon(50% 0,100% 28%,88% 100%,12% 100%,0 28%);border:0}",
"#view-sim .sim-stage.mockup .sim-die.gone{opacity:.28}",
"#view-sim .sim-stage.mockup .sim-gig.die{width:54px;height:54px;font-size:24px;color:#67e8f9;background:rgba(8,47,73,.55);clip-path:polygon(50% 0,100% 28%,88% 100%,12% 100%,0 28%);filter:none;border:0}",
"#view-sim .sim-stage.mockup .z-turn .sim-gig.die{color:#231a00;background:linear-gradient(145deg,#fff7ae,#facc15 55%,#b45309)}",
"#view-sim .sim-stage.mockup .sim-gig.die b{font-size:24px;line-height:1}",
"#view-sim .sim-stage.mockup .sim-gig.die small{display:none}",
"#view-sim .sim-stage.mockup .sim-count{margin-left:auto;text-align:right;color:#a5f3fc;font-size:15px;line-height:1.15;display:flex;flex-direction:column}",
"#view-sim .sim-stage.mockup .sim-count b{font-size:20px;color:#fff}",
"#view-sim .sim-stage.mockup .sim-count small{font-size:9px;letter-spacing:.08em;text-transform:uppercase}",
"#view-sim .sim-stage.mockup .sim-turnbox{height:100%;display:flex;flex-direction:column;justify-content:center;gap:8px;text-align:center}",
"#view-sim .sim-stage.mockup .your{border:1.5px solid #a3e635;border-radius:10px;padding:7px;color:#d9f99d;font-size:26px;font-weight:900;letter-spacing:.14em;text-shadow:0 0 14px rgba(163,230,53,.65)}",
"#view-sim .sim-stage.mockup .your.botturn{border-color:rgba(103,232,249,.7);color:#a5f3fc;text-shadow:none}",
"#view-sim .sim-stage.mockup .phase{color:#fdba74;letter-spacing:.18em;font-size:13px;font-weight:700}",
"#view-sim .sim-stage.mockup .sim-turncounts{color:#a5f3fc;font-size:13px;font-weight:700;letter-spacing:.04em}",
"#view-sim .sim-stage.mockup .sim-turnbox .sim-gigrow{height:auto;justify-content:flex-start;text-align:left}",
"#view-sim .sim-stage.mockup .btn{background:rgba(8,47,73,.75);color:#e0f2fe;border:1.5px solid rgba(103,232,249,.7);border-radius:999px;padding:8px 20px;font-weight:800;letter-spacing:.12em;min-height:38px;font-size:14px}",
"#view-sim .sim-stage.mockup .btn.primary{border-color:#a3e635;color:#d9f99d;background:rgba(54,83,20,.35)}",
"#view-sim .sim-stage.mockup .btn.on{background:rgba(54,83,20,.55);color:#d9f99d;border-color:#a3e635}",
"#view-sim .sim-stage.mockup .z-partita h3{color:#67e8f9;letter-spacing:.16em;font-size:14px;margin:0 0 6px}",
"#view-sim .sim-stage.mockup .z-partita p{font-size:16px;color:#e0f2fe;margin:0 0 10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
"#view-sim .sim-stage.mockup .sim-roombtns{display:flex;gap:8px}",
"#view-sim .sim-stage.mockup .sim-roombtns .btn{flex:1;padding:8px 4px}",
"#view-sim .sim-stage.mockup .sim-speedrow{display:flex;gap:6px;margin-top:8px}",
"#view-sim .sim-stage.mockup .sim-speedrow .btn{flex:1;padding:4px 2px;min-height:30px;font-size:11px;text-transform:uppercase}",
"#view-sim .sim-stage.mockup .z-log .sim-log{background:transparent;border:0;padding:0;max-height:100%;overflow:auto;font-size:15px;line-height:1.45;color:#cbd5e1}",
"#view-sim .sim-stage.mockup .z-log .sim-log p{margin:0 0 8px}",
"#view-sim .sim-stage.mockup .z-log .sim-log b{color:#67e8f9;font-size:17px}",
"#view-sim .sim-stage.mockup .sim-decisionbar{max-height:100%;overflow:auto;background:transparent;border:0;box-shadow:none;padding:0;margin:0}",
"#view-sim .sim-stage.mockup .sim-selectionpanel{background:transparent;border:0;padding:0;height:100%;display:flex;flex-direction:column}",
"#view-sim .sim-stage.mockup .sim-selectionpanel h4{color:#f9a8d4;font-size:18px;text-transform:none;letter-spacing:0}",
"#view-sim .sim-stage.mockup .sim-selectionpanel .sim-actions{margin-top:auto}",
"#view-sim .sim-stage.mockup .sim-coachpanel{background:transparent;border:0;padding:0;overflow:auto;height:100%}",
"#view-sim .sim-stage.mockup .sim-coachpanel .sim-log{display:none}",
"#view-sim .sim-stage.mockup .z-eddies{display:flex;align-items:center;gap:10px}",
"#view-sim .sim-stage.mockup .z-eddies .sim-eddies{flex:1;display:flex;gap:8px;justify-content:center;padding:0;height:100%;align-items:center}",
"#view-sim .sim-stage.mockup .sim-eddieback{height:72%;width:auto;aspect-ratio:63/88;background:#f7e81c;border:2px solid #f7e81c;border-radius:9px;overflow:hidden;padding:0;flex:0 1 auto;box-shadow:0 8px 18px rgba(0,0,0,.55)}",
"#view-sim .sim-stage.mockup .sim-eddieback.spent{transform:none;filter:brightness(.55) saturate(.7)}",
"#view-sim .sim-stage.mockup .sim-deckmeta{display:flex;flex-direction:column;gap:6px;align-items:center}",
"#view-sim .sim-stage.mockup .sim-trashbtn{background:rgba(8,47,73,.75);color:#a5f3fc;border:1.5px solid rgba(103,232,249,.5);border-radius:10px;min-width:44px;min-height:36px;font-weight:800}",
"#view-sim .sim-stage.mockup .sim-oppmeta{display:flex;align-items:center;gap:8px;height:12%}",
"#view-sim .sim-stage.mockup .sim-oppmeta .sim-eddies{flex:1;display:flex;gap:4px;padding:0;height:100%;align-items:center}",
"#view-sim .sim-stage.mockup .sim-oppmeta .sim-eddieback{height:100%;border-radius:5px}",
"#view-sim .sim-stage.mockup .sim-selldrop{position:absolute;inset:6px;z-index:8;display:none;align-items:center;justify-content:center;border:2px dashed #f7e81c;border-radius:12px;background:rgba(60,50,0,.55);color:#f7e81c;font-size:22px;font-weight:900;margin:0;max-width:none}",
"#view-sim.dragging-sell .sim-stage.mockup .sim-selldrop{display:flex}",
"#view-sim .sim-stage.mockup .drop-hot{outline:3px solid #a3e635!important;outline-offset:-3px}",
"#view-sim .sim-stage.mockup .sim-decisionbar h3{margin:0 0 2px;font-size:17px;color:#a3e635;letter-spacing:.08em;text-transform:uppercase}",
"#view-sim .sim-stage.mockup .sim-decisionbar p{margin:2px 0 6px;font-size:14px;line-height:1.3;color:#e0f2fe}",
"#view-sim .sim-stage.mockup .sim-firstroll{display:flex;gap:18px;justify-content:center;margin:4px 0 6px}",
"#view-sim .sim-stage.mockup .sim-firstroll .die{width:62px;height:62px;font-size:28px}",
"#view-sim .sim-stage.mockup .sim-firstroll .who-roll{gap:2px;font-size:12px}",
"#view-sim .sim-stage.mockup .sim-decisionbar .sim-actions{display:flex;flex-wrap:wrap;gap:6px}",
"#view-sim .sim-stage.mockup .sim-decisionbar .btn{flex:1 1 42%;min-height:44px}",
"#view-sim .sim-stage.mockup .sim-die,#view-sim .sim-stage.mockup .sim-gig.die{clip-path:none;border:1.5px solid rgba(103,232,249,.75);background:rgba(8,47,73,.45)}",
"#view-sim .sim-stage.mockup .z-turn .sim-gig.die{border-color:rgba(163,230,53,.8);background:rgba(54,83,20,.35)}",
"#view-sim .sim-stage.mockup .sim-die.d4,#view-sim .sim-stage.mockup .sim-gig.die.d4,#view-sim .sim-die.d4,#view-sim .sim-gig.die.d4{clip-path:polygon(50% 0,100% 100%,0 100%);padding-top:16px;border:0}",
"#view-sim .sim-stage.mockup .sim-die.d6,#view-sim .sim-stage.mockup .sim-gig.die.d6,#view-sim .sim-die.d6,#view-sim .sim-gig.die.d6{clip-path:none;border-radius:7px}",
"#view-sim .sim-stage.mockup .sim-die.d8,#view-sim .sim-stage.mockup .sim-gig.die.d8,#view-sim .sim-die.d8,#view-sim .sim-gig.die.d8{clip-path:polygon(50% 0,100% 50%,50% 100%,0 50%);border:0}",
"#view-sim .sim-stage.mockup .sim-die.d10,#view-sim .sim-stage.mockup .sim-gig.die.d10,#view-sim .sim-die.d10,#view-sim .sim-gig.die.d10{clip-path:polygon(50% 0,100% 38%,82% 100%,18% 100%,0 38%);border:0}",
"#view-sim .sim-stage.mockup .sim-die.d12,#view-sim .sim-stage.mockup .sim-gig.die.d12,#view-sim .sim-die.d12,#view-sim .sim-gig.die.d12{clip-path:polygon(50% 0,100% 38%,81% 100%,19% 100%,0 38%);border:0}",
"#view-sim .sim-stage.mockup .sim-die.d20,#view-sim .sim-stage.mockup .sim-gig.die.d20,#view-sim .sim-die.d20,#view-sim .sim-gig.die.d20{clip-path:polygon(25% 0,75% 0,100% 50%,75% 100%,25% 100%,0 50%);border:0}",
"#view-sim .sim-stage.mockup .sim-gigtotal{gap:1px}",
"#view-sim .sim-stage.mockup .sim-gigtotal>b{font-size:19px}",
"#view-sim .sim-stage.mockup .sim-sc{display:flex;flex-direction:column;align-items:flex-end}",
"#view-sim .sim-stage.mockup .sim-sc b{font-size:24px;color:#f7e81c;line-height:1}",
"#view-sim .sim-stage.mockup .sim-sc small{font-size:9px;letter-spacing:.1em;text-transform:uppercase;color:#a5f3fc}",
"#view-sim .sim-trashpile{position:relative;width:52px;height:64px;flex:0 0 auto;padding:0;overflow:hidden;border-radius:8px;border:1.5px solid rgba(103,232,249,.65);background:rgba(8,47,73,.55);color:#a5f3fc;cursor:pointer}",
"#view-sim .sim-trashpile img{width:100%;height:100%;object-fit:cover;display:block;filter:saturate(.75) brightness(.85)}",
"#view-sim .sim-trashpile.empty{border-style:dashed}",
"#view-sim .sim-trash-empty{display:flex;height:100%;align-items:center;justify-content:center;font-size:10px;line-height:1.25;text-transform:uppercase;letter-spacing:.06em;text-align:center}",
"#view-sim .sim-trash-meta{position:absolute;left:0;right:0;bottom:0;display:flex;justify-content:space-between;align-items:center;padding:2px 5px;background:rgba(2,10,18,.88);font-size:9px;letter-spacing:.08em}",
"#view-sim .sim-trash-meta span{font-size:14px;font-weight:900;color:#fff}",
"#view-sim .sim-stage.mockup .sim-oppmeta .sim-trashpile{width:42px;height:100%;min-height:44px}",
"@media (orientation:portrait){#view-sim .sim-stage.mockup .sim-board{grid-template-columns:34fr 66fr;grid-template-rows:13fr 20fr 20fr 20fr 27fr}#view-sim .sim-stage.mockup .z-partita,#view-sim .sim-stage.mockup .z-sel{display:none}#view-sim .sim-stage.mockup .z-log{display:contents}#view-sim .sim-stage.mockup .z-log .sim-log{display:none}#view-sim .sim-stage.mockup .z-log .sim-decisionbar{position:fixed;left:8px;right:8px;bottom:8px;z-index:60;max-height:48dvh;overflow:auto;background:rgba(3,14,8,.97);border:2px solid #a3e635;border-radius:14px;padding:10px}#view-sim .sim-stage.mockup .z-eddies{grid-column:1/-1}#view-sim .sim-stage.mockup .your{font-size:17px}#view-sim .sim-stage.mockup .sim-die,#view-sim .sim-stage.mockup .sim-gig.die{width:38px;height:38px;font-size:14px}}",

"#view-sim .sim-stage.mockup .backlogo{writing-mode:horizontal-tb;transform:none;position:absolute;inset:0}",
"#view-sim .sim-stage.mockup .sim-fan.opp .sim-back::after{content:none}",
"#view-sim .sim-stage.mockup .powbadge{display:none}","#view-sim .sim-stage.mockup .sim-fieldrow .powbadge,#view-sim .sim-stage.mockup .sim-legends .powbadge{display:block;font-size:13px;padding:1px 7px;background:rgba(4,16,24,.92);box-shadow:0 3px 10px rgba(0,0,0,.5)}","#view-sim .powbadge.pow-up{border-color:var(--cp-green);color:var(--cp-green)}","#view-sim .powbadge.pow-down{border-color:var(--cp-magenta);color:#ff7aa5}",".sim-flydie{position:fixed;z-index:130;pointer-events:none;display:flex;align-items:center;justify-content:center;font-weight:900;color:#fff;background:rgba(4,16,24,.92);border:2.5px solid var(--cp-cyan);box-shadow:0 16px 38px rgba(0,0,0,.65);will-change:transform,opacity}","#view-sim .sim-gigtotal.sc-pulse{animation:scPulse .7s ease-out}","@keyframes scPulse{0%{transform:scale(1)}35%{transform:scale(1.22)}100%{transform:scale(1)}}",
"#view-sim .sim-stage.mockup .sim-legends .sim-card.facedown{height:68%;max-height:170px}",
"#view-sim .sim-stage.mockup .z-youlegends .sim-card.facedown{height:58%}",
"#view-sim .sim-stage.mockup .sim-fan{justify-content:center}",
"#view-sim .sim-stage.mockup .sim-fan .sim-card{height:90%;margin-left:-54px}",
"#view-sim .sim-stage.mockup .sim-fan .sim-card:first-child{margin-left:0}",
"#view-sim .sim-stage.mockup .sim-fixerrow{height:36%}",
"#view-sim .sim-stage.mockup .z-oppfixer .sim-gigrow{height:40%}",
"#view-sim .sim-stage.mockup .sim-oppmeta{height:18%}",
"#view-sim .sim-stage.mockup .z-eddies .sim-eddies{flex-wrap:nowrap;min-width:0}",
"#view-sim .sim-stage.mockup .z-eddies .sim-eddieback{width:calc(50% - 6px);height:auto;max-height:76%}",
"#view-sim .sim-stage.mockup .sim-deckmeta{flex:0 0 68px}",
"#view-sim .sim-stage.mockup .sim-deckmeta .btn{padding:6px 4px;font-size:11px}",
"#view-sim .sim-stage.mockup .sim-coachpanel .coach{font-size:13px}",

"#view-sim .sim-stage.mockup .sim-fan.opp .sim-back{height:54%;margin-left:-26px}",
"#view-sim .sim-stage.mockup .sim-fan.opp .sim-back:first-child{margin-left:0}",
"#view-sim .sim-stage.mockup .sim-fan .sim-card{height:84%;margin-left:-62px}",
"#view-sim .sim-stage.mockup .sim-fan .sim-card:first-child{margin-left:0}",
"#view-sim .sim-stage.mockup .z-youlegends .sim-card.facedown{height:50%}",
/* ===== Orientamento carte v44: ready verticale, spent orizzontale =====
   Ready = portrait 63/88 luminosa. Spent = ruotata 90 gradi e oscurata.
   Vale per Legend coperte/scoperta, Eddies, mano avversario, Unit/Gear. */
"#view-sim .sim-stage.mockup .sim-card.facedown{height:86%;width:auto;aspect-ratio:63/88}",
"#view-sim .sim-stage.mockup .z-youlegends .sim-card.facedown{height:86%}",
"#view-sim .sim-stage.mockup .sim-card.facedown.spent{transform:rotate(90deg) scale(.72);filter:brightness(.55) saturate(.7);margin:0}",
"#view-sim .sim-stage.mockup .sim-fan.opp .sim-back{height:62%;width:auto;aspect-ratio:63/88;margin-left:-24px}",
"#view-sim .sim-stage.mockup .sim-fan.opp .sim-back:first-child{margin-left:0}",
"#view-sim .sim-stage.mockup .sim-eddieback{height:52%;width:auto;aspect-ratio:63/88;max-height:150px;margin-left:-20px;flex:0 1 auto}",
"#view-sim .sim-stage.mockup .sim-eddieback:first-child{margin-left:0}",
"#view-sim .sim-stage.mockup .z-eddies .sim-eddieback{width:auto;height:52%;max-height:150px}",
"#view-sim .sim-stage.mockup .sim-eddieback.spent{transform:rotate(90deg) scale(.72);filter:brightness(.55) saturate(.7)}",
"#view-sim .sim-stage.mockup .sim-oppmeta .sim-eddieback{height:100%;width:auto;aspect-ratio:63/88;margin-left:-8px}",
"#view-sim .sim-stage.mockup .sim-oppmeta .sim-eddieback:first-child{margin-left:0}",
"#view-sim .sim-stage.mockup .sim-legends .sim-card.spent{transform:rotate(90deg) scale(.72);filter:brightness(.6) saturate(.75)}",
"#view-sim .sim-stage.mockup .sim-decisionbar .btn[disabled]{opacity:.45;cursor:not-allowed}",
/* ===== Retro carta v45: composizione giallo/nero generica =====
   Ready verticale luminoso; spent orizzontale e oscurato, in ogni scena. */
"#view-sim .backsvg .back-field{fill:#fcee0a}",
"#view-sim .backsvg .back-frame{fill:none;stroke:#050505;stroke-width:3}",
"#view-sim .backsvg .back-frame-thin{fill:none;stroke:#050505;stroke-width:1;opacity:.72}",
"#view-sim .backsvg .back-accent{fill:#050505}",
"#view-sim .backsvg .back-band{fill:#050505}.back-title-strip{fill:#fcee0a;stroke:#050505;stroke-width:1.6}",
"#view-sim .backsvg .back-band-line{fill:none;stroke:#050505;stroke-width:1.2;opacity:.75}",
"#view-sim .backsvg .back-mark{fill:#050505;stroke:#050505;stroke-width:2.2;stroke-linejoin:round}",
"#view-sim .backsvg .back-mark-hole{fill:#fcee0a}",
"#view-sim .backsvg text.back-title{font-family:'Arial Narrow','Helvetica Neue Condensed',Arial,sans-serif;font-weight:900;font-style:italic;font-size:17px;letter-spacing:0;fill:#050505}",
"#view-sim .backsvg text.back-sub{font-family:'Arial Narrow',Arial,sans-serif;font-weight:900;font-style:italic;font-size:7px;letter-spacing:.18em;fill:#050505}",
".sim-fly .backsvg .back-field{fill:#fcee0a}.sim-fly .backsvg .back-frame{fill:none;stroke:#050505;stroke-width:3}.sim-fly .backsvg .back-frame-thin{fill:none;stroke:#050505;stroke-width:1;opacity:.72}.sim-fly .backsvg .back-accent{fill:#050505}.sim-fly .backsvg .back-band{fill:#050505}.back-title-strip{fill:#fcee0a;stroke:#050505;stroke-width:1.6}.sim-fly .backsvg .back-band-line{fill:none;stroke:#050505;stroke-width:1.2;opacity:.75}.sim-fly .backsvg .back-mark{fill:#050505;stroke:#050505;stroke-width:2.2;stroke-linejoin:round}.sim-fly .backsvg .back-mark-hole{fill:#fcee0a}.sim-fly .backsvg text.back-title{font-family:'Arial Narrow',Arial,sans-serif;font-weight:900;font-style:italic;font-size:17px;fill:#050505}.sim-fly .backsvg text.back-sub{font-family:'Arial Narrow',Arial,sans-serif;font-weight:900;font-style:italic;font-size:7px;fill:#050505}",
"#view-sim .sim-card.facedown,#view-sim .sim-fan.opp .sim-back,#view-sim .sim-eddieback{background:#fcee0a;border:2px solid #050505;border-radius:8px;overflow:hidden;padding:0;box-shadow:0 8px 18px rgba(0,0,0,.55)}",
"#view-sim .sim-fan.opp .sim-back{position:relative;display:block}",
"#view-sim .sim-fan.opp .sim-back::after{content:none}",
"#view-sim .sim-card.facedown .backlogo,#view-sim .sim-back .backsvg,#view-sim .sim-eddieback .backsvg{position:absolute;inset:0;width:100%;height:100%;display:block}",
"#view-sim .sim-eddieback{position:relative}",
"#view-sim .sim-card.facedown.spent,#view-sim .sim-eddieback.spent{transform:rotate(90deg) scale(.72);filter:brightness(.55) saturate(.7)}",
"#view-sim .sim-stage.mockup .sim-card.facedown,#view-sim .sim-stage.mockup .sim-fan.opp .sim-back,#view-sim .sim-stage.mockup .sim-eddieback{background:#fcee0a;border-color:#050505}",
/* ===== Decisioni iniziali: overlay centrato garantito v41 =====
   Tiro iniziale / chi inizia / mulligan NON vivono nel pannello log:
   pannello grande centrato, pulsanti sempre dentro il viewport. */
"#view-sim .sim-initial-overlay{position:fixed;inset:0;z-index:220;display:flex;align-items:center;justify-content:center;padding:14px;background:rgba(2,8,14,.62);box-sizing:border-box}",
"#view-sim .sim-initial-panel{width:min(720px,94vw);max-height:94dvh;overflow:auto;overscroll-behavior:contain;background:rgba(3,16,10,.98);border:2.5px solid #a3e635;border-radius:18px;padding:22px 26px;box-shadow:0 24px 70px rgba(0,0,0,.75);color:#eef9ff;box-sizing:border-box;text-align:center}",
"#view-sim .sim-initial-panel h3{margin:0 0 8px;font-size:30px;line-height:1.15;color:#a3e635;letter-spacing:.06em;text-transform:uppercase}",
"#view-sim .sim-initial-panel p{margin:6px 0 12px;font-size:19px;line-height:1.4;color:#e0f2fe}",
"#view-sim .sim-initial-panel .sim-firstroll{display:flex;gap:34px;justify-content:center;margin:10px 0 14px}",
"#view-sim .sim-initial-panel .sim-firstroll .die{width:96px;height:96px;font-size:44px}",
"#view-sim .sim-initial-panel .sim-firstroll .who-roll{font-size:16px;gap:4px}",
"#view-sim .sim-initial-panel .sim-actions{display:flex;flex-wrap:wrap;gap:12px;justify-content:center;margin-top:14px}",
"#view-sim .sim-initial-panel .btn{flex:1 1 220px;min-height:68px;padding:14px 20px;font-size:21px;font-weight:900;letter-spacing:.05em;border-radius:999px;background:rgba(8,47,73,.85);color:#e0f2fe;border:2px solid rgba(103,232,249,.8);cursor:pointer}",
"#view-sim .sim-initial-panel .btn.primary{border-color:#a3e635;color:#d9f99d;background:rgba(54,83,20,.55)}",
"#view-sim .sim-initial-hand{display:flex;gap:8px;justify-content:center;margin:12px 0 4px;flex-wrap:nowrap}",
"#view-sim .sim-initial-hand img{width:15.5%;max-width:104px;aspect-ratio:63/88;object-fit:cover;border-radius:8px;border:1.5px solid rgba(103,232,249,.55)}",
"@media (max-height:620px){#view-sim .sim-initial-panel{padding:14px 18px}#view-sim .sim-initial-panel h3{font-size:23px}#view-sim .sim-initial-panel p{font-size:16px;margin:4px 0 8px}#view-sim .sim-initial-panel .sim-firstroll .die{width:66px;height:66px;font-size:32px}#view-sim .sim-initial-panel .btn{min-height:56px;font-size:18px}#view-sim .sim-initial-hand img{max-width:76px}}",
"@media (orientation:portrait){#view-sim .sim-initial-panel{width:94vw;padding:18px 16px}#view-sim .sim-initial-panel .btn{flex:1 1 100%}}",

/* ===== v67 Layout responsive per dispositivo (blocco finale, vince sulle regole sopra) =====
   Classi su #view-sim da simLayoutInfo(): sim-phone|sim-tablet|sim-desktop +
   sim-portrait|sim-landscape + sim-touch|sim-mouse. Breakpoint sul lato corto:
   phone <=520, tablet <=1100 (touch o lato lungo <=1366), altrimenti desktop.
   Mockup 3x4 intatto su tablet/desktop landscape; phone e tablet portrait
   riorganizzano le zone con grid-template-areas (campo+mano prioritari,
   log/coach in drawer o rail, Trash/turno/totali/intent sempre visibili). */
"#view-sim.sim-phone,#view-sim.sim-tablet{overflow-x:hidden;max-width:100vw}",
"#view-sim .sim-phonetools{display:none}",
"#view-sim .sim-stage.mockup .zone{box-sizing:border-box}",
/* --- Setup scelta mazzi --- */
"#view-sim .sim-setup{box-sizing:border-box;width:min(100%,820px);margin-inline:auto;padding:20px}",
"#view-sim .sim-setup label{display:block;margin:10px 0 2px;font-weight:800;letter-spacing:.04em}",
"#view-sim .sim-setup select,#view-sim .sim-setup textarea{box-sizing:border-box;width:100%;max-width:100%;min-width:0;min-height:52px;text-overflow:ellipsis}",
"#view-sim .sim-setup .sim-actions{display:flex;flex-wrap:wrap;gap:10px}",
"#view-sim .sim-setup .sim-actions .btn{flex:1 1 200px;min-height:52px}",
"#view-sim.sim-tablet .sim-setup{width:min(100%,760px);padding:26px}",
"#view-sim.sim-tablet .sim-setup select{min-height:56px;font-size:17px}",
"#view-sim.sim-phone .sim-setup{width:100%;padding:14px;border-radius:14px}",
"#view-sim.sim-phone .sim-setup h3{margin:2px 0 6px;font-size:22px}",
"#view-sim.sim-phone .sim-setup select,#view-sim.sim-phone .sim-setup textarea{min-height:52px;font-size:16px;padding:10px}",
"#view-sim.sim-phone .sim-setup .sim-actions{display:grid;grid-template-columns:1fr 1fr;gap:8px}",
"#view-sim.sim-phone .sim-setup .sim-actions .btn{flex:none;min-height:52px;padding:10px 6px;font-size:13px}",
"#view-sim.sim-phone .sim-setup .sim-actions .btn.primary{grid-column:1/-1;min-height:58px;font-size:16px}",
"#view-sim.sim-phone.sim-landscape .sim-setup{display:grid;grid-template-columns:1fr 1fr;column-gap:16px;align-items:start;max-height:calc(var(--sim-vh,100svh) - 92px);overflow:auto;overscroll-behavior:contain;touch-action:pan-y;padding:12px 16px}",
"#view-sim.sim-phone.sim-landscape .sim-setup h3{grid-column:1/-1}",
"#view-sim.sim-phone.sim-landscape .sim-setup details,#view-sim.sim-phone.sim-landscape .sim-setup .sim-actions,#view-sim.sim-phone.sim-landscape .sim-setup .sim-progress,#view-sim.sim-phone.sim-landscape .sim-setup #simPrepareStatus{grid-column:1/-1}",
"#view-sim.sim-phone.sim-landscape .sim-setup .sim-actions{display:flex;flex-wrap:wrap}",
"#view-sim.sim-phone.sim-landscape .sim-setup .sim-actions .btn{flex:1 1 150px;min-height:48px}",
"#view-sim.sim-phone.sim-landscape .sim-setup .sim-actions .btn.primary{flex:2 1 200px;min-height:52px}",
/* --- Intent e pagamento: strip, mai sopra le Legends tue --- */
"#view-sim.sim-phone.sim-portrait .sim-intent{top:25dvh;left:51vw;right:8px;transform:none;width:auto;max-height:18dvh;padding:8px 10px}",
"#view-sim.sim-phone.sim-landscape .sim-intent{top:34dvh;left:31vw;transform:none;width:min(460px,42vw);max-height:26dvh;padding:6px 10px}",
"#view-sim.sim-tablet .sim-intent{top:27dvh;width:min(560px,54vw);max-height:20dvh}",
"#view-sim.sim-phone .sim-intent img{width:34px}",
"#view-sim.sim-phone .sim-intent .it{font-size:14px}",
"#view-sim.sim-phone .sim-intent .il{font-size:11px}",
"#view-sim.sim-phone.sim-portrait .sim-paybar{top:calc(54px + env(safe-area-inset-top,0px));bottom:auto;width:calc(100vw - 16px);flex-wrap:wrap;padding:8px 10px;gap:8px}",
"#view-sim.sim-phone.sim-landscape .sim-paybar{top:8px;bottom:auto;left:8px;transform:none;width:min(600px,68vw);padding:6px 10px;gap:8px}",
"#view-sim.sim-tablet .sim-paybar{top:12px;bottom:auto;width:min(720px,86vw)}",
"#view-sim.sim-phone .sim-paybar .paytxt{flex:1 1 150px;font-size:13px}",
"#view-sim.sim-phone .sim-paybar .btn.pay-confirm{min-height:52px;flex:1 1 130px;padding:8px 14px;font-size:16px}",
"#view-sim.sim-phone .sim-paybar .btn.pay-cancel{min-height:44px}",
/* --- Phone: toolbar + drawer/sheet --- */
"#view-sim.sim-phone .sim-stage.mockup{padding:6px;gap:6px}",
"#view-sim.sim-phone .sim-phonetools{display:flex;gap:6px;flex:0 0 auto}",
"#view-sim.sim-phone .sim-phonetools .btn{flex:1 1 0;min-height:44px;min-width:44px;padding:4px 2px;font-size:12px;letter-spacing:.04em}",
"#view-sim.sim-phone .sim-stage.mockup .z-partita{display:none}",
"#view-sim.sim-phone .sim-drawer{left:8px;right:8px;bottom:calc(8px + env(safe-area-inset-bottom,0px));max-height:74dvh;z-index:90}",
"#view-sim.sim-phone .sim-drawer .btn{min-height:44px}",
"#view-sim.sim-phone .sim-stage.mockup .z-sel{display:none}",
"#view-sim.sim-phone .sim-stage.mockup .z-sel:has(.sim-selectionpanel){display:block;position:fixed;left:8px;right:8px;bottom:calc(8px + env(safe-area-inset-bottom,0px));z-index:80;max-height:52dvh;overflow:auto;overscroll-behavior:contain;touch-action:pan-y;background:rgba(3,14,24,.98);border:2px solid #f472b6;border-radius:16px;padding:12px;box-shadow:0 18px 50px rgba(0,0,0,.75)}",
"#view-sim.sim-phone .sim-selectionpanel .btn{min-height:48px}",
"#view-sim.sim-phone .sim-stage.mockup .z-log{display:contents}",
"#view-sim.sim-phone .sim-stage.mockup .z-log .sim-log{display:none}",
"#view-sim.sim-phone .sim-stage.mockup .z-log .sim-decisionbar{position:fixed;left:8px;right:8px;bottom:calc(8px + env(safe-area-inset-bottom,0px));z-index:75;max-height:52dvh;overflow:auto;overscroll-behavior:contain;touch-action:pan-y;background:rgba(3,14,8,.98);border:2px solid #facc15;border-radius:16px;padding:12px;box-shadow:0 18px 50px rgba(0,0,0,.75)}",
"#view-sim.sim-phone .sim-stage.mockup .z-log .sim-decisionbar:has(.sim-paybar){position:static;max-height:none;overflow:visible;background:transparent;border:0;padding:0;box-shadow:none}",
"#view-sim.sim-phone .sim-decisionbar .btn{min-height:48px}",
"#view-sim.sim-phone .sim-trashpile{min-width:44px;min-height:44px}",
"#view-sim.sim-phone .sim-trash-grid{grid-template-columns:repeat(auto-fill,minmax(96px,1fr))}",
"#view-sim.sim-tablet .sim-trash-grid{grid-template-columns:repeat(auto-fill,minmax(138px,1fr))}",
/* --- iPhone portrait 390x844: mano full-width in basso, campi larghi --- */
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-board{grid-template-columns:1fr 1fr;grid-template-rows:11fr 18fr 21fr 17fr 17fr;grid-template-areas:'opphand opplegends' 'oppfixer oppfield' 'turn youfield' 'youlegends eddies' 'youhand youhand';gap:6px}",
"#view-sim.sim-phone.sim-portrait .z-opphand{grid-area:opphand}#view-sim.sim-phone.sim-portrait .z-opplegends{grid-area:opplegends}#view-sim.sim-phone.sim-portrait .z-oppfixer{grid-area:oppfixer}#view-sim.sim-phone.sim-portrait .z-oppfield{grid-area:oppfield}#view-sim.sim-phone.sim-portrait .z-turn{grid-area:turn}#view-sim.sim-phone.sim-portrait .z-youfield{grid-area:youfield}#view-sim.sim-phone.sim-portrait .z-youlegends{grid-area:youlegends}#view-sim.sim-phone.sim-portrait .z-eddies{grid-area:eddies}#view-sim.sim-phone.sim-portrait .z-youhand{grid-area:youhand}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .zone{padding:6px;border-radius:12px}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-fan.opp{justify-content:center}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-fan.opp .sim-back{height:78%;margin-left:-24px}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-legends{gap:5px}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .z-opplegends .sim-legends .sim-card{height:min(92%,21vw)}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .z-youlegends .sim-legends .sim-card{height:min(94%,23vw)}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-fieldrow{gap:5px}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-fieldrow .sim-card{height:min(96%,34vw)}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-fan{justify-content:center}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-fan .sim-card{height:min(94%,31vw);margin-left:-34px}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-fan .sim-card:first-child{margin-left:0}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-fixerrow{height:auto;justify-content:flex-start;gap:3px}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-die{width:24px;height:24px;font-size:10px;flex:0 0 auto}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .z-oppfixer .sim-gigrow{height:auto;gap:5px;margin:4px 0}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-gig.die{width:36px;height:36px;font-size:16px;flex:0 0 auto}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-gig.die b{font-size:16px}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-count b{font-size:17px}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-sc b{font-size:19px}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-oppmeta{height:auto;gap:6px}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-oppmeta .sim-eddieback{height:44px;margin-left:-14px}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-oppmeta .sim-trashpile{width:44px;height:48px;min-height:44px}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-turnbox{gap:4px;justify-content:flex-start}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .your{font-size:16px;padding:5px 2px;letter-spacing:.06em}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .phase{font-size:11px;letter-spacing:.08em}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-turncounts{font-size:11px}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .z-turn .btn.primary{min-height:44px;width:100%;padding:6px 4px;font-size:13px}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .z-turn .sim-gigrow{gap:5px;margin-top:auto}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .z-eddies{gap:6px}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .z-eddies .sim-eddieback{height:min(72%,24vw);margin-left:-24px}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .z-eddies .sim-eddieback:first-child{margin-left:0}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .sim-deckmeta{flex:0 0 52px;gap:4px}",
"#view-sim.sim-phone.sim-portrait .sim-stage.mockup .z-eddies .sim-trashpile{width:48px;height:58px}",
/* --- iPhone landscape 844x390: toolbar laterale, mano full-width --- */
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup{flex-direction:row}",
"#view-sim.sim-phone.sim-landscape .sim-phonetools{flex-direction:column;order:2;width:56px}",
"#view-sim.sim-phone.sim-landscape .sim-phonetools .btn{flex:1 1 0;font-size:11px;padding:2px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-board{grid-template-columns:30fr 44fr 26fr;grid-template-rows:20fr 26fr 28fr 26fr;grid-template-areas:'opphand opplegends oppfixer' 'turn oppfield log' 'youlegends youfield eddies' 'youhand youhand youhand';gap:5px;min-width:0}",
"#view-sim.sim-phone.sim-landscape .z-opphand{grid-area:opphand}#view-sim.sim-phone.sim-landscape .z-opplegends{grid-area:opplegends}#view-sim.sim-phone.sim-landscape .z-oppfixer{grid-area:oppfixer}#view-sim.sim-phone.sim-landscape .z-turn{grid-area:turn}#view-sim.sim-phone.sim-landscape .z-oppfield{grid-area:oppfield}#view-sim.sim-phone.sim-landscape .z-log{grid-area:log}#view-sim.sim-phone.sim-landscape .z-youlegends{grid-area:youlegends}#view-sim.sim-phone.sim-landscape .z-youfield{grid-area:youfield}#view-sim.sim-phone.sim-landscape .z-eddies{grid-area:eddies}#view-sim.sim-phone.sim-landscape .z-youhand{grid-area:youhand}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .zone{padding:5px;border-radius:11px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-log{display:block}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-log .sim-log{display:block;font-size:11px;line-height:1.35;max-height:100%;overflow:hidden}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-log .sim-decisionbar{position:fixed;left:auto;right:64px;bottom:8px;width:min(480px,62vw);max-height:72dvh}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-sel:has(.sim-selectionpanel){left:auto;right:64px;width:min(440px,58vw);max-height:78dvh}",
"#view-sim.sim-phone.sim-landscape .sim-drawer{left:auto;right:64px;top:8px;bottom:8px;width:min(480px,62vw);max-height:none}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-fan.opp{justify-content:center}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-fan.opp .sim-back{height:82%;margin-left:-22px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-legends{gap:6px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-opplegends .sim-legends .sim-card{height:94%}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-youlegends .sim-legends .sim-card{height:96%}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-fieldrow{gap:6px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-fieldrow .sim-card{height:97%}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-fan{justify-content:center}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-fan .sim-card{height:96%;margin-left:-16px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-fan .sim-card:first-child{margin-left:0}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-fixerrow{height:auto;justify-content:flex-start;gap:3px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-die{width:23px;height:23px;font-size:10px;flex:0 0 auto}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-oppfixer .sim-gigrow{height:auto;gap:5px;margin:3px 0}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-gig.die{width:32px;height:32px;font-size:15px;flex:0 0 auto}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-gig.die b{font-size:15px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-count b{font-size:16px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-sc b{font-size:18px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-oppmeta{height:auto;gap:6px;justify-content:flex-end}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-oppmeta .sim-eddies{display:none}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-oppmeta .sim-trashpile{width:44px;height:44px;min-height:44px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-turnbox{gap:3px;justify-content:flex-start}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .your{font-size:16px;padding:3px;letter-spacing:.06em}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .phase{font-size:10px;letter-spacing:.08em}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-turncounts{display:none}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .btn.primary{min-height:40px;padding:4px 14px;font-size:12px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-gigrow{gap:5px;margin-top:auto}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-eddies{gap:6px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-eddies .sim-eddieback{height:74%;margin-left:-18px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-eddies .sim-eddieback:first-child{margin-left:0}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-deckmeta{flex:0 0 52px;gap:3px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-eddies .sim-trashpile{width:46px;height:52px}",
/* --- iPad portrait 820x1180: rail destro log/coach, mano full-width --- */
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup{padding:10px}",
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup .sim-board{grid-template-columns:28fr 44fr 28fr;grid-template-rows:14fr 20fr 22fr 18fr 22fr;grid-template-areas:'opphand opplegends partita' 'oppfixer oppfield log' 'turn youfield sel' 'youlegends youlegends eddies' 'youhand youhand youhand';gap:9px}",
"#view-sim.sim-tablet.sim-portrait .z-opphand{grid-area:opphand}#view-sim.sim-tablet.sim-portrait .z-opplegends{grid-area:opplegends}#view-sim.sim-tablet.sim-portrait .z-partita{grid-area:partita}#view-sim.sim-tablet.sim-portrait .z-oppfixer{grid-area:oppfixer}#view-sim.sim-tablet.sim-portrait .z-oppfield{grid-area:oppfield}#view-sim.sim-tablet.sim-portrait .z-log{grid-area:log}#view-sim.sim-tablet.sim-portrait .z-turn{grid-area:turn}#view-sim.sim-tablet.sim-portrait .z-youfield{grid-area:youfield}#view-sim.sim-tablet.sim-portrait .z-sel{grid-area:sel}#view-sim.sim-tablet.sim-portrait .z-youlegends{grid-area:youlegends}#view-sim.sim-tablet.sim-portrait .z-eddies{grid-area:eddies}#view-sim.sim-tablet.sim-portrait .z-youhand{grid-area:youhand}",
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup .z-partita{display:flex}",
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup .z-sel{display:flex}",
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup .sim-fan{justify-content:center}",
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup .sim-fan .sim-card{height:92%;margin-left:-44px}",
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup .sim-fan .sim-card:first-child{margin-left:0}",
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup .sim-fan.opp{justify-content:center}",
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup .sim-fan.opp .sim-back{height:80%;margin-left:-30px}",
"#view-sim.sim-tablet .sim-stage.mockup .z-log .sim-log{font-size:15px;line-height:1.5}",
"#view-sim.sim-tablet .sim-coachpanel{font-size:14px;line-height:1.5}",
"#view-sim.sim-tablet .sim-stage.mockup .btn{min-height:44px}",
"#view-sim.sim-tablet .sim-stage.mockup .sim-speedrow .btn{min-height:40px}",
/* --- iPad landscape / desktop: mockup 3x4, carte e testi più grandi --- */
"#view-sim.sim-tablet.sim-landscape .sim-stage.mockup,#view-sim.sim-desktop .sim-stage.mockup{padding:10px}",
"#view-sim.sim-tablet.sim-landscape .sim-stage.mockup .sim-board{grid-template-columns:26fr 47fr 27fr;grid-template-rows:19fr 27fr 27fr 27fr;gap:9px}",
"#view-sim.sim-desktop .sim-stage.mockup .sim-board{grid-template-columns:24fr 52fr 24fr;grid-template-rows:19fr 27fr 27fr 27fr;gap:10px}",
"#view-sim.sim-tablet.sim-landscape .sim-stage.mockup .sim-fan{justify-content:center}",
"#view-sim.sim-tablet.sim-landscape .sim-stage.mockup .sim-fan .sim-card{height:min(88%,17dvh);margin-left:-44px}",
"#view-sim.sim-tablet.sim-landscape .sim-stage.mockup .sim-fan .sim-card:first-child{margin-left:0}",
"#view-sim.sim-desktop .sim-stage.mockup .sim-fan .sim-card{height:min(88%,19dvh);margin-left:-44px}",
"#view-sim.sim-desktop .sim-stage.mockup .sim-fan .sim-card:first-child{margin-left:0}",
"#view-sim.sim-desktop .sim-stage.mockup .z-log .sim-log{font-size:15px}",
"#view-sim.sim-desktop .sim-coachpanel{font-size:14px}",
/* --- Scena classica (stage-off): niente overflow su phone --- */
"#view-sim.sim-phone .sim-stage:not(.mockup) .sim-board{overflow:auto;touch-action:pan-y}",
"#view-sim.sim-phone .sim-stage:not(.mockup) .sim-side{grid-template-columns:minmax(0,1fr);grid-template-rows:auto auto auto;height:auto}",
"#view-sim.sim-phone .sim-actionbar{flex-wrap:wrap;height:auto;flex-basis:auto}",
"#view-sim.sim-phone .sim-actionbar .btn{min-height:44px;height:auto}",
/* --- Overlay iniziale/mulligan per dispositivo --- */
"#view-sim.sim-phone .sim-initial-panel{width:calc(100vw - 20px);max-height:calc(var(--sim-vh,100svh) - 20px);padding:16px}",
"#view-sim.sim-phone .sim-initial-panel h3{font-size:24px}",
"#view-sim.sim-phone .sim-initial-panel p{font-size:16px}",
"#view-sim.sim-phone .sim-initial-panel .btn{min-height:56px;font-size:18px;flex:1 1 140px}",
"#view-sim.sim-phone.sim-landscape .sim-initial-panel{padding:12px 18px}",
"#view-sim.sim-phone.sim-landscape .sim-initial-panel h3{font-size:21px}",
"#view-sim.sim-phone.sim-landscape .sim-initial-hand img{max-width:64px}",
"#view-sim.sim-phone.sim-landscape .sim-initial-panel .btn{min-height:50px}",
"#view-sim.sim-tablet .sim-initial-panel{width:min(760px,92vw);padding:28px 32px}",
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup .z-log{display:flex}",
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup .z-log .sim-log{display:block}",
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup .z-log .sim-decisionbar{position:static;max-height:100%;overflow:auto;background:transparent;border:0;padding:0;box-shadow:none}",
"#view-sim.sim-tablet .sim-stage.mockup .your{font-size:22px;padding:5px}",
"#view-sim.sim-tablet .sim-stage.mockup .phase{font-size:12px}",
"#view-sim.sim-phone .sim-stage.mockup .sim-fixerrow{padding-inline:2px}",
"#view-sim.sim-phone .sim-trash-empty{font-size:9px}",
"#view-sim.sim-phone .sim-trash-meta{font-size:8px;padding:2px 4px}",
"#view-sim .sim-setup .sim-field{min-width:0}",
"#view-sim .sim-deck-field{min-width:0}",
"#view-sim .sim-deck-current{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 8px;border:1px solid rgba(252,238,10,.55);border-radius:12px;padding:10px 12px;background:rgba(252,238,10,.07);line-height:1.3}",
"#view-sim .sim-deck-chosen{font-size:.72rem;font-weight:900;letter-spacing:.08em;text-transform:uppercase;color:var(--cp-yellow)}",
"#view-sim .sim-deck-code{font-weight:950;letter-spacing:.05em;white-space:nowrap}",
"#view-sim .sim-deck-legend{font-weight:850}",
"#view-sim .sim-deck-current-name{flex:1 1 100%;color:#e8f7ff;font-weight:750}",
"#view-sim .sim-deck-note{margin:8px 2px;color:#9fc6d8;font-size:.9rem;line-height:1.35}",
"#view-sim .sim-deck-groups{display:flex;flex-direction:column;gap:7px;margin-top:8px}",
"#view-sim .sim-deck-group{border:1px solid rgba(55,200,232,.32);border-radius:12px;background:rgba(3,16,28,.58);overflow:hidden}",
"#view-sim .sim-deck-group.has-selected{border-color:rgba(252,238,10,.65)}",
"#view-sim .sim-deck-group summary{display:flex;align-items:center;gap:8px;min-height:48px;padding:9px 12px;cursor:pointer;list-style:none;line-height:1.25}",
"#view-sim .sim-deck-group summary::-webkit-details-marker{display:none}",
"#view-sim .sim-deck-group summary::after{content:'▸';margin-left:auto;color:var(--cp-cyan);font-weight:900}",
"#view-sim .sim-deck-group[open] summary::after{content:'▾'}",
"#view-sim .sim-deck-group-title{min-width:0;overflow-wrap:anywhere}",
"#view-sim .sim-deck-count{color:#9fc6d8;font-weight:800;white-space:nowrap}",
"#view-sim .sim-deck-options{display:flex;flex-direction:column;gap:7px;padding:0 8px 8px}",
"#view-sim .sim-deck-option{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;min-height:52px;padding:9px 11px;border:1px solid rgba(55,200,232,.3);border-radius:10px;background:rgba(10,36,56,.72);color:#e8f7ff;text-align:left;font:inherit;cursor:pointer}",
"#view-sim .sim-deck-option.selected{border-color:var(--cp-yellow);background:rgba(252,238,10,.14);box-shadow:inset 0 0 0 1px rgba(252,238,10,.45)}",
"#view-sim .sim-deck-option:disabled{opacity:.48;cursor:not-allowed}",
"#view-sim .sim-deck-option-main{display:flex;align-items:center;gap:8px;min-width:0}",
"#view-sim .sim-deck-option-name{font-weight:750;line-height:1.25;overflow-wrap:anywhere}",
"#view-sim .sim-deck-badge{flex:0 0 auto;border-radius:999px;padding:3px 7px;font-size:.68rem;font-weight:950;letter-spacing:.04em;text-transform:uppercase;background:rgba(55,200,232,.18);color:#9beaff}",
"#view-sim .sim-deck-badge.saved{background:rgba(141,255,46,.18);color:#c8ff9a}",
"#view-sim .sim-deck-option-detail{flex:0 0 auto;color:#9fc6d8;font-size:.82rem;font-weight:800;text-align:right}",
"#view-sim.sim-phone .sim-deck-group summary{min-height:52px;padding:10px}",
"#view-sim.sim-phone .sim-deck-option{min-height:56px;padding:10px}",
"#view-sim.sim-phone .sim-deck-option-detail{max-width:38%}",
"#view-sim.sim-tablet .sim-deck-group summary{min-height:52px;font-size:1.02rem}",
"#view-sim .sim-deck-preview{grid-column:1/-1;margin-top:10px;border:1px solid rgba(55,200,232,.35);border-radius:12px;padding:8px 12px;background:rgba(6,20,30,.55)}",
"#view-sim .sim-deck-preview summary{cursor:pointer;font-weight:800;line-height:1.35;padding:6px 0}",
"#view-sim .sim-deck-preview h4{margin:12px 0 3px;font-size:.85rem;text-transform:uppercase;letter-spacing:.05em;color:#9beaff}",
"#view-sim .sim-deck-preview h5{margin:9px 0 2px;font-size:.76rem;text-transform:uppercase;letter-spacing:.06em;color:#8aa3b8}",
"#view-sim .sim-deck-preview .sim-preview-row{display:flex;gap:8px;padding:3px 0;border-bottom:1px solid rgba(55,200,232,.14);font-size:.92rem}",
"#view-sim .sim-deck-preview .sim-preview-row b{color:#fcee0a;min-width:30px;text-align:center}",
"#view-sim.sim-phone.sim-landscape .sim-setup .sim-field label{margin-top:4px}",
"#view-sim.sim-tablet.sim-landscape .sim-setup{display:grid;grid-template-columns:1fr 1fr;column-gap:18px;align-items:start}",
"#view-sim.sim-tablet .sim-stage.mockup .z-turn .sim-gig.die{width:44px;height:44px}",
"#view-sim.sim-tablet .sim-stage.mockup .z-turn .btn.primary{min-height:42px}",
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup .your{font-size:20px}",
"#view-sim.sim-tablet.sim-landscape .sim-setup h3,#view-sim.sim-tablet.sim-landscape .sim-setup details,#view-sim.sim-tablet.sim-landscape .sim-setup .sim-actions,#view-sim.sim-tablet.sim-landscape .sim-setup .sim-progress,#view-sim.sim-tablet.sim-landscape .sim-setup #simPrepareStatus{grid-column:1/-1}",


/* ===== v69 iPhone: niente verticale, plancia landscape leggibile ===== */
"#view-sim .sim-rotate-gate{position:fixed;inset:0;z-index:300;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:28px;background:#04101d;color:#eef9ff;text-align:center}",
"#view-sim .sim-rotate-icon{font-size:74px;line-height:1;color:#fcee0a;transform:rotate(90deg);animation:simRotateHint 1.6s ease-in-out infinite}",
"@keyframes simRotateHint{0%,100%{transform:rotate(0)}50%{transform:rotate(90deg)}}",
"#view-sim .sim-rotate-gate h3{font-size:26px;margin:0;color:#8dff2e}",
"#view-sim .sim-rotate-gate p{font-size:17px;line-height:1.45;max-width:320px;margin:0;color:#cfeef8}",
/* Scelte con immagini: usate su tutti i dispositivi */
"#view-sim .sim-choice-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(104px,1fr));gap:10px;margin:8px 0;align-items:start}",
"#view-sim .sim-choice-card{position:relative;min-width:0}",
"#view-sim .sim-choice-main{width:100%;min-height:44px;padding:0;border:2px solid rgba(207,238,248,.45);border-radius:10px;background:#081826;color:#fff;text-align:left;cursor:pointer;overflow:hidden;display:block}",
"#view-sim .sim-choice-main img{width:100%;aspect-ratio:63/88;object-fit:cover;display:block;background:#10283c}",
"#view-sim .sim-choice-noimg{display:flex;align-items:center;justify-content:center;aspect-ratio:63/88;padding:8px;text-align:center;font-weight:800}",
"#view-sim .sim-choice-name{display:block;padding:5px 7px 1px;font-weight:900;font-size:13px;line-height:1.15;text-transform:uppercase}",
"#view-sim .sim-choice-meta,#view-sim .sim-choice-sub{display:block;padding:1px 7px 6px;font-size:11px;line-height:1.2;color:#b9d9e6}",
"#view-sim .sim-choice-sub{color:#8dff2e;font-weight:800}",
"#view-sim .sim-choice-card.selected .sim-choice-main{border-color:#fcee0a;box-shadow:0 0 0 3px rgba(252,238,10,.75),0 0 22px rgba(252,238,10,.45)}",
"#view-sim .sim-choice-card.disabled{opacity:.45}",
"#view-sim .sim-choice-zoom{position:absolute;top:5px;right:5px;z-index:3;width:44px;height:44px;border-radius:50%;border:2px solid #8dff2e;background:rgba(3,14,8,.92);color:#8dff2e;font-size:24px;font-weight:900;line-height:1;cursor:pointer}",
"#view-sim .sim-choice-zoom.inline{position:static;flex:0 0 auto}",
"#view-sim .sim-source-card{display:flex;gap:10px;align-items:center;background:rgba(0,0,0,.35);border:1px solid rgba(141,255,46,.45);border-radius:12px;padding:7px;margin:6px 0}",
"#view-sim .sim-source-card img{width:52px;aspect-ratio:63/88;object-fit:cover;border-radius:6px;flex:0 0 auto}",
"#view-sim .sim-source-card span{flex:1 1 auto;min-width:0}",
"#view-sim .sim-source-card small{display:block;color:#cfeef8;font-size:12px;line-height:1.3;margin-top:2px;max-height:54px;overflow:auto}",
"#view-sim .sim-gig-choice-row{display:flex;flex-wrap:wrap;gap:10px;margin:8px 0}",
"#view-sim .sim-gig-choice{min-width:92px;min-height:76px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;border:2px solid rgba(103,232,249,.65);border-radius:14px;background:rgba(8,47,73,.55);color:#e0f2fe;font-weight:800;cursor:pointer}",
"#view-sim .sim-gig-choice.selected{border-color:#fcee0a;box-shadow:0 0 0 3px rgba(252,238,10,.7)}",
"#view-sim .sim-gig-choice .sim-gig{width:46px;height:46px;font-size:20px}",
"#view-sim .sim-selection-img{width:118px;aspect-ratio:63/88;object-fit:cover;border-radius:9px;display:block;margin:0 auto 8px}",
"#view-sim .sim-trash-grid{grid-template-columns:repeat(auto-fill,minmax(104px,1fr))}",
/* Status: una riga in alto, temporanea, non intercetta tocchi */
"#view-sim .sim-intent{pointer-events:none!important}",
"#view-sim.sim-phone.sim-landscape .sim-intent{top:5px;left:8px;right:196px;transform:none;width:auto;max-width:none;max-height:34px;padding:4px 9px;border-radius:999px;gap:7px;overflow:hidden}",
"#view-sim.sim-phone.sim-landscape .sim-intent img{width:24px;border-radius:4px}",
"#view-sim.sim-phone.sim-landscape .sim-intent .it{font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
"#view-sim.sim-phone.sim-landscape .sim-intent .il{display:none}",
"#view-sim.sim-tablet .sim-intent{max-height:54px;overflow:hidden}",
"#view-sim.sim-tablet .sim-intent .il{display:none}",
/* Pagamento: barra riservata in alto, campo sotto senza coperture */
"#view-sim.sim-paying .sim-stage.mockup{padding-top:62px}",
"#view-sim .sim-paybar{top:6px!important;bottom:auto!important;left:8px!important;right:8px;transform:none!important;width:auto!important;max-width:none;min-height:52px;padding:5px 8px;gap:8px;border-radius:14px}",
"#view-sim .sim-paybar .paytxt{font-size:14px}",
"#view-sim .sim-paybar .paytxt small{font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
"#view-sim .sim-paybar .btn.pay-confirm{min-height:44px;padding:6px 18px}",
"#view-sim .sim-paybar .btn.pay-cancel{min-height:44px;padding:6px 14px}",
/* iPhone landscape: toolbar icone in alto, niente colonna pulsanti enormi */
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup{flex-direction:column;padding:40px 6px 5px;gap:4px}",
"#view-sim.sim-phone.sim-landscape .sim-phonetools{position:fixed;top:5px;right:8px;z-index:120;display:flex;flex-direction:row;width:auto;gap:5px}",
"#view-sim.sim-phone.sim-landscape .sim-phonetools .btn{width:44px;height:34px;min-height:34px;min-width:44px;flex:0 0 auto;padding:2px;font-size:17px;border-radius:999px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-board{grid-template-columns:205px minmax(0,1fr) 218px;grid-template-rows:74px 84px 84px minmax(0,1fr);grid-template-areas:'opphand opplegends oppfixer' 'turn oppfield log' 'youlegends youfield eddies' 'youhand youhand youhand';gap:4px;min-height:0}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .zone{padding:4px;border-radius:10px}",
"#view-sim.sim-phone.sim-landscape .z-log{background:transparent;border:0;padding:0;overflow:visible}",
"#view-sim.sim-phone.sim-landscape .z-log .sim-log{display:none!important}",
"#view-sim.sim-phone.sim-landscape .z-sel{display:none!important}",
"#view-sim.sim-phone.sim-landscape .z-sel:has(.sim-selectionpanel){display:block!important;position:fixed;top:44px;right:8px;bottom:8px;left:auto;width:min(330px,42vw);max-height:none;z-index:150;overflow:auto;touch-action:pan-y;background:rgba(3,14,24,.98);border:2px solid #f472b6;border-radius:16px;padding:10px}",
"#view-sim.sim-phone.sim-landscape .sim-selectionpanel .btn{min-height:46px;flex:1 1 42%}",
"#view-sim.sim-phone.sim-landscape .sim-selection-img{width:104px}",
/* Mano avversaria + conteggio */
"#view-sim.sim-phone.sim-landscape .sim-fan.opp{justify-content:flex-start;align-items:center;gap:0}",
"#view-sim.sim-phone.sim-landscape .sim-fan.opp .sim-back{height:58px;margin-left:-20px}",
"#view-sim.sim-phone.sim-landscape .sim-fan.opp .sim-back:first-child{margin-left:0}",
"#view-sim .sim-opphand-count{margin-left:auto;color:#a5f3fc;font-size:12px;text-transform:uppercase;letter-spacing:.06em;text-align:right}",
"#view-sim .sim-opphand-count b{display:block;color:#fff;font-size:20px;line-height:1}",
/* Legends e campi */
"#view-sim.sim-phone.sim-landscape .sim-legends{gap:7px;justify-content:center;align-items:center}",
"#view-sim.sim-phone.sim-landscape .z-opplegends .sim-legends .sim-card{height:66px}",
"#view-sim.sim-phone.sim-landscape .z-youlegends .sim-legends .sim-card{height:76px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-card.facedown{height:66px}",
"#view-sim.sim-phone.sim-landscape .z-youlegends .sim-card.facedown{height:76px}",
"#view-sim.sim-phone.sim-landscape .sim-fieldrow{gap:7px;justify-content:center;align-items:center}",
"#view-sim.sim-phone.sim-landscape .sim-fieldrow .sim-card{height:78px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-card.spent{transform:rotate(90deg) scale(.66)}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-card .nm,#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-card .meta{display:none}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-card{padding:0;border-width:1.5px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-card img{height:100%;object-fit:cover}",
/* Gig entrambi: aree dedicate, valori grandi, niente fixer tagliati */
"#view-sim.sim-phone.sim-landscape .sim-fixerrow{display:none!important}",
"#view-sim.sim-phone.sim-landscape .z-oppfixer{display:flex;flex-direction:column;gap:3px}",
"#view-sim.sim-phone.sim-landscape .z-oppfixer .sim-gigrow{height:auto;min-height:38px;gap:5px;margin:0;align-items:center;flex-wrap:nowrap;overflow:hidden}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-gigrow{height:auto;min-height:36px;gap:5px;margin:0;align-items:center;flex-wrap:nowrap;overflow:hidden}",
"#view-sim.sim-phone.sim-landscape .sim-gig.die{width:36px;height:36px;flex:0 0 auto;font-size:17px}",
"#view-sim.sim-phone.sim-landscape .sim-gig.die b{font-size:17px}",
"#view-sim.sim-phone.sim-landscape .sim-gig.die small{display:block;font-size:8px;line-height:1}",
"#view-sim.sim-phone.sim-landscape .sim-gigtotal{margin-left:auto;text-align:right;flex:0 0 auto}",
"#view-sim.sim-phone.sim-landscape .sim-gigtotal>b{font-size:17px}",
"#view-sim.sim-phone.sim-landscape .sim-sc b{font-size:19px}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta{height:27px;gap:6px;align-items:center;justify-content:flex-end}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-eddies{display:flex!important;flex:1 1 auto;min-width:0;overflow:hidden;align-items:center}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-eddieback{height:25px;width:18px;margin-left:-7px;border-radius:3px}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-count{font-size:11px}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-count b{font-size:15px;display:inline}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-trashpile{width:52px;height:27px;min-height:27px;flex:0 0 auto}",
"#view-sim.sim-phone.sim-landscape .sim-trashpile .sim-trash-meta{font-size:9px;padding:1px 4px}",
/* Turno compatto */
"#view-sim.sim-phone.sim-landscape .sim-turnbox{gap:2px;justify-content:center}",
"#view-sim.sim-phone.sim-landscape .your{font-size:15px;padding:2px;letter-spacing:.04em}",
"#view-sim.sim-phone.sim-landscape .phase{font-size:10px;letter-spacing:.05em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
"#view-sim.sim-phone.sim-landscape .sim-turncounts{display:none}",
"#view-sim.sim-phone.sim-landscape .z-turn .btn.primary{min-height:34px;padding:3px 12px;font-size:12px}",
/* Eddies propri: target separati, Trash/mazzo visibili */
"#view-sim.sim-phone.sim-landscape .z-eddies{gap:6px;align-items:center}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-eddies{flex:1 1 auto;min-width:0;display:flex;gap:3px;justify-content:flex-start;align-items:center;overflow-x:auto;overflow-y:hidden;touch-action:pan-x;padding:4px 2px}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-eddieback{width:44px;height:62px;min-width:44px;margin:0;flex:0 0 auto;border-radius:7px}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-eddieback.spent{transform:none;filter:brightness(.48) saturate(.65)}",
"#view-sim.sim-phone.sim-landscape .sim-deckmeta{flex:0 0 54px;gap:3px}",
"#view-sim.sim-phone.sim-landscape .sim-deckmeta .sim-count{font-size:11px;text-align:center}",
"#view-sim.sim-phone.sim-landscape .sim-deckmeta .sim-count b{font-size:16px}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-trashpile{width:52px;height:48px;min-height:44px}",
/* Mano grande e tappabile */
"#view-sim.sim-phone.sim-landscape .z-youhand{padding:3px 6px}",
"#view-sim.sim-phone.sim-landscape .sim-fan{justify-content:center;align-items:center}",
"#view-sim.sim-phone.sim-landscape .sim-fan .sim-card{height:100%;max-height:112px;margin-left:-17px}",
"#view-sim.sim-phone.sim-landscape .sim-fan .sim-card:first-child{margin-left:0}",
"#view-sim.sim-phone.sim-landscape .sim-fan .sim-card.sel{transform:translateY(-8px) scale(1.04);z-index:6}",
"#view-sim.sim-phone.sim-landscape .sim-selldrop{position:fixed;right:8px;bottom:122px;width:218px;height:84px;inset:auto;z-index:95;font-size:19px}",
/* Decisioni/scelte: foglio leggibile quasi pieno, controlli fissi in basso */
"#view-sim.sim-phone.sim-landscape .z-log .sim-decisionbar{position:fixed;top:44px;right:8px;bottom:8px;left:auto;width:min(500px,62vw);max-height:none;z-index:160;overflow:auto;touch-action:pan-y;background:rgba(24,16,2,.98);border:2px solid #facc15;border-radius:16px;padding:10px 12px;box-shadow:0 18px 50px rgba(0,0,0,.75)}",
"#view-sim.sim-phone.sim-landscape .z-log .sim-decisionbar:has(.sim-choice-grid){left:8px;width:auto}",
"#view-sim.sim-phone.sim-landscape .z-log .sim-decisionbar:has(.sim-paybar){position:static;width:auto;max-height:none;overflow:visible;background:transparent;border:0;padding:0;box-shadow:none}",
"#view-sim.sim-phone.sim-landscape .sim-decisionbar h3{font-size:18px}",
"#view-sim.sim-phone.sim-landscape .sim-decisionbar p{font-size:14px}",
"#view-sim.sim-phone.sim-landscape .sim-choice-grid{grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:8px}",
"#view-sim.sim-phone.sim-landscape .sim-decisionbar .sim-actions{position:sticky;bottom:-10px;background:rgba(3,14,8,.98);padding:8px 0 2px;z-index:2}",
"#view-sim.sim-phone.sim-landscape .sim-decisionbar .btn{min-height:48px}",
"#view-sim.sim-phone.sim-landscape .sim-initial-overlay{padding:8px}",
"#view-sim.sim-phone.sim-landscape .sim-initial-panel{width:calc(100vw - 16px);max-height:calc(var(--sim-vh,100svh) - 16px);overflow:auto;padding:10px 14px}",
"#view-sim.sim-phone.sim-landscape .sim-initial-panel .sim-choice-grid{grid-template-columns:repeat(6,minmax(82px,1fr))}",
"#view-sim.sim-phone.sim-landscape .sim-drawer{top:44px;right:8px;bottom:8px;left:auto;width:min(560px,72vw);max-height:none;z-index:170;overflow:auto;touch-action:pan-y}",
"#view-sim.sim-phone.sim-landscape #simTrash{left:8px;width:auto}",
"#view-sim.sim-phone.sim-landscape .sim-trash-grid{grid-template-columns:repeat(auto-fill,minmax(96px,1fr));max-height:none}",
"#view-sim.sim-phone.sim-landscape .sim-zoom img{max-height:calc(var(--sim-vh,100svh)*.58);width:auto;max-width:46vw}",
"#view-sim.sim-phone.sim-landscape .sim-modal .box{max-height:calc(var(--sim-vh,100svh) - 16px);overflow:auto;padding:12px 16px}",
/* iPad: status/paybar/choice coerenti senza restringere la plancia */
"#view-sim.sim-tablet .sim-choice-grid{grid-template-columns:repeat(auto-fill,minmax(118px,1fr))}",
"#view-sim.sim-tablet .z-log .sim-decisionbar:has(.sim-choice-grid){max-height:100%;overflow:auto;touch-action:pan-y}",


"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-board{grid-template-columns:238px minmax(0,1fr) 242px;grid-template-rows:74px 82px 82px minmax(0,1fr)}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-turnbox{display:flex;flex-wrap:wrap;align-content:center;gap:3px 6px;height:100%}",
"#view-sim.sim-phone.sim-landscape .z-turn .your{flex:1 1 auto;font-size:14px;text-align:left;padding:2px 4px}",
"#view-sim.sim-phone.sim-landscape .z-turn .phase{flex:0 0 auto;align-self:center;font-size:10px}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-turnbox>div:has(>.btn.primary){flex:0 0 auto}",
"#view-sim.sim-phone.sim-landscape .z-turn .btn.primary{min-height:32px;padding:2px 10px}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-gigrow{flex:1 0 100%;min-height:38px}",
"#view-sim.sim-phone.sim-landscape .sim-gig.die{width:34px;height:34px}",
"#view-sim.sim-phone.sim-landscape .sim-gigtotal{font-size:10px;line-height:1.05}",
"#view-sim.sim-phone.sim-landscape .sim-gigtotal>b{font-size:15px}",
"#view-sim.sim-phone.sim-landscape .sim-sc{font-size:9px}",
"#view-sim.sim-phone.sim-landscape .sim-sc b{font-size:16px}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta{height:28px}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-trashpile{width:58px;height:28px}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-trashpile{width:58px}",
"#view-sim.sim-phone.sim-landscape .sim-fieldrow .sim-card{height:74px}",
"#view-sim.sim-phone.sim-landscape .z-youlegends .sim-legends .sim-card,#view-sim.sim-phone.sim-landscape .z-youlegends .sim-card.facedown{height:74px}",

"#view-sim.sim-phone.sim-landscape .z-turn .your{flex:1 1 96px;min-width:0;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
"#view-sim.sim-phone.sim-landscape .z-turn .phase{display:none}",
"#view-sim.sim-phone.sim-landscape .z-oppfixer .sim-gigrow{min-height:34px}",
"#view-sim.sim-phone.sim-landscape .z-oppfixer .sim-gig.die{width:32px;height:32px}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta{height:26px}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-trashpile{height:26px;min-height:26px}",
"#view-sim.sim-phone.sim-landscape .sim-trashpile .sim-trash-meta{font-size:8px;line-height:1.1;white-space:nowrap}",
"#view-sim.sim-phone.sim-landscape .z-youhand{padding-top:8px}",
"#view-sim.sim-phone.sim-landscape .z-log .sim-decisionbar:has(.sim-choice-grid){left:8px!important;right:8px!important;width:auto!important}",
"#view-sim.sim-phone.sim-landscape .sim-decisionbar{font-size:14px}",
"#view-sim.sim-phone.sim-landscape .sim-decisionbar h3{font-size:16px;margin:0 0 4px}",
"#view-sim.sim-phone.sim-landscape .sim-decisionbar p{font-size:13px;margin:4px 0}",
"#view-sim.sim-phone.sim-landscape .sim-source-card{padding:5px;margin:4px 0}",
"#view-sim.sim-phone.sim-landscape .sim-source-card img{width:40px}",
"#view-sim.sim-phone.sim-landscape .sim-source-card small{font-size:11px;max-height:36px}",
"#view-sim.sim-phone.sim-landscape .sim-choice-grid{grid-template-columns:repeat(auto-fill,92px);justify-content:center}",
"#view-sim.sim-phone.sim-landscape .sim-choice-name{font-size:11px}",
"#view-sim.sim-phone.sim-landscape .sim-choice-meta,#view-sim.sim-phone.sim-landscape .sim-choice-sub{font-size:10px}",
"#view-sim.sim-phone.sim-landscape .z-sel:has(.sim-selectionpanel){width:min(310px,40vw);font-size:14px}",
"#view-sim.sim-phone.sim-landscape .sim-selectionpanel h4{font-size:17px;margin:4px 0}",
"#view-sim.sim-phone.sim-landscape .sim-selectionpanel p{font-size:13px;line-height:1.35}",
"#view-sim.sim-phone.sim-landscape .sim-selection-img{width:88px}",
"#view-sim.sim-phone.sim-landscape .sim-selectionpanel .sim-actions{position:sticky;bottom:-10px;background:rgba(3,14,24,.98);padding:8px 0 2px}",

"#view-sim.sim-phone.sim-landscape .z-turn .sim-turnbox{display:grid;grid-template-columns:minmax(0,1fr) auto;grid-template-rows:30px 12px 36px;gap:1px 6px;align-items:center;height:100%}",
"#view-sim.sim-phone.sim-landscape .z-turn .your{grid-row:1;grid-column:1;width:auto;min-width:0;font-size:13px;text-align:left}",
"#view-sim.sim-phone.sim-landscape .z-turn .phase{display:block;grid-row:2;grid-column:1/3;font-size:9px;text-align:left;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-turnbox>div:has(>.btn.primary){grid-row:1;grid-column:2}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-gigrow{grid-row:3;grid-column:1/3;width:100%;min-height:36px}",
"#view-sim.sim-phone.sim-landscape .sim-gigtotal{display:flex;flex-direction:column;align-items:flex-end;gap:0}",
"#view-sim.sim-phone.sim-landscape .sim-gigtotal small{font-size:8px}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-eddieback{height:22px}",
"#view-sim.sim-paying .sim-phonetools{display:none!important}",
"#view-sim .sim-paybar{min-height:48px}",
"#view-sim .sim-paybar .paytxt{flex:1 1 auto;min-width:0}",
"#view-sim .sim-paybar .btn{flex:0 0 auto!important;width:auto!important}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup{padding-top:60px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .sim-board{grid-template-rows:66px 76px 76px minmax(0,1fr)}",
"#view-sim.sim-phone.sim-landscape .sim-choice-grid{grid-template-columns:repeat(auto-fill,86px)}",
"#view-sim.sim-tablet .z-log .sim-decisionbar:has(.sim-choice-grid){position:fixed;top:8px;right:8px;bottom:8px;width:min(540px,58vw);max-height:none;z-index:160;overflow:auto;background:rgba(24,16,2,.98);border:2px solid #facc15;border-radius:16px;padding:12px}",

"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .your{font-size:11px}",
"#view-sim.sim-phone.sim-landscape .z-turn .btn.primary{font-size:11px;padding:2px 8px}",
"#view-sim.sim-phone.sim-landscape .sim-gigtotal small{font-size:7px;line-height:1}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-trash-meta{top:0;bottom:auto;background:rgba(0,0,0,.82)}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-eddies{align-items:flex-start}",

/* ===== v70 iPhone landscape: niente testi/Gig/Trash tagliati ===== */
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-board{grid-template-rows:84px 82px 82px minmax(0,1fr)}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .sim-board{grid-template-rows:72px 76px 76px minmax(0,1fr)}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-turnbox{grid-template-rows:27px 11px 35px;gap:1px 6px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .your{font-size:11px;letter-spacing:0;padding:2px 3px;white-space:nowrap;overflow:visible;text-overflow:clip}",
"#view-sim.sim-phone.sim-landscape .z-turn .btn.primary{font-size:10.5px;letter-spacing:0;padding:2px 7px;white-space:nowrap}",
"#view-sim.sim-phone.sim-landscape .z-turn .phase{font-size:9px;letter-spacing:.03em}",
"#view-sim.sim-phone.sim-landscape .z-oppfixer{padding:3px 5px;gap:2px;justify-content:flex-start}",
"#view-sim.sim-phone.sim-landscape .z-oppfixer .sim-gigrow{min-height:36px;height:36px;margin:0;overflow:visible}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-gigrow{min-height:35px;height:35px;overflow:visible}",
"#view-sim.sim-phone.sim-landscape .sim-gig.die{width:33px;height:33px;padding:0;gap:0}",
"#view-sim.sim-phone.sim-landscape .sim-gig.die b{font-size:15px;line-height:1}",
"#view-sim.sim-phone.sim-landscape .sim-gig.die small{display:block;font-size:9px;line-height:1.05;font-weight:900}",
"#view-sim.sim-phone.sim-landscape .sim-gig.die.d4{padding-top:7px}",
"#view-sim.sim-phone.sim-landscape .sim-gig.die.d8{padding-bottom:3px}",
"#view-sim.sim-phone.sim-landscape .sim-gig.die.d10,#view-sim.sim-phone.sim-landscape .sim-gig.die.d12{padding-bottom:2px}",
"#view-sim.sim-phone.sim-landscape .sim-gigtotal{display:flex;flex-direction:column;align-items:flex-end;justify-content:center;gap:1px;margin-left:auto;line-height:1;overflow:visible}",
"#view-sim.sim-phone.sim-landscape .sim-gigtotal>b{font-size:14px;line-height:1;white-space:nowrap}",
"#view-sim.sim-phone.sim-landscape .sim-gigtotal>b small{font-size:9px;letter-spacing:.04em}",
"#view-sim.sim-phone.sim-landscape .sim-sc{display:flex;flex-direction:row;align-items:baseline;gap:4px;line-height:1;white-space:nowrap}",
"#view-sim.sim-phone.sim-landscape .sim-sc b{font-size:16px;line-height:1}",
"#view-sim.sim-phone.sim-landscape .sim-sc small{font-size:7.5px;letter-spacing:0;line-height:1;text-transform:uppercase;white-space:nowrap}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta{flex:0 0 34px;height:34px;max-height:34px;margin:0;gap:6px;align-items:center}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-eddieback{height:24px}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-count{display:flex;flex-direction:column;align-items:center;line-height:1}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-count b{font-size:15px;line-height:1}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-count small{font-size:8px;letter-spacing:.04em}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-oppmeta .sim-trashpile{box-sizing:border-box;width:66px;height:34px;max-height:34px;min-width:66px;min-height:34px;border-width:2px;padding:0}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-trash-meta{top:auto;bottom:0;padding:2px 6px;font-size:10px;letter-spacing:.05em;background:rgba(0,0,0,.88)}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-trash-meta span{font-size:16px;line-height:1}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-oppfixer .sim-gigrow{min-height:30px;height:30px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-gig.die{width:29px;height:29px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-oppmeta{flex-basis:30px;height:30px;max-height:30px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .sim-oppmeta .sim-trashpile{height:30px;max-height:30px;min-height:30px}",

/* ===== v71 iPhone: pagamento non coperto, spazio ai lati della mano ===== */
"#view-sim .sim-decisionbar.sim-decisionbar-pay{position:static!important;top:auto!important;right:auto!important;bottom:auto!important;left:auto!important;width:auto!important;max-height:none!important;overflow:visible!important;background:transparent!important;border:0!important;padding:0!important;box-shadow:none!important;pointer-events:none!important}",
"#view-sim .sim-decisionbar.sim-decisionbar-pay .sim-paybar{pointer-events:auto!important}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-board{grid-template-columns:200px minmax(0,1fr) 200px;grid-template-rows:72px 80px 80px minmax(0,1fr);grid-template-areas:'opphand opplegends oppfixer' 'oppfield oppfield oppfield' 'youlegends youfield youfield' 'turn youhand eddies'}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .sim-board{grid-template-rows:62px 70px 70px minmax(0,1fr)}",
"#view-sim.sim-phone.sim-landscape .z-log{grid-area:oppfield;pointer-events:none;background:transparent;border:0;padding:0;overflow:visible;z-index:5}",
"#view-sim.sim-phone.sim-landscape .z-log .sim-decisionbar{pointer-events:auto}",
"#view-sim.sim-phone.sim-landscape .z-log .sim-decisionbar.sim-decisionbar-pay{pointer-events:none!important}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-turnbox{grid-template-rows:24px 10px 34px;gap:1px 5px}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-gigrow{min-height:34px;height:34px}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-gig.die{width:31px;height:31px}",
"#view-sim.sim-phone.sim-landscape .z-eddies{gap:5px;padding:4px 5px}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-eddies{justify-content:center;padding:2px}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-eddieback{width:42px;height:60px;min-width:42px}",
"#view-sim.sim-phone.sim-landscape .sim-deckmeta{flex:0 0 52px}",
"#view-sim.sim-phone.sim-landscape .z-youhand{padding:2px 4px}",
"#view-sim.sim-phone.sim-landscape .sim-fan .sim-card{height:100%;max-height:104px;margin-left:-14px}",
"#view-sim.sim-phone.sim-landscape .sim-fan .sim-card:first-child{margin-left:0}",
"#view-sim.sim-phone.sim-landscape .sim-selldrop{right:6px;bottom:6px;width:200px;height:96px}",
"#view-sim.sim-phone.sim-landscape .sim-fieldrow .sim-card{height:76px}",
"#view-sim.sim-phone.sim-landscape .z-youlegends .sim-legends .sim-card,#view-sim.sim-phone.sim-landscape .z-youlegends .sim-card.facedown{height:76px}",
"#view-sim.sim-phone.sim-landscape .z-opplegends .sim-legends .sim-card,#view-sim.sim-phone.sim-landscape .z-opplegends .sim-card.facedown{height:64px}",
"#view-sim.sim-phone.sim-landscape .z-oppfixer .sim-gigrow{min-height:32px;height:32px}",
"#view-sim.sim-phone.sim-landscape .z-oppfixer .sim-gig.die{width:30px;height:30px}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta{flex-basis:30px;height:30px;max-height:30px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-oppmeta .sim-trashpile{height:30px;max-height:30px;min-height:30px}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-turnbox{grid-template-rows:30px 12px 36px}",
"#view-sim.sim-phone.sim-landscape .z-turn .btn.primary{min-height:28px;height:28px;padding:1px 8px;font-size:10px}",
"#view-sim.sim-phone.sim-landscape .z-turn .phase{line-height:12px}",
/* ===== v73 iPhone landscape: Legend sopra Eddies, turno/Gig in alto allargati ===== */
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-board{grid-template-columns:236px minmax(0,1fr) 216px;grid-template-rows:86px 72px 78px minmax(0,1fr);grid-template-areas:'turn opplegends oppfixer' 'opphand oppfield oppfield' 'youfield youfield youlegends' 'youhand youhand eddies';gap:4px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .sim-board{grid-template-rows:78px 66px 72px minmax(0,1fr)}",
"#view-sim.sim-phone.sim-landscape .z-turn{padding:5px 7px}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-turnbox{grid-template-columns:minmax(0,1fr) auto;grid-template-rows:32px 13px 38px;gap:1px 7px}",
"#view-sim.sim-phone.sim-landscape .z-turn .your{font-size:14px;letter-spacing:.02em;padding:3px 5px;white-space:nowrap;overflow:visible}",
"#view-sim.sim-phone.sim-landscape .z-turn .btn.primary{min-height:32px;height:32px;font-size:11.5px;padding:2px 10px}",
"#view-sim.sim-phone.sim-landscape .z-turn .phase{font-size:10px;line-height:13px}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-gigrow{min-height:38px;height:38px;gap:6px}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-gig.die{width:36px;height:36px}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-gig.die b{font-size:17px}",
"#view-sim.sim-phone.sim-landscape .z-oppfixer{padding:5px 6px;gap:3px}",
"#view-sim.sim-phone.sim-landscape .z-oppfixer .sim-gigrow{min-height:38px;height:38px;gap:6px}",
"#view-sim.sim-phone.sim-landscape .z-oppfixer .sim-gig.die{width:36px;height:36px}",
"#view-sim.sim-phone.sim-landscape .z-oppfixer .sim-gig.die b{font-size:17px}",
"#view-sim.sim-phone.sim-landscape .sim-gigtotal>b{font-size:16px}",
"#view-sim.sim-phone.sim-landscape .sim-sc b{font-size:18px}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta{flex-basis:32px;height:32px;max-height:32px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-oppmeta .sim-trashpile{width:68px;height:32px;max-height:32px;min-height:32px}",
"#view-sim.sim-phone.sim-landscape .z-opphand .sim-fan.opp .sim-back{height:60px}",
"#view-sim.sim-phone.sim-landscape .z-opplegends .sim-legends .sim-card,#view-sim.sim-phone.sim-landscape .z-opplegends .sim-card.facedown{height:74px}",
"#view-sim.sim-phone.sim-landscape .sim-fieldrow .sim-card{height:68px}",
"#view-sim.sim-phone.sim-landscape .z-youlegends{padding:4px 5px}",
"#view-sim.sim-phone.sim-landscape .z-youlegends .sim-legends{gap:6px}",
"#view-sim.sim-phone.sim-landscape .z-youlegends .sim-legends .sim-card,#view-sim.sim-phone.sim-landscape .z-youlegends .sim-card.facedown{height:70px}",
"#view-sim.sim-phone.sim-landscape .z-eddies{gap:5px;padding:5px 6px;align-items:center}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-eddies{justify-content:flex-start;gap:2px;padding:2px;overflow:hidden}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-eddieback{width:40px;height:58px;min-width:0;flex:0 1 40px}",
"#view-sim.sim-phone.sim-landscape .sim-deckmeta{flex:0 0 54px}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-trashpile{width:54px;height:50px}",
"#view-sim.sim-phone.sim-landscape .sim-fan .sim-card{max-height:98px}",
"#view-sim.sim-phone.sim-landscape .sim-selldrop{right:6px;bottom:6px;width:216px;height:96px}",
"#view-sim.sim-paying .z-eddies{outline:2px solid rgba(252,238,10,.85);outline-offset:-2px;cursor:pointer}",
"#view-sim.sim-paying .z-youlegends{outline:2px solid rgba(103,232,249,.55);outline-offset:-2px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup{padding-top:74px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .sim-board{grid-template-rows:72px 62px 70px minmax(0,1fr)}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-turn .sim-turnbox{grid-template-rows:25px 10px 30px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-turn .your{font-size:12.5px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-turn .sim-gigrow{min-height:30px;height:30px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-turn .sim-gig.die,#view-sim.sim-phone.sim-landscape.sim-paying .z-oppfixer .sim-gig.die{width:30px;height:30px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-oppfixer .sim-gigrow{min-height:32px;height:32px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-youlegends .sim-legends .sim-card,#view-sim.sim-phone.sim-landscape.sim-paying .z-youlegends .sim-card.facedown{height:62px}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-eddieback.pay-sel{transform:none}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-eddies{padding:6px 4px 2px 6px}",
/* ===== v74 iPhone landscape: struttura v71, Unit piu basse, turno/Gig piu alti ===== */
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-board{grid-template-columns:200px minmax(0,1fr) 200px;grid-template-rows:86px 62px 62px minmax(0,1fr);grid-template-areas:'opphand opplegends oppfixer' 'oppfield oppfield oppfield' 'youlegends youfield youfield' 'turn youhand eddies';gap:4px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup{padding-top:74px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .sim-board{grid-template-rows:76px 56px 56px minmax(0,1fr)}",
"#view-sim.sim-phone.sim-landscape .z-log{grid-area:oppfield;pointer-events:none;background:transparent;border:0;padding:0;overflow:visible;z-index:5}",
"#view-sim.sim-phone.sim-landscape .z-log .sim-decisionbar{pointer-events:auto}",
"#view-sim.sim-phone.sim-landscape .z-log .sim-decisionbar.sim-decisionbar-pay{pointer-events:none!important}",
/* Aree Unit ridotte in verticale: carte campo piu piccole, leggibili e tappabili */
"#view-sim.sim-phone.sim-landscape .sim-fieldrow{gap:6px;align-items:center}",
"#view-sim.sim-phone.sim-landscape .sim-fieldrow .sim-card{height:56px}",
"#view-sim.sim-phone.sim-landscape .z-youlegends .sim-legends .sim-card,#view-sim.sim-phone.sim-landscape .z-youlegends .sim-card.facedown{height:56px}",
"#view-sim.sim-phone.sim-landscape .z-opplegends .sim-legends .sim-card,#view-sim.sim-phone.sim-landscape .z-opplegends .sim-card.facedown{height:74px}",
"#view-sim.sim-phone.sim-landscape .z-opphand .sim-fan.opp .sim-back{height:64px}",
/* Turno/Gig Roberto: riga bassa piu alta, testi e dadi ingranditi */
"#view-sim.sim-phone.sim-landscape .z-turn{padding:5px 6px}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-turnbox{grid-template-columns:minmax(0,1fr) auto;grid-template-rows:34px 14px 44px;gap:2px 6px;height:100%}",
"#view-sim.sim-phone.sim-landscape .z-turn .your{font-size:13.5px;letter-spacing:.01em;padding:3px 5px;white-space:nowrap;overflow:visible;text-overflow:clip}",
"#view-sim.sim-phone.sim-landscape .z-turn .btn.primary{min-height:34px;height:34px;font-size:11.5px;padding:2px 9px;white-space:nowrap}",
"#view-sim.sim-phone.sim-landscape .z-turn .phase{font-size:10.5px;line-height:14px;letter-spacing:.02em}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-gigrow{min-height:44px;height:44px;gap:6px;overflow:visible}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-gig.die{width:40px;height:40px}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-gig.die b{font-size:19px}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-gig.die small{font-size:9.5px}",
/* Gig avversario: riga alta piu alta, dadi e totali ingranditi */
"#view-sim.sim-phone.sim-landscape .z-oppfixer{padding:5px 6px;gap:3px;justify-content:flex-start}",
"#view-sim.sim-phone.sim-landscape .z-oppfixer .sim-gigrow{min-height:42px;height:42px;gap:6px;overflow:visible}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-oppfixer .sim-gig.die{width:39px;height:39px}",
"#view-sim.sim-phone.sim-landscape .z-oppfixer .sim-gig.die b{font-size:18px}",
"#view-sim.sim-phone.sim-landscape .z-oppfixer .sim-gig.die small{font-size:9.5px}",
"#view-sim.sim-phone.sim-landscape .sim-gigtotal>b{font-size:17px}",
"#view-sim.sim-phone.sim-landscape .sim-sc b{font-size:19px}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta{flex-basis:34px;height:34px;max-height:34px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-oppmeta .sim-trashpile{width:68px;height:34px;max-height:34px;min-height:34px}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-trash-meta{font-size:10px}",
/* Mano/Eddies come v71, con piu respiro verticale */
"#view-sim.sim-phone.sim-landscape .z-youhand{padding:3px 5px}",
"#view-sim.sim-phone.sim-landscape .sim-fan .sim-card{height:100%;max-height:112px;margin-left:-14px}",
"#view-sim.sim-phone.sim-landscape .z-eddies{gap:5px;padding:5px 6px;align-items:center}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-eddies{justify-content:center;gap:3px;padding:4px 2px;overflow:hidden}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-eddieback{width:42px;height:62px;min-width:0;flex:0 1 42px}",
"#view-sim.sim-phone.sim-landscape .sim-deckmeta{flex:0 0 52px}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-trashpile{width:54px;height:54px}",
"#view-sim.sim-phone.sim-landscape .sim-selldrop{right:6px;bottom:6px;width:200px;height:110px}",
/* Pagamento: stessa logica tap-zona v73, geometria v71 compatta */
"#view-sim.sim-phone.sim-landscape.sim-paying .z-turn .sim-turnbox{grid-template-rows:30px 12px 38px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-turn .your{font-size:12.5px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-turn .sim-gigrow{min-height:38px;height:38px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .z-turn .sim-gig.die{width:35px;height:35px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-oppfixer .sim-gigrow{min-height:34px;height:34px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .z-oppfixer .sim-gig.die{width:32px;height:32px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-oppmeta{flex-basis:30px;height:30px;max-height:30px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .sim-oppmeta .sim-trashpile{height:30px;max-height:30px;min-height:30px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-fieldrow .sim-card{height:50px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-youlegends .sim-legends .sim-card,#view-sim.sim-phone.sim-landscape.sim-paying .z-youlegends .sim-card.facedown{height:50px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-opplegends .sim-legends .sim-card,#view-sim.sim-phone.sim-landscape.sim-paying .z-opplegends .sim-card.facedown{height:66px}",
/* ===== v75 iPhone landscape: Unit centrali ridotte da entrambi i lati =====
   Bot: Eddies sinistra (verticale) | mano+Legend centro | turno/Gig destra (verticale)
   Tu:  turno sinistra (verticale) | Unit+mano centro | Legend sopra Eddies destra */
"#view-sim .sim-opp-turnlabel,#view-sim .sim-bot-eddies-count{display:none}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-board{grid-template-columns:148px minmax(0,1fr) minmax(0,1fr) 226px;grid-template-rows:66px 60px 60px minmax(0,1fr);grid-template-areas:'oppeddies opphand opplegends oppfixer' 'oppeddies oppfield oppfield oppfixer' 'turn youfield youfield youlegends' 'turn youhand youhand eddies';gap:4px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .sim-board{grid-template-rows:58px 54px 54px minmax(0,1fr)}",
"#view-sim.sim-phone.sim-landscape .z-log{grid-area:oppfield;pointer-events:none;background:transparent;border:0;padding:0;overflow:visible;z-index:5}",
"#view-sim.sim-phone.sim-landscape .z-log .sim-decisionbar{pointer-events:auto}",
"#view-sim.sim-phone.sim-landscape .z-log .sim-decisionbar.sim-decisionbar-pay{pointer-events:none!important}",
/* Bot sinistra: Eddies verticali con conteggio, mazzo/Trash in fondo */
"#view-sim.sim-phone.sim-landscape .z-oppfixer{display:contents}",
"#view-sim.sim-phone.sim-landscape .z-oppfixer .sim-fixerrow{display:none!important}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta{grid-area:oppeddies;flex:none;height:auto;max-height:none;display:flex;flex-wrap:wrap;align-content:flex-start;align-items:center;gap:5px 7px;padding:6px 7px;border:1.5px solid rgba(34,211,238,.38);border-radius:10px;background:rgba(6,24,38,.58);overflow:hidden}",
"#view-sim.sim-phone.sim-landscape .sim-bot-eddies-count{display:flex;flex-direction:column;line-height:1;color:#a5f3fc;flex:0 0 auto}",
"#view-sim.sim-phone.sim-landscape .sim-bot-eddies-count b{font-size:21px;color:#fff;line-height:1}",
"#view-sim.sim-phone.sim-landscape .sim-bot-eddies-count small{font-size:8.5px;letter-spacing:.06em;text-transform:uppercase;white-space:nowrap}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-eddies{flex:1 1 60px;min-width:0;display:flex;flex-wrap:wrap;gap:3px;align-items:center;overflow:hidden}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-eddieback{height:30px;width:21px;margin:0;border-radius:3px}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-count{display:flex;flex-direction:column;align-items:center;line-height:1;margin:0}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-count b{font-size:16px;line-height:1}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-count small{font-size:8px;letter-spacing:.05em}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-oppmeta .sim-trashpile{width:62px;height:38px;max-height:38px;min-width:62px;min-height:38px;margin-left:auto}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-trash-meta{font-size:9px;padding:2px 5px}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-trash-meta span{font-size:14px}",
/* Bot destra: turno/Gig verticali */
"#view-sim.sim-phone.sim-landscape .z-oppfixer .sim-gigrow{grid-area:oppfixer;height:auto;min-height:0;display:flex;flex-wrap:wrap;align-content:flex-start;align-items:center;gap:5px;margin:0;padding:6px 7px;border:1.5px solid rgba(34,211,238,.38);border-radius:10px;background:rgba(6,24,38,.58);overflow:hidden}",
"#view-sim.sim-phone.sim-landscape .sim-opp-turnlabel{display:flex;flex-direction:column;flex:1 0 100%;line-height:1.1;color:#a5f3fc;font-size:13px;font-weight:900;letter-spacing:.03em;white-space:nowrap}",
"#view-sim.sim-phone.sim-landscape .sim-opp-turnlabel small{font-size:9.5px;font-weight:700;color:#7dd3fc;letter-spacing:.05em;text-transform:uppercase}",
"#view-sim.sim-phone.sim-landscape .z-oppfixer .sim-gig.die{width:34px;height:34px}",
"#view-sim.sim-phone.sim-landscape .z-oppfixer .sim-gig.die b{font-size:16px}",
"#view-sim.sim-phone.sim-landscape .sim-gigtotal{margin-left:auto}",
/* Bot centro: mano e Legend in alto, Unit sotto ristrette */
"#view-sim.sim-phone.sim-landscape .z-opphand .sim-fan.opp{justify-content:center}",
"#view-sim.sim-phone.sim-landscape .z-opphand .sim-fan.opp .sim-back{height:56px;margin-left:-18px}",
"#view-sim.sim-phone.sim-landscape .z-opphand .sim-fan.opp .sim-back:first-child{margin-left:0}",
"#view-sim.sim-phone.sim-landscape .sim-opphand-count{margin-left:8px}",
"#view-sim.sim-phone.sim-landscape .z-opplegends .sim-legends .sim-card,#view-sim.sim-phone.sim-landscape .z-opplegends .sim-card.facedown{height:58px}",
"#view-sim.sim-phone.sim-landscape .sim-fieldrow .sim-card{height:54px}",
/* Giocatore sinistra: turno verticale */
"#view-sim.sim-phone.sim-landscape .z-turn{padding:6px 7px}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-turnbox{display:flex;flex-direction:column;align-items:stretch;justify-content:flex-start;gap:5px;height:100%}",
"#view-sim.sim-phone.sim-landscape .z-turn .your{font-size:14px;letter-spacing:.02em;padding:4px 5px;text-align:center;white-space:nowrap;overflow:visible;text-overflow:clip}",
"#view-sim.sim-phone.sim-landscape .z-turn .phase{font-size:9.5px;line-height:1.25;letter-spacing:.03em;text-align:center;white-space:normal;overflow:visible}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-turnbox>div:has(>.btn.primary){display:flex}",
"#view-sim.sim-phone.sim-landscape .z-turn .btn.primary{flex:1;min-height:38px;height:38px;font-size:12px;padding:3px 8px;white-space:nowrap}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-gigrow{flex-wrap:wrap;height:auto;min-height:0;gap:5px;margin-top:auto;overflow:visible}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-gig.die{width:36px;height:36px}",
"#view-sim.sim-phone.sim-landscape .z-turn .sim-gig.die b{font-size:17px}",
/* Giocatore destra: Legend sopra Eddies */
"#view-sim.sim-phone.sim-landscape .z-youlegends{padding:4px 6px}",
"#view-sim.sim-phone.sim-landscape .z-youlegends .sim-legends{gap:7px}",
"#view-sim.sim-phone.sim-landscape .z-youlegends .sim-legends .sim-card,#view-sim.sim-phone.sim-landscape .z-youlegends .sim-card.facedown{height:54px}",
"#view-sim.sim-phone.sim-landscape .z-eddies{gap:5px;padding:5px 6px;align-items:center}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-eddies{justify-content:flex-start;gap:3px;padding:4px 2px;overflow:hidden}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-eddieback{width:40px;height:58px;flex:0 1 40px}",
"#view-sim.sim-phone.sim-landscape .sim-deckmeta{flex:0 0 52px}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-trashpile{width:54px;height:52px}",
"#view-sim.sim-phone.sim-landscape .sim-selldrop{right:6px;bottom:6px;width:226px;height:104px}",
/* Mano centrale grande */
"#view-sim.sim-phone.sim-landscape .z-youhand{padding:3px 5px}",
"#view-sim.sim-phone.sim-landscape .sim-fan{justify-content:center}",
"#view-sim.sim-phone.sim-landscape .sim-fan .sim-card{height:100%;max-height:108px;margin-left:-14px}",
"#view-sim.sim-phone.sim-landscape .sim-fan .sim-card:first-child{margin-left:0}",
/* Pagamento: stessa logica, geometria v75 compatta */
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-fieldrow .sim-card{height:48px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-youlegends .sim-legends .sim-card,#view-sim.sim-phone.sim-landscape.sim-paying .z-youlegends .sim-card.facedown{height:48px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-opplegends .sim-legends .sim-card,#view-sim.sim-phone.sim-landscape.sim-paying .z-opplegends .sim-card.facedown{height:52px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-opphand .sim-fan.opp .sim-back{height:50px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-oppmeta .sim-eddieback{height:26px;width:19px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .sim-oppmeta .sim-trashpile{height:34px;max-height:34px;min-height:34px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-oppfixer .sim-gig.die{width:30px;height:30px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .z-turn .sim-gig.die{width:32px;height:32px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-turn .your{font-size:13px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-turn .btn.primary{min-height:34px;height:34px}",
/* v75 fix: turnbox giocatore in colonna, meta bot in griglia senza trabocchi */
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-turnbox{display:flex;flex-direction:column;align-items:stretch;justify-content:flex-start;gap:5px;height:100%;width:100%}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .your{flex:0 0 auto;width:100%;box-sizing:border-box}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .phase{flex:0 0 auto;width:100%}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-turnbox>div:has(>.btn.primary){flex:0 0 auto;width:100%}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-gigrow{flex:0 0 auto;width:100%;box-sizing:border-box}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-oppmeta{display:grid;grid-template-columns:auto minmax(0,1fr);grid-template-rows:auto auto;align-content:space-between;align-items:center;gap:6px 8px}",
"#view-sim.sim-phone.sim-landscape .sim-bot-eddies-count{grid-row:1;grid-column:1}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-eddies{grid-row:1;grid-column:2;flex:none}",
"#view-sim.sim-phone.sim-landscape .sim-oppmeta .sim-count{grid-row:2;grid-column:1;justify-self:center}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-oppmeta .sim-trashpile{grid-row:2;grid-column:2;justify-self:end;margin:0}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .sim-oppmeta{gap:3px 6px;padding:4px 6px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-bot-eddies-count b{font-size:17px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-oppmeta .sim-eddieback{height:21px;width:15px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .sim-oppmeta .sim-trashpile{height:28px;max-height:28px;min-height:28px;width:56px;min-width:56px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-oppmeta .sim-count b{font-size:13px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .z-turn .sim-gigrow{flex-wrap:nowrap;gap:4px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .z-turn .sim-gig.die{width:29px;height:29px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-turn .sim-gigtotal>b{font-size:13px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-turn .sim-sc b{font-size:14px}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .sim-oppmeta{height:auto;max-height:none;flex-basis:auto;align-self:stretch}",
"#view-sim.sim-phone.sim-landscape.sim-paying .z-oppfixer .sim-gigrow{height:auto;min-height:0;align-self:stretch}",

/* ===== v77 Gig oro/rosa: contrasto su fondo azzurro, niente verde giocatore ===== */
"#view-sim .sim-gig.die.owner-you{background:linear-gradient(145deg,#fff7ae,#facc15 55%,#b45309)!important;color:#231a00!important;border:2px solid #fde68a!important}",
"#view-sim .sim-gig.die.owner-bot{background:linear-gradient(145deg,#ffe4f1,#f472b6 55%,#be185d)!important;color:#30001a!important;border:2px solid #f9a8d4!important}",
".sim-flydie.owner-you{background:linear-gradient(145deg,#fff7ae,#facc15 55%,#b45309)!important;color:#231a00!important;border-color:#fde68a!important}",
".sim-flydie.owner-bot{background:linear-gradient(145deg,#ffe4f1,#f472b6 55%,#be185d)!important;color:#30001a!important;border-color:#f9a8d4!important}",
"#view-sim .sim-gig.die small{display:block!important;font-size:8px;line-height:1;font-weight:900;opacity:.78;color:inherit!important}",
"#view-sim .sim-gig-ownerlabel{flex:1 0 100%;font-size:11px;font-weight:950;letter-spacing:.08em;text-transform:uppercase;line-height:1.1}",
"#view-sim .sim-gig-ownerlabel.you{color:#fde68a}#view-sim .sim-gig-ownerlabel.bot{color:#f9a8d4}",
"#view-sim .sim-gig-groups{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin:8px 0}",
"#view-sim .sim-gig-group{border:1.5px solid rgba(255,255,255,.22);border-radius:14px;padding:8px;background:rgba(0,0,0,.28)}",
"#view-sim .sim-gig-group.you{border-color:rgba(250,204,21,.85)}#view-sim .sim-gig-group.bot{border-color:rgba(236,72,153,.8)}",
"#view-sim .sim-gig-group h4{margin:0 0 7px;font-size:14px;letter-spacing:.06em;text-transform:uppercase}",
"#view-sim .sim-gig-group.you h4{color:#fde68a}#view-sim .sim-gig-group.bot h4{color:#f9a8d4}",
"#view-sim .sim-gig-options{display:flex;flex-wrap:wrap;gap:8px}",
"#view-sim .sim-gig-choice{display:flex;flex-direction:column;align-items:center;gap:4px;min-width:76px;padding:8px 6px;border-radius:13px;border:1.5px solid rgba(255,255,255,.35);background:rgba(8,47,73,.55);color:#fff;font-weight:850;cursor:pointer}",
"#view-sim .sim-gig-choice.selected{outline:3px solid #fcee0a;outline-offset:1px}",
"#view-sim .sim-gig-choice .sim-gig.die{width:58px;height:58px;flex:0 0 auto}",
"#view-sim .sim-gig-choice .sim-gig.die b{font-size:27px;line-height:1}",
"#view-sim .sim-gig-choice small{font-size:11px;line-height:1.15;text-align:center}",
"#view-sim .sim-gig-adjustrow{display:flex;align-items:center;flex-wrap:wrap;gap:7px;margin:7px 0}",
"#view-sim .sim-gig-adjustrow .sim-gig.die{width:52px;height:52px;flex:0 0 auto}",
"#view-sim .sim-gig-adjustrow .sim-gig.die b{font-size:24px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .your{font-size:12.5px;letter-spacing:0;padding:4px 2px;white-space:normal;line-height:1.1}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .phase{font-size:9px;letter-spacing:.01em;white-space:normal;overflow:visible;text-overflow:clip;line-height:1.25}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-gigrow{gap:4px;align-content:flex-start}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-gig.die{width:34px;height:34px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-oppfixer .sim-gigrow{gap:4px;align-content:flex-start}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-oppfixer .sim-gig.die{width:34px;height:34px}",
"#view-sim .sim-stage.mockup .sim-fieldrow .powbadge,#view-sim .sim-stage.mockup .sim-legends .powbadge{top:auto;bottom:3px;right:3px;z-index:8;font-size:16px;font-weight:950;padding:1px 7px;border-width:2px;background:#020617;color:#fff}",
"#view-sim .sim-stage.mockup .sim-card.spent .powbadge{transform:rotate(-90deg);transform-origin:center;bottom:12px;right:-4px}",
"#view-sim .sim-stage.mockup .sim-card.spent{filter:brightness(.68) saturate(.72)}",
"#view-sim .sim-stage.mockup .sim-card .gearmeta{position:absolute;left:2px;bottom:3px;z-index:7;max-width:72%;font-size:8px;line-height:1.1;background:rgba(2,6,23,.88);border-radius:5px;padding:2px 4px;color:#fde68a}",
"@media (max-width:700px){#view-sim .sim-gig-groups{grid-template-columns:1fr}}",

"#view-sim .sim-stage.mockup .powbadge{width:max-content!important;max-width:64px;left:auto!important;display:inline-flex!important;align-items:center;justify-content:center;white-space:nowrap;overflow:hidden}",
"#view-sim .sim-stage.mockup .sim-fieldrow .powbadge,#view-sim .sim-stage.mockup .sim-legends .powbadge{font-size:13px;padding:1px 5px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn{overflow:hidden}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-turnbox{width:100%!important;max-width:100%;min-width:0;box-sizing:border-box;transform:none!important}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .your,#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .phase{width:100%;max-width:100%;box-sizing:border-box}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-gigrow{display:grid;grid-template-columns:repeat(3,34px);justify-content:space-between;width:100%;box-sizing:border-box}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-gig-ownerlabel{grid-column:1/-1}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-gigtotal{grid-column:1/-1;margin:0;display:flex;justify-content:space-between;align-items:center;width:100%}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-oppfixer .sim-gigrow{display:grid;grid-template-columns:repeat(3,34px) 1fr;justify-content:start;width:100%;box-sizing:border-box}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-oppfixer .sim-gigtotal{grid-column:4;grid-row:2/4;margin:0;align-self:center}",
"#view-sim .sim-decisionbar .sim-source-card small{max-height:30px;overflow:hidden}",
"#view-sim .sim-decisionbar .sim-gig-choice{min-width:68px;padding:5px 4px}",
"#view-sim .sim-decisionbar .sim-gig-choice .sim-gig.die{width:46px;height:46px}",
"#view-sim .sim-decisionbar .sim-gig-choice .sim-gig.die b{font-size:22px}",
"#view-sim .sim-decisionbar .sim-gig-group{padding:6px}",
"#view-sim .sim-decisionbar .sim-gig-groups{gap:7px;margin:5px 0}",

"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-turnbox,#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .your,#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .phase,#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-gigrow{min-width:0!important;max-width:100%!important}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-gigrow{grid-template-columns:repeat(3,minmax(0,1fr));gap:3px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-gig.die{width:32px;height:32px;justify-self:center}",
"#view-sim .sim-stage.mockup .sim-fieldrow .powbadge,#view-sim .sim-stage.mockup .sim-legends .powbadge{left:50%!important;right:auto!important;transform:translateX(-50%);font-size:11px;padding:0 4px;max-width:96%}",
"#view-sim .sim-stage.mockup .sim-card.spent .powbadge{transform:translateX(-50%) rotate(-90deg);bottom:10px}",
"#view-sim.sim-tablet .sim-stage.mockup .sim-gigrow{height:auto;min-height:64px;flex-wrap:wrap;align-content:flex-start;gap:6px;overflow:visible}",
"#view-sim.sim-tablet .sim-stage.mockup .sim-gig.die{width:44px;height:44px;flex:0 0 auto}",
"#view-sim.sim-tablet .sim-stage.mockup .sim-gig.die b{font-size:20px}",
"#view-sim.sim-tablet .sim-stage.mockup .z-turn .sim-gigrow{margin-top:8px}",
"#view-sim.sim-tablet .sim-stage.mockup .z-oppfixer{display:flex;flex-direction:column;gap:4px;overflow:hidden}",
"#view-sim.sim-tablet .sim-stage.mockup .z-oppfixer .sim-fixerrow{height:auto;flex:0 0 auto}",
"#view-sim.sim-tablet .sim-stage.mockup .sim-oppmeta{height:auto;flex:0 0 auto}",

"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-turnbox{align-items:stretch!important}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-turnbox>*{align-self:stretch!important;width:100%!important;max-width:100%!important;box-sizing:border-box}",
"#view-sim .sim-stage.mockup .z-log .sim-decisionbar{position:relative;z-index:200}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-log .sim-decisionbar{position:fixed;z-index:200}",
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup .sim-gig.die{width:36px;height:36px}",
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup .z-turn .sim-gigrow{display:flex;flex-wrap:wrap;gap:4px}",
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup .z-turn .sim-gigtotal{flex:1 0 100%;display:flex;justify-content:space-between;margin:0}",
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup .sim-fieldrow .sim-card{height:min(92%,190px)}",
"#view-sim.sim-tablet .sim-stage.mockup .z-turn .sim-gigtotal{display:flex;justify-content:space-between;align-items:center;width:100%}",

"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-turnbox{flex-wrap:nowrap!important;justify-content:flex-start!important}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-turnbox>*{flex:0 0 auto!important}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-gigrow{margin-top:auto!important}",
"#view-sim.sim-tablet .sim-stage.mockup .z-log .sim-decisionbar:has(.sim-gig-groups){position:fixed;left:8%;right:8%;top:6%;bottom:6%;z-index:220;overflow:auto;background:rgba(24,16,2,.98);border:2px solid #facc15;border-radius:16px;padding:14px;box-shadow:0 18px 50px rgba(0,0,0,.75)}",
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup .sim-fieldrow{gap:4px;overflow:hidden}",
"#view-sim.sim-tablet.sim-portrait .sim-stage.mockup .sim-fieldrow .sim-card{height:min(88%,160px)}",

"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-fieldrow .powbadge,#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-legends .powbadge{font-size:10px;padding:0 3px;letter-spacing:0}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-gig.die{width:30px;height:30px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .btn.primary{min-height:34px;height:34px}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .z-turn .sim-gigtotal{line-height:1}",

/* ===== v78 iPhone: Eddies non stretchati, overlay sopra ATK, Unit più alte ===== */
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-board{grid-template-rows:58px 72px 72px minmax(0,1fr)}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .sim-board{grid-template-rows:54px 66px 66px minmax(0,1fr)}",
"#view-sim.sim-phone.sim-landscape .sim-stage.mockup .sim-fieldrow .sim-card{height:66px;aspect-ratio:63/88;width:auto;flex:0 0 auto}",
"#view-sim.sim-phone.sim-landscape.sim-paying .sim-stage.mockup .sim-fieldrow .sim-card{height:60px}",
"#view-sim.sim-phone.sim-landscape .z-youhand .sim-fan .sim-card{height:100%;max-height:88px;aspect-ratio:63/88;width:auto}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-eddies{justify-content:flex-start;gap:0;overflow:hidden;padding:4px 2px}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-eddieback{width:38px;height:54px;min-width:38px;aspect-ratio:63/88;flex:0 0 38px;margin-left:-7px;align-self:center;max-height:54px}",
"#view-sim.sim-phone.sim-landscape .z-eddies .sim-eddieback:first-child{margin-left:0}",
"#view-sim .sim-oppmeta .sim-eddieback{aspect-ratio:63/88;flex:0 0 auto}",
"#view-sim .sim-stage.mockup .powbadge{z-index:1!important}",
"#view-sim .sim-stage.mockup .z-log:has(.sim-decisionbar:not(.sim-decisionbar-pay)){z-index:240!important}",
"#view-sim .sim-stage.mockup .z-log .sim-decisionbar:not(.sim-decisionbar-pay){z-index:240!important;background:rgba(24,16,2,.99)!important}",
"#view-sim .sim-modal{z-index:250!important}",
"#view-sim .sim-drawer{z-index:230!important}",
"#view-sim.sim-phone.sim-landscape .z-sel:has(.sim-selectionpanel){z-index:230!important}",
"#view-sim.sim-tablet .sim-stage.mockup .z-log:has(.sim-decisionbar:not(.sim-decisionbar-pay)){z-index:240!important}",
"#view-sim.sim-tablet .z-eddies .sim-eddieback{aspect-ratio:63/88;flex:0 0 auto}",

"#view-sim.sim-tablet.sim-landscape .z-eddies{overflow:hidden}",
"#view-sim.sim-tablet.sim-landscape .z-eddies .sim-eddies{overflow:hidden;gap:0;justify-content:flex-start;padding-left:22px}",
"#view-sim.sim-tablet.sim-landscape .z-eddies .sim-eddieback{height:96px;width:auto;max-height:96px;margin-left:-18px;align-self:center}",
"#view-sim.sim-tablet.sim-landscape .z-eddies .sim-eddieback:first-child{margin-left:0}",
"#view-sim.sim-tablet.sim-landscape .sim-stage.mockup .z-youlegends .sim-legends .sim-card{height:110px!important;max-height:110px;width:auto;aspect-ratio:63/88}",
/* ===== v79: niente simbolo eurodollari sulle carte; iPad landscape organizzato ===== */
"#view-sim .sim-card .selltab{top:2px;right:2px;transform:none;font-size:9px;letter-spacing:.06em;padding:1px 5px;border-radius:999px;z-index:9}",
"#view-sim.sim-tablet.sim-landscape .sim-stage.mockup{padding:8px;gap:6px}",
"#view-sim.sim-tablet.sim-landscape .sim-phonetools{display:flex;flex:0 0 38px;gap:6px;justify-content:flex-end;align-items:center}",
"#view-sim.sim-tablet.sim-landscape .sim-phonetools .btn{width:48px;height:36px;min-height:36px;min-width:48px;padding:2px;font-size:17px;border-radius:999px}",
"#view-sim.sim-tablet.sim-landscape .sim-stage.mockup .sim-board{grid-template-columns:232px minmax(0,1fr) minmax(0,1fr) 308px;grid-template-rows:148px 188px 188px minmax(0,1fr);grid-template-areas:'oppeddies opphand opplegends oppfixer' 'oppeddies oppfield oppfield oppfixer' 'turn youfield youfield youlegends' 'turn youhand youhand eddies';gap:8px}",
"#view-sim.sim-tablet.sim-landscape .z-opphand{grid-area:opphand}#view-sim.sim-tablet.sim-landscape .z-opplegends{grid-area:opplegends}#view-sim.sim-tablet.sim-landscape .z-oppfield{grid-area:oppfield}#view-sim.sim-tablet.sim-landscape .z-turn{grid-area:turn}#view-sim.sim-tablet.sim-landscape .z-youfield{grid-area:youfield}#view-sim.sim-tablet.sim-landscape .z-youlegends{grid-area:youlegends}#view-sim.sim-tablet.sim-landscape .z-youhand{grid-area:youhand}#view-sim.sim-tablet.sim-landscape .z-eddies{grid-area:eddies}",
"#view-sim.sim-tablet.sim-landscape .z-partita{display:none!important}",
"#view-sim.sim-tablet.sim-landscape .z-log{grid-area:oppfield;pointer-events:none;background:transparent;border:0;padding:0;overflow:visible;z-index:5}",
"#view-sim.sim-tablet.sim-landscape .z-log .sim-log{display:none!important}",
"#view-sim.sim-tablet.sim-landscape .z-log .sim-decisionbar{pointer-events:auto}",
"#view-sim.sim-tablet.sim-landscape .z-log .sim-decisionbar:not(.sim-decisionbar-pay){position:fixed;left:16%;right:16%;top:10%;bottom:auto;max-height:80%;overflow:auto;touch-action:pan-y;z-index:240;padding:14px;border:2px solid #facc15;border-radius:16px;box-shadow:0 18px 50px rgba(0,0,0,.75)}",
"#view-sim.sim-tablet.sim-landscape .z-sel{display:none!important}",
"#view-sim.sim-tablet.sim-landscape .z-sel:has(.sim-selectionpanel){display:block!important;position:fixed;top:52px;right:8px;bottom:8px;width:min(380px,38vw);z-index:230;overflow:auto;touch-action:pan-y;background:rgba(3,14,24,.98);border:2px solid #f472b6;border-radius:16px;padding:14px;box-shadow:0 18px 50px rgba(0,0,0,.75)}",
"#view-sim.sim-tablet.sim-landscape .sim-paybar{top:52px!important;left:248px!important;right:324px!important;width:auto!important}",
/* Bot sinistra: Eddies verticali con conteggio, mazzo/Trash in fondo */
"#view-sim.sim-tablet.sim-landscape .z-oppfixer{display:contents}",
"#view-sim.sim-tablet.sim-landscape .z-oppfixer .sim-fixerrow{display:none!important}",
"#view-sim.sim-tablet.sim-landscape .sim-oppmeta{grid-area:oppeddies;height:auto;max-height:none;display:flex;flex-direction:column;align-items:stretch;gap:10px;padding:12px;border:1.5px solid rgba(34,211,238,.38);border-radius:16px;background:rgba(6,24,38,.58);overflow:hidden}",
"#view-sim.sim-tablet.sim-landscape .sim-bot-eddies-count{display:flex;align-items:baseline;gap:8px;line-height:1;color:#a5f3fc}",
"#view-sim.sim-tablet.sim-landscape .sim-bot-eddies-count b{font-size:34px;color:#fff;line-height:1}",
"#view-sim.sim-tablet.sim-landscape .sim-bot-eddies-count small{font-size:12px;letter-spacing:.08em;text-transform:uppercase}",
"#view-sim.sim-tablet.sim-landscape .sim-oppmeta .sim-eddies{display:flex;flex-wrap:wrap;gap:5px;align-items:flex-start;overflow:hidden}",
"#view-sim.sim-tablet.sim-landscape .sim-oppmeta .sim-eddieback{height:64px;width:auto;aspect-ratio:63/88;margin:0;border-radius:5px}",
"#view-sim.sim-tablet.sim-landscape .sim-oppmeta .sim-count{margin-top:auto;display:flex;align-items:baseline;gap:8px}",
"#view-sim.sim-tablet.sim-landscape .sim-oppmeta .sim-count b{font-size:28px;line-height:1}",
"#view-sim.sim-tablet.sim-landscape .sim-oppmeta .sim-trashpile{width:100%;height:64px;min-height:64px}",
/* Bot destra: turno/Gig verticali */
"#view-sim.sim-tablet.sim-landscape .z-oppfixer .sim-gigrow{grid-area:oppfixer;height:auto;min-height:0;display:flex;flex-wrap:wrap;align-content:flex-start;align-items:center;gap:8px;margin:0;padding:12px;border:1.5px solid rgba(34,211,238,.38);border-radius:16px;background:rgba(6,24,38,.58);overflow:hidden}",
"#view-sim.sim-tablet.sim-landscape .sim-opp-turnlabel{display:flex;flex-direction:column;flex:1 0 100%;line-height:1.15;color:#a5f3fc;font-size:19px;font-weight:900;letter-spacing:.03em}",
"#view-sim.sim-tablet.sim-landscape .sim-opp-turnlabel small{font-size:12px;color:#7dd3fc;letter-spacing:.06em;text-transform:uppercase}",
"#view-sim.sim-tablet.sim-landscape .z-oppfixer .sim-gig.die{width:54px;height:54px}",
"#view-sim.sim-tablet.sim-landscape .z-oppfixer .sim-gig.die b{font-size:24px}",
"#view-sim.sim-tablet.sim-landscape .z-oppfixer .sim-gigtotal{flex:1 0 100%;margin-top:auto;display:flex;justify-content:space-between;align-items:center;width:100%}",
/* Bot centro: mano e Legend in alto, Unit sotto */
"#view-sim.sim-tablet.sim-landscape .z-opphand .sim-fan.opp{justify-content:center}",
"#view-sim.sim-tablet.sim-landscape .z-opphand .sim-fan.opp .sim-back{height:112px;margin-left:-26px}",
"#view-sim.sim-tablet.sim-landscape .z-opphand .sim-fan.opp .sim-back:first-child{margin-left:0}",
"#view-sim.sim-tablet.sim-landscape .z-opplegends .sim-legends{gap:10px}",
"#view-sim.sim-tablet.sim-landscape .z-opplegends .sim-legends .sim-card,#view-sim.sim-tablet.sim-landscape .z-opplegends .sim-card.facedown{height:128px;width:auto;aspect-ratio:63/88}",
"#view-sim.sim-tablet.sim-landscape .sim-stage.mockup .sim-fieldrow{gap:12px}",
"#view-sim.sim-tablet.sim-landscape .sim-stage.mockup .sim-fieldrow .sim-card{height:168px;width:auto;aspect-ratio:63/88;flex:0 0 auto}",
/* Giocatore sinistra: turno/Gig verticali */
"#view-sim.sim-tablet.sim-landscape .z-turn{padding:12px}",
"#view-sim.sim-tablet.sim-landscape .z-turn .sim-turnbox{display:flex;flex-direction:column;align-items:stretch;justify-content:flex-start;gap:10px;height:100%;text-align:center}",
"#view-sim.sim-tablet.sim-landscape .z-turn .your{font-size:21px;padding:8px 6px;white-space:normal;line-height:1.15}",
"#view-sim.sim-tablet.sim-landscape .z-turn .phase{font-size:14px;line-height:1.35;white-space:normal}",
"#view-sim.sim-tablet.sim-landscape .z-turn .sim-turncounts{font-size:13px}",
"#view-sim.sim-tablet.sim-landscape .z-turn .btn.primary{width:100%;min-height:52px;font-size:16px}",
"#view-sim.sim-tablet.sim-landscape .z-turn .sim-gigrow{margin-top:auto;display:flex;flex-wrap:wrap;gap:7px;align-content:flex-start;text-align:left}",
"#view-sim.sim-tablet.sim-landscape .z-turn .sim-gig.die{width:50px;height:50px}",
"#view-sim.sim-tablet.sim-landscape .z-turn .sim-gig.die b{font-size:23px}",
"#view-sim.sim-tablet.sim-landscape .z-turn .sim-gigtotal{flex:1 0 100%;display:flex;justify-content:space-between;align-items:center;width:100%}",
/* Giocatore destra: Legend sopra Eddies, mazzo/Trash visibili */
"#view-sim.sim-tablet.sim-landscape .z-youlegends{padding:10px}",
"#view-sim.sim-tablet.sim-landscape .z-youlegends .sim-legends{gap:10px}",
"#view-sim.sim-tablet.sim-landscape .sim-stage.mockup .z-youlegends .sim-legends .sim-card{height:158px!important;max-height:158px;width:auto;aspect-ratio:63/88}",
"#view-sim.sim-tablet.sim-landscape .z-eddies{display:flex;align-items:center;gap:10px;padding:10px;overflow:hidden}",
"#view-sim.sim-tablet.sim-landscape .z-eddies .sim-eddies{display:flex;overflow:hidden;gap:0;justify-content:flex-start;padding-left:24px;flex:1 1 auto;min-width:0}",
"#view-sim.sim-tablet.sim-landscape .z-eddies .sim-eddieback{height:118px;width:auto;max-height:118px;aspect-ratio:63/88;margin-left:-24px;align-self:center;flex:0 0 auto}",
"#view-sim.sim-tablet.sim-landscape .z-eddies .sim-eddieback:first-child{margin-left:0}",
"#view-sim.sim-tablet.sim-landscape .sim-deckmeta{flex:0 0 72px}",
"#view-sim.sim-tablet.sim-landscape .z-eddies .sim-trashpile{width:72px;height:76px;min-height:76px}",
/* Mano centrale grande */
"#view-sim.sim-tablet.sim-landscape .z-youhand{padding:8px}",
"#view-sim.sim-tablet.sim-landscape .z-youhand .sim-fan{justify-content:center}",
"#view-sim.sim-tablet.sim-landscape .z-youhand .sim-fan .sim-card{height:min(96%,204px);width:auto;aspect-ratio:63/88;margin-left:-34px}",
"#view-sim.sim-tablet.sim-landscape .z-youhand .sim-fan .sim-card:first-child{margin-left:0}",
"#view-sim.sim-tablet.sim-landscape .sim-stage.mockup .z-oppfixer{display:contents!important}",
"#view-sim.sim-tablet.sim-landscape .z-youhand .sim-fan{height:100%!important;align-items:center}",
"#view-sim.sim-tablet.sim-landscape .z-youhand .sim-fan .sim-card{height:196px!important;max-height:196px}",
"#view-sim.sim-tablet.sim-landscape .z-log .sim-decisionbar:has(.sim-gig-groups){bottom:auto!important;max-height:84%!important}",
].join("\n");
function escHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) {
    return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
  });
}
function embeddedCardImg(card) {
  var imgs = (typeof window !== "undefined" && window.SIM_CARD_IMAGES) || {};
  var v = card && imgs[card.n];
  return (typeof v === "string" && v.indexOf("data:image/webp;base64,") === 0) ? v : null;
}
function cardImgUrl(card) {
  /* Offline garantito: stampa base incorporata nell'app (153/153, no full/alt art).
     La rete resta solo un fallback per carte future non ancora incorporate. */
  var local = embeddedCardImg(card);
  if (local) return local;
  var prints = (card.p || []).filter(function (x) { return !x.a; }).slice().sort(function (a, b) {
    return a.i.length - b.i.length;
  });
  if (!prints.length || !prints[0].img) return null;
  return /^https?:/.test(prints[0].img) ? prints[0].img : "https://img.deckodex.com/" + prints[0].img;
}
function cardTextHtml(c, pow) {
  return '<div class="tx"><b>' + escHtml(c.name) + "</b>\n" +
    c.type + " · " + c.color +
    (c.cost != null ? " · costo " + c.cost : "") +
    (pow != null ? " · potenza " + pow : "") +
    (c.ram != null ? " · RAM " + c.ram : "") +
    ((c.keywords || []).length ? "\n" + escHtml(c.keywords.join(", ")) : "") +
    (c.effect ? "\n\n" + escHtml(c.effect.replace(/€\$/g, "eddie")) : "") + "</div>";
}
function tileHtml(p, inst, opts) {
  opts = opts || {};
  var c = cardOf(inst);
  var img = cardImgUrl(c);
  /* Potenza effettiva SEMPRE visibile: in campo/Legends area include Gear
     e modificatori; in mano/trash mostra la potenza stampata (Gear: +N). */
  var punkAvail = !!(S.pending && S.pending.type === "punkChoice" && S.pending.choice &&
    ((S.pending.choice.available_iids || []).indexOf(inst.uid) >= 0 ||
     (S.pending.choice.eligible_iids || []).indexOf(inst.uid) >= 0));
  var inPlay = !!findField(p, inst.uid) ||
    S.players[p].legends.some(function (l) { return l.uid === inst.uid && l.faceUp && !l.removed; });
  var pow = null, powBadge = "";
  if (c.type === "Unit" || c.type === "Legend") {
    if (inPlay && inst.pow != null) {
      pow = inst.pow;
      powBadge = '<span class="powbadge" data-pow-uid="' + inst.uid + '" data-pow="' + pow + '" title="Potenza effettiva (motore PunkSim)">' + "ATK " + pow + "</span>";
    } else if (inPlay) {
      var bd = powerBreakdown(p, inst);
      pow = bd.total;
      var bonus = bd.total - bd.base;
      powBadge = '<span class="powbadge' + (bonus > 0 ? " buffed" : bonus < 0 ? " nerfed" : "") +
        '" title="Potenza ' + bd.total + " = base " + bd.base +
        (bd.gear ? " + Gear " + bd.gear : "") +
        (bd.other ? (bd.other > 0 ? " + effetti " : " − effetti ") + Math.abs(bd.other) : "") +
        '">' + "ATK " + bd.total + (bonus ? " (" + (bonus > 0 ? "+" : "") + bonus + ")" : "") + "</span>";
    } else if (c.power != null) {
      pow = c.power;
      powBadge = '<span class="powbadge" title="Potenza stampata">' + "ATK " + c.power + "</span>";
    }
  } else if (c.type === "Gear" && c.power != null) {
    pow = c.power;
    powBadge = '<span class="powbadge" title="Bonus potenza del Gear">+' + "ATK " + c.power + "</span>";
  }
  var canBlock = !!(S.pending && S.pending.type === "reaction" && p === 0 &&
    !inst.spent && findField(0, inst.uid) && hasKeyword(inst, "Blocker"));
  var sellTab = (p === 0 && S.players[0].hand.indexOf(inst.uid) >= 0 &&
    (c.keywords || []).indexOf("Sell") >= 0 && !S.players[0].soldThisTurn)
    ? '<span class="selltab">VENDI</span>' : "";
  var paySel = !!(S.pending && S.pending.type === "payment" &&
    S.pending.selected.indexOf(inst.uid) >= 0);
  var payElig = !!(p === 0 && S.pending && S.pending.type === "payment" && !inst.spent &&
    paymentSources(0, S.pending.excludeUid).some(function (x) { return x.uid === inst.uid; }));
  var targetIdx = (S.pending && S.pending.type === "target")
    ? S.pending.options.findIndex(function (o) {
        return o.uid === inst.uid && o.side === p;
      }) : -1;
  return '<button type="button" class="sim-card' + (opts.big ? " big" : "") +
    (img ? "" : " noimg") + (inst.spent ? " spent" : "") +
    (inst.lag ? " lag" : "") + (uiSel === inst.uid ? " sel" : "") +
    (canBlock ? " can-block" : "") + ((targetIdx >= 0 || punkAvail) ? " can-target" : "") +
    (paySel ? " pay-sel" : (payElig ? " pay-eligible" : "")) +
    (VIS.current && VIS.current.uid === inst.uid ? " vis-src" : "") +
    (VIS.current && VIS.current.targetUid === inst.uid ? " vis-tgt" : "") +
    '" data-sim-card="' + inst.uid + '" data-sim-side="' + p + '"' +
    (canBlock ? ' data-sim-block="' + inst.uid + '" aria-label="Blocca con ' +
      escHtml(c.name) + " (" + pow + '⚔)"' : "") +
    (targetIdx >= 0 ? ' data-sim-target="' + targetIdx +
      '" aria-label="Scegli ' + escHtml(c.name) + ' come bersaglio"' : "") + ">" +
    sellTab +
    (c.cost != null ? '<span class="cost">' + c.cost + "</span>" : "") +
    powBadge +
    (img ? '<img src="' + img + '" alt="' + escHtml(c.name) + '" loading="eager" onerror="this.parentNode.classList.add(\'noimg\');this.remove()">' : "") +
    '<div class="nm">' + escHtml(c.name) + "</div>" +
    '<div class="meta">' + c.type + " · " + c.color +
    (c.cost != null ? " · costo " + c.cost : "") +
    (pow != null ? " · " + pow + "⚔" : "") + "</div>" +
    cardTextHtml(c, pow) +
    ((inst.gear || []).length ? '<div class="meta gearmeta">⚙ ' + inst.gear.map(function (g) {
      var gc = CARDS[S.cards[g].n];
      return escHtml(gc.name.split(":")[0]) + " +" + (gc.power || 0) + "⚔";
    }).join(", ") + "</div>" : "") +
    "</button>";
}
function zoomCardHtml(uidCard) {
  var c = CARDS[S.cards[uidCard].n];
  var img = cardImgUrl(c);
  /* Chiusura ridondante: X grande fissa, tocco ovunque (sfondo o carta),
     swipe giù, Esc. Lo zoom non deve mai intrappolare l'utente. */
  return '<div class="sim-modal" id="simZoom" role="dialog" aria-modal="true" aria-label="Carta ingrandita: ' +
    escHtml(c.name) + '. Tocca ovunque per chiudere.">' +
    '<button type="button" class="sim-zoom-x" data-sim-act="close-zoom" aria-label="Chiudi zoom">✕</button>' +
    '<div class="box sim-zoom"><h3>' + escHtml(c.name) + "</h3>" +
    (img ? '<img src="' + img + '" alt="' + escHtml(c.name) + '" onerror="this.remove()">' : "") +
    "<p>" + c.type + " · " + c.color +
    (c.cost != null ? " · costo " + c.cost : "") +
    (c.power != null ? " · potenza " + c.power : "") +
    (c.ram != null ? " · RAM " + c.ram : "") + "</p>" +
    ((c.keywords || []).length ? "<p>" + escHtml(c.keywords.join(", ")) + "</p>" : "") +
    (c.effect ? "<p style='white-space:pre-wrap'>" + escHtml(c.effect.replace(/€\$/g, "eddie")) + "</p>" : "") +
    '<p class="sim-zoom-hint">Tocca ovunque per chiudere</p>' +
    '<div class="sim-actions"><button class="btn primary" data-sim-act="close-zoom">✕ Chiudi</button></div></div></div>';
}
function closeZoom() {
  var z = document.getElementById("simZoom");
  if (z) z.remove();
  return !!z;
}

function backLogoSvg(landscape) {
  /* Retro generico ispirato alla composizione classica giallo/nero, senza
     artwork o logo originale: cornice, diagonali tecniche e scritta
     CYBERPUNK in bold condensed italic. SVG 100x140 con textLength fisso:
     la scritta resta interamente dentro la carta a ogni dimensione. */
  return '<svg class="backsvg" viewBox="0 0 100 140" preserveAspectRatio="none" aria-hidden="true">' +
    '<rect class="back-field" x="0" y="0" width="100" height="140"/>' +
    '<rect class="back-frame" x="3.5" y="3.5" width="93" height="133" rx="5"/>' +
    '<rect class="back-frame-thin" x="8" y="8" width="84" height="124" rx="3"/>' +
    '<path class="back-accent" d="M8 34 L38 8 L58 8 L22 38 L8 46 Z"/>' +
    '<path class="back-accent" d="M92 106 L62 132 L42 132 L78 102 L92 94 Z"/>' +
    '<path class="back-band" d="M0 54 L100 42 L100 88 L0 100 Z"/>' +
    '<path class="back-title-strip" d="M8 60 L92 50 L92 80 L8 90 Z"/>' +
    '<path class="back-band-line" d="M8 55 L92 45 M8 95 L92 85"/>' +
    '<path class="back-mark" d="M50 24 L61 38 L50 52 L39 38 Z"/>' +
    '<path class="back-mark" d="M50 88 L61 102 L50 116 L39 102 Z"/>' +
    '<path class="back-mark-hole" d="M50 31 L55 38 L50 45 L45 38 Z M50 95 L55 102 L50 109 L45 102 Z"/>' +
    '<text class="back-title" x="50" y="76" text-anchor="middle" textLength="80" lengthAdjust="spacingAndGlyphs" transform="rotate(-6.8 50 70)">CYBERPUNK</text>' + '</svg>';
}
function legendTileHtml(p, leg) {
  var c = CARDS[leg.n];
  if (leg.removed || leg.inField) return ""; /* Go Solo: solo in campo Unit, mai duplicata come Legend/Eddie */
  if (!leg.faceUp) {
    return '<button type="button" class="sim-card facedown' + (leg.spent ? " spent" : "") +
      ((p === 0 && S.pending && S.pending.type === "punkCallChoose") ? " call-choice" : "") +
      ((S.pending && S.pending.type === "payment" && S.pending.selected.indexOf(leg.uid) >= 0) ? " pay-sel" :
       (p === 0 && S.pending && S.pending.type === "payment" &&
        paymentSources(0, S.pending.excludeUid).some(function (x) { return x.uid === leg.uid; }))
        ? " pay-eligible" : "") +
      (VIS.current && VIS.current.uid === leg.uid ? " vis-src" : "") +
      '" data-sim-legend="' + leg.uid + '" data-sim-side="' + p +
      '" aria-label="Legend coperta' + (leg.spent ? ", spent" : "") + '">' +
      '<span class="backlogo">' + backLogoSvg(false) + '</span></button>';
  }
  var inst = findField(p, leg.uid) ||
    { uid: leg.uid, n: leg.n, spent: leg.spent, gear: leg.gear || [], isLegend: true };
  return tileHtml(p, inst);
}
function gigOwnerName(p) { return p === 0 ? "I tuoi Gig" : "Gig del bot"; }
function gigDieHtml(p, g, opts) {
  opts = opts || {};
  return '<span class="sim-gig die d' + g.die + ' owner-' + (p === 0 ? "you" : "bot") +
    (opts.extraClass ? " " + opts.extraClass : "") + '" data-die="' + g.die +
    '" data-owner="' + p + '" data-value="' + g.value + '"' +
    (g.iid ? ' data-sim-gig="' + escHtml(g.iid) + '"' : "") +
    (opts.attrs || "") + ' title="' + gigOwnerName(p) + ': d' + g.die + ' valore ' + g.value +
    '" aria-label="' + gigOwnerName(p) + ', dado d' + g.die + ', valore ' + g.value + '">' +
    '<b>' + g.value + '</b><small>d' + g.die + "</small></span>";
}
function gigByIid(iid) {
  for (var p = 0; p < 2; p++) {
    var g = S.players[p].gigs.filter(function (x) { return x.iid === iid; })[0];
    if (g) return { owner: p, gig: g };
  }
  var m = String(iid || "").match(/^p([12])_d(\d+)$/);
  return m ? { owner: +m[1] - 1, gig: { die: +m[2], value: "?", iid: iid } } : null;
}
function isGigIid(iid) { return !!gigByIid(iid); }
function gigChoiceButtonHtml(iid, act, opts) {
  opts = opts || {};
  var found = gigByIid(iid);
  if (!found) return "";
  var p = found.owner, g = found.gig;
  return '<button type="button" class="sim-gig-choice' + (opts.selected ? " selected" : "") +
    '" data-sim-act="' + act + '" data-uid="' + escHtml(iid) + '" aria-pressed="' + !!opts.selected +
    '" aria-label="Scegli ' + (p === 0 ? "il tuo" : "il") + ' Gig d' + g.die + ' valore ' + g.value +
    (p === 1 ? " del bot" : "") + '">' + gigDieHtml(p, g) +
    '<small>' + (opts.selected ? "✓ Selezionato" : (p === 0 ? "Tuo" : "Del bot")) +
    ' · d' + g.die + ' = ' + g.value + '</small></button>';
}
function gigChoiceGroupsHtml(iids, act, selected) {
  selected = selected || [];
  return '<div class="sim-gig-groups">' + [0, 1].map(function (p) {
    var mine = (iids || []).filter(function (iid) {
      var f = gigByIid(iid); return f && f.owner === p;
    });
    if (!mine.length) return "";
    return '<section class="sim-gig-group ' + (p === 0 ? "you" : "bot") + '"><h4>' +
      gigOwnerName(p) + ' (' + mine.length + ')</h4><div class="sim-gig-options">' +
      mine.map(function (iid) {
        return gigChoiceButtonHtml(iid, act, { selected: selected.indexOf(iid) >= 0 });
      }).join("") + '</div></section>';
  }).join("") + '</div>';
}
function gigsHtml(p) {
  var pl = S.players[p];
  var steal = (p === 1 && S.pending && S.pending.type === "stealChoice");
  var eligible = steal ? stealEligibleIdx(0, S.pending.attackerUid ? findField(0, S.pending.attackerUid) : null, { gorillaExtra: S.pending.gorillaExtra }) : [];
  return pl.gigs.map(function (g, i) {
    var ok = steal && eligible.indexOf(i) >= 0;
    return gigDieHtml(p, g, { extraClass: ok ? "stealable" : "",
      attrs: ok ? ' data-sim-steal="' + i + '" role="button"' : "" });
  }).join(" ");
}
function fixerDiceHtml(p) {
  var pl = S.players[p];
  return [4, 6, 8, 10, 12, 20].map(function (d) {
    var gone = pl.fixer.indexOf(d) < 0;
    return '<span class="sim-die d' + d + (gone ? " gone" : "") + '">D' + d + "</span>";
  }).join("");
}
function sideHtml(p) {
  var pl = S.players[p];
  var isTurn = S.turn === p && !S.over;
  var eddiesMax = pl.eddies.length +
    pl.legends.filter(function (l) { return !l.removed && !l.inField; }).length;
  var html = '<div class="sim-side' + (p === 0 ? " you" : " bot") +
    (VIS.current && VIS.current.zone === "side-" + p ? " vis-zone" : "") +
    '" data-zone="side-' + p + '">' +
    '<div class="who"><b>' + escHtml(pl.name) + "</b>" +
    (isTurn ? '<span class="turno">Turno in corso · turno ' + pl.turns + "</span>" : "") +
    "<span>Street Cred " + streetCred(p) + "</span></div>" +
    '<div class="sim-leftcol">' +
      (p === 1 ? '<div class="sim-fan opp" data-zone="hand-1" aria-label="Mano avversario">' +
        pl.hand.map(function () { return '<span class="sim-back">' + backLogoSvg(false) + '</span>'; }).join("") + "</div>" : "") +
      '<div class="sim-legends">' +
        pl.legends.map(function (l) { return legendTileHtml(p, l); }).join("") + "</div>" +
      '<div class="sim-dice">' + fixerDiceHtml(p) + "</div>" +
    "</div>" +
    '<div class="sim-fieldzone" data-zone="field-' + p + '">' +
      '<div class="sim-gigbar"><span class="sim-gigcount" title="Nessun limite: si vince iniziando il turno con 7 o più Gig">' + pl.gigs.length + "<small>Gig · 7 vince</small></span>" +
      '<span class="sim-gigcount sim-sc"><b>' + streetCred(p) + "</b><small>Street Cred</small></span>" +
      '<div class="sim-row' + (VIS.current && VIS.current.zone === "gigs-" + p ? " vis-zone" : "") +
      '" data-zone="gigs-' + p + '">' + gigsHtml(p) + "</div></div>" +
      '<div class="sim-fieldrow">' +
      pl.field.map(function (f) { return tileHtml(p, f); }).join("") + "</div>" +
    "</div>" +
    '<div class="sim-rail">' +
      '<div class="sim-stat' + (VIS.current && VIS.current.zone === "eddies-" + p ? " vis-zone" : "") +
      '" data-zone="eddies-' + p + '"><b>' + availableEddies(p) + " / " + eddiesMax + '</b>Eddies<div class="sim-eddies">' +
      pl.eddies.map(function (e) {
        var ps = (p === 0 && S.pending && S.pending.type === "payment" && S.pending.selected.indexOf(e.uid) >= 0);
        var pe = (p === 0 && S.pending && S.pending.type === "payment" && !e.spent);
        return '<button type="button" class="sim-eddieback' + (e.spent ? " spent" : "") + (ps ? " pay-sel" : (pe ? " pay-eligible" : "")) +
          '" data-sim-eddie="' + e.uid + '" data-sim-side="' + p + '" aria-label="Eddie' + (e.spent ? " spent" : "") + '">' + backLogoSvg(false) + '</button>';
      }).join("") + "</div></div>" +
      '<div class="sim-stat" data-zone="deck-' + p + '"><b>' + pl.deck.length + "</b>Deck</div>" +
      '<button type="button" class="sim-stat" data-zone="trash-' + p +
      '" data-sim-act="trash" data-v="' + p + '" aria-label="Vedi Trash ' +
      (p === 0 ? "tuo" : "avversario") + ' (' + pl.trash.length + ' carte)"><b>' +
      pl.trash.length + "</b>Trash \u{1F441}</button>" +
      '<div class="sim-stat" data-zone="handcount-' + p + '"><b>' + pl.hand.length + "</b>Mano</div>" +
    "</div>";
  if (p === 0) {
    html += '<div class="sim-handwrap"><div class="sim-selldrop" data-zone="sell-0" aria-label="Zona vendita">+1 Eddie</div>' +
      '<div class="sim-fan" data-zone="hand-0">' + pl.hand.map(function (id) {
        return tileHtml(0, { uid: id, n: S.cards[id].n, gear: [] });
      }).join("") + "</div></div>";
  }
  return html + "</div>";
}
function trashPileHtml(p) {
  var pl = S.players[p];
  var topId = pl.trash[pl.trash.length - 1];
  var topCard = topId ? CARDS[S.cards[topId].n] : null;
  var img = topCard ? cardImgUrl(topCard) : null;
  return '<button type="button" class="sim-trashpile' + (pl.trash.length ? "" : " empty") +
    '" data-zone="trash-' + p + '" data-sim-act="trash" data-v="' + p +
    '" aria-label="Trash ' + (p === 0 ? "tuo" : "avversario") + ": " + pl.trash.length +
    ' carte, tocca per vedere">' +
    (img ? '<img src="' + img + '" alt="">' : '<span class="sim-trash-empty">vuoto</span>') +
    '<span class="sim-trash-meta"><b>TRASH</b><span>' + pl.trash.length + '</span></span></button>';
}
function trashHtml(p) {
  var pl = S.players[p];
  var title = p === 0 ? "Il tuo Trash" : "Trash avversario";
  var cards = pl.trash.slice().reverse().map(function (id) {
    return choiceCardHtml(id, "choice-zoom", { sub: "Tocca per ingrandire" });
  }).join("");
  return '<div class="sim-drawer" id="simTrash" role="dialog" aria-label="' + title + '">' +
    '<div class="sim-drawer-head"><span class="sim-label">' + title + " \u00b7 " + pl.trash.length +
    (pl.trash.length === 1 ? " carta" : " carte") + '</span><button type="button" class="btn x" data-sim-act="trash-close" aria-label="Chiudi Trash">\u2715</button></div>' +
    (pl.trash.length ? '<div class="sim-trash-grid">' + cards + "</div>"
                     : "<p>Il Trash \u00e8 vuoto.</p>") +
    "</div>";
}
function firstRollHtml(pend) {
  var r = S.firstRoll || { you: 0, bot: 0, winner: 0 };
  var die = function (who, val, label) {
    return '<div class="who-roll ' + who + '"><div class="die' +
      ((who === "you" ? r.winner === 0 : r.winner === 1) ? " winner" : "") +
      '" data-roll-die="' + val + '">' + val + "</div><span>" + label + "</span></div>";
  };
  var inner = "<h3>Tiro iniziale \u00b7 d20</h3>" +
    "<p>Chi vince il tiro sceglie chi inizia. Chi inizia ha <b>2 Legends spent</b> nel primo turno.</p>" +
    '<div class="sim-firstroll">' + die("you", r.you, "Tu \u00b7 " + r.you) +
    die("bot", r.bot, "Bot \u00b7 " + r.bot) + "</div>";
  if (pend.type === "firstChoice") {
    inner += "<p><b>Hai vinto il tiro (" + r.you + " a " + r.bot + "): scegli chi inizia.</b></p>" +
      '<div class="sim-actions">' +
      '<button class="btn primary" data-sim-act="first-choice" data-v="0">Inizio io</button>' +
      '<button class="btn" data-sim-act="first-choice" data-v="1">Inizia il bot</button></div>';
  } else {
    var choice = S.botFirstChoice;
    inner += "<p><b>Il bot ha vinto il tiro (" + r.bot + " a " + r.you + ") e decide: " +
      (choice === 1 ? "inizia il bot (sue 2 Legends spent)." : "inizi tu (2 Legends spent).") + "</b></p>" +
      '<div class="sim-actions"><button class="btn primary" data-sim-act="first-bot-ok">Continua</button></div>';
  }
  return inner;
}
var MODAL_PENDING = { firstChoice: 1, firstBotChoice: 1, mulligan: 1, gigChoice: 1 };

/* v69: ogni scelta di carte mostra la carta, non solo il nome.
   Pulsante principale = scelta; pulsante lente separato = zoom/testo. */
function cardByUidOrCode(uid, code) {
  if (code && CARDS[code]) return CARDS[code];
  if (uid && S && S.cards[uid] && CARDS[S.cards[uid].n]) return CARDS[S.cards[uid].n];
  if (uid && CARDS[uid]) return CARDS[uid];
  return null;
}
function choiceCardHtml(uid, act, opts) {
  opts = opts || {};
  var c = cardByUidOrCode(uid, opts.code);
  var img = c ? cardImgUrl(c) : null;
  var name = opts.label || (c ? c.name : uid);
  var meta = opts.meta || (c ? c.type + " · " + c.color +
    (c.cost != null ? " · costo " + c.cost : "") +
    (c.power != null ? " · " + c.power + "⚔" : "") : "");
  var attrs = "";
  if (opts.i != null) attrs += ' data-i="' + opts.i + '"';
  if (opts.v != null) attrs += ' data-v="' + escHtml(opts.v) + '"';
  return '<div class="sim-choice-card' + (opts.selected ? " selected" : "") +
    (opts.disabled ? " disabled" : "") + '">' +
    '<button type="button" class="sim-choice-main" data-sim-act="' + act +
    '" data-uid="' + escHtml(uid) + '"' + attrs +
    ' aria-pressed="' + !!opts.selected + '"' + (opts.disabled ? " disabled" : "") + '>' +
    (img ? '<img src="' + img + '" alt="' + escHtml(c.name) + '">' :
      '<span class="sim-choice-noimg">' + escHtml(name) + '</span>') +
    '<span class="sim-choice-name">' + (opts.selected ? "✓ " : "") + escHtml(name) + '</span>' +
    (meta ? '<span class="sim-choice-meta">' + escHtml(meta) + '</span>' : "") +
    (opts.sub ? '<span class="sim-choice-sub">' + escHtml(opts.sub) + '</span>' : "") +
    '</button>' +
    (c ? '<button type="button" class="sim-choice-zoom" data-sim-act="choice-zoom" data-uid="' +
      escHtml(uid) + '" data-code="' + escHtml(c.n) + '" aria-label="Ingrandisci ' +
      escHtml(c.name) + '">⌕</button>' : "") +
    '</div>';
}
function choiceGridHtml(items) {
  return '<div class="sim-choice-grid">' + items.join("") + '</div>';
}
function zoomCardByCodeHtml(code) {
  var c = CARDS[code];
  if (!c) return "";
  var img = cardImgUrl(c);
  return '<div class="sim-modal" id="simZoom" role="dialog" aria-modal="true" aria-label="Carta ingrandita: ' +
    escHtml(c.name) + '. Tocca ovunque per chiudere.">' +
    '<button type="button" class="sim-zoom-x" data-sim-act="close-zoom" aria-label="Chiudi zoom">✕</button>' +
    '<div class="box sim-zoom"><h3>' + escHtml(c.name) + "</h3>" +
    (img ? '<img src="' + img + '" alt="' + escHtml(c.name) + '" onerror="this.remove()">' : "") +
    "<p>" + c.type + " · " + c.color +
    (c.cost != null ? " · costo " + c.cost : "") +
    (c.power != null ? " · potenza " + c.power : "") +
    (c.ram != null ? " · RAM " + c.ram : "") + "</p>" +
    ((c.keywords || []).length ? "<p>" + escHtml(c.keywords.join(", ")) + "</p>" : "") +
    (c.effect ? "<p style='white-space:pre-wrap'>" + escHtml(c.effect.replace(/€\$/g, "eddie")) + "</p>" : "") +
    '<p class="sim-zoom-hint">Tocca ovunque per chiudere</p>' +
    '<div class="sim-actions"><button class="btn primary" data-sim-act="close-zoom">✕ Chiudi</button></div></div></div>';
}
function sourceCardHtml(code) {
  var c = code && CARDS[code];
  if (!c) return "";
  var img = cardImgUrl(c);
  return '<div class="sim-source-card">' + (img ? '<img src="' + img + '" alt="">' : "") +
    '<span><b>' + escHtml(c.name) + '</b>' +
    (c.effect ? '<small>' + escHtml(c.effect) + '</small>' : "") + '</span>' +
    '<button type="button" class="sim-choice-zoom inline" data-sim-act="choice-zoom" data-code="' +
    escHtml(c.n) + '" aria-label="Ingrandisci ' + escHtml(c.name) + '">⌕</button></div>';
}
function pendingInner() {
  var pend = S.pending;
  if (!pend) return "";
  var inner = "";
  if (pend.type.indexOf("punk") === 0) {
    inner = punkPendingHtml(pend);
  } else if (pend.type === "firstChoice" || pend.type === "firstBotChoice") {
    inner = firstRollHtml(pend);
  } else if (pend.type === "mulligan") {
    inner = "<h3>Mano iniziale \u00b7 mulligan?</h3><p>Tieni la mano o fai mulligan (rimescola e pesca 6 nuove).</p>" +
      choiceGridHtml(S.players[0].hand.map(function (id) {
        return choiceCardHtml(id, "choice-zoom", {});
      })) +
      '<div class="sim-actions"><button class="btn primary" data-sim-act="keep">KEEP \u00b7 Tieni</button>' +
      '<button class="btn" data-sim-act="mulligan">MULLIGAN</button></div>';
  } else if (pend.type === "jackieProtect") {
    var jInst = findField(0, pend.uid);
    var jCard = jInst ? cardOf(jInst) : null;
    var jSrcs = paymentSources(0);
    var jackieLeg = S.players[0].legends.filter(function (l) { return l.n === "MS01-073"; })[0];
    inner = "<h3>Jackie Welles \u00b7 protezione?</h3>" +
      choiceGridHtml([pend.uid, jackieLeg && jackieLeg.uid].filter(Boolean).map(function (id, ix) {
        return choiceCardHtml(id, "choice-zoom", { sub: ix === 0 ? "Unit da salvare" : "Jackie si sacrifica" });
      })) + "<p><b>" +
      escHtml(jCard ? jCard.name : "Unit") + "</b>" +
      (jInst ? " (" + powerOf(0, jInst) + "\u2694, costo " + (jCard.cost || 0) + ")" : "") +
      " sta per essere sconfitta" + (pend.cause ? " (" + escHtml(pend.cause) + ")" : "") +
      ". Puoi pagare <b>1 \u20ac$</b>: <b>Jackie Welles: Mama's Favorite viene sconfitta e rimossa dal gioco al suo posto</b> e la Unit resta in campo. " +
      "Oppure non pagare: la Unit viene sconfitta e Jackie resta.</p>" +
      (jSrcs.length > 1
        ? "<p>Tocca sul campo l'Eddie o la Legend da mettere spent per pagare.</p>"
        : "") +
      '<div class="sim-actions"><button class="btn primary" data-sim-act="jackie-protect">Paga 1 \u20ac$ \u00b7 Jackie si sacrifica</button>' +
      '<button class="btn" data-sim-act="jackie-decline">Non pagare \u00b7 lascia sconfiggere ' +
      escHtml(jCard ? jCard.name : "la Unit") + "</button></div>";
  } else if (pend.type === "gigChoice") {
    inner = "<h3>Scegli il Gig da guadagnare</h3><p>Il d20 viene sempre per ultimo.</p>" +
      '<div class="sim-gig-group you"><h4>I tuoi Gig</h4><div class="sim-gig-options">' +
      S.players[0].fixer.filter(function (d) {
        return d !== 20 || S.players[0].fixer.length === 1;
      }).map(function (d) {
        return '<button type="button" class="sim-gig-choice" data-sim-act="gig" data-die="' + d +
          '" aria-label="Prendi il dado d' + d + '">' +
          gigDieHtml(0, { die: d, value: "d" + d }) + '<small>Prendi d' + d + '</small></button>';
      }).join("") + "</div></div>";
  } else if (pend.type === "target") {
    inner = "<h3>Scegli un bersaglio</h3><p>" + escHtml(pend.step.label || "") + "</p>" +
      choiceGridHtml(pend.options.map(function (o, i) {
        return o.uid ? choiceCardHtml(o.uid, "target", { i: i, sub: o.label })
          : '<button class="btn primary sim-choice-text" data-sim-act="target" data-i="' + i + '">' + escHtml(o.label) + "</button>";
      }));
  } else if (pend.type === "choice") {
    inner = "<h3>" + escHtml(pend.step.label) + "</h3>" +
      '<div class="sim-actions">' + pend.step.options.map(function (o, i) {
        return '<button class="btn primary" data-sim-act="choice" data-i="' + i + '">' + escHtml(o.label) + "</button>";
      }).join("") + "</div>";
  } else if (pend.type === "pickCard") {
    inner = "<h3>" + escHtml(pend.label) + "</h3>" +
      choiceGridHtml(pend.options.map(function (o) {
        return choiceCardHtml(o.uid, "pick", { sub: o.label });
      })) + '<div class="sim-actions">' +
      (pend.cancel
        ? '<button class="btn" data-sim-act="pick-none">Annulla (nessun pagamento)</button>'
        : pend.action === "playFromTrash" || pend.action === "pepeReady"
        ? '<button class="btn" data-sim-act="pick-none">Nessuna / basta così</button>' : "") +
      "</div>";
  } else if (pend.type === "manual") {
    var manualCard = Object.keys(CARDS).map(function (k) { return CARDS[k]; })
      .filter(function (c) { return c.name === pend.step.cardName; })[0];
    inner = "<h3>Effetto da risolvere a mano</h3>" +
      (manualCard ? sourceCardHtml(manualCard.n) : "") + "<p><b>" + escHtml(pend.step.cardName) +
      "</b>: " + escHtml(pend.step.text) + "</p>" +
      "<p>Usa gli strumenti manuali qui sotto, poi conferma.</p>" + manualToolsHtml() +
      '<div class="sim-actions"><button class="btn primary" data-sim-act="manual-done">Effetto risolto</button></div>';
  } else if (pend.type === "reaction") {
    inner = reactionHtml();
  } else if (pend.type === "gigAdjust") {
    var adjOwner = pend.step.side === "rival" ? 1 : 0;
    inner = "<h3>Modifica un Gig</h3><p>" + escHtml(pend.step.label) + "</p>" +
      '<section class="sim-gig-group ' + (adjOwner === 0 ? "you" : "bot") + '"><h4>' +
      gigOwnerName(adjOwner) + '</h4>' +
      S.players[adjOwner].gigs.map(function (g, i) {
        return '<div class="sim-gig-adjustrow">' + gigDieHtml(adjOwner, g) +
          [-pend.step.amount, -1, 0, 1, pend.step.amount].filter(function (v, j, a) {
            return a.indexOf(v) === j;
          }).map(function (v) {
            var nv = Math.max(1, Math.min(g.die, g.value + v));
            return '<button class="btn" data-sim-act="gigadj" data-i="' + i + '" data-v="' + v + '">' +
              g.value + " → " + nv + " (" + (v > 0 ? "+" + v : v) + ")</button>";
          }).join("") + "</div>";
      }).join("") + "</section>";
  } else if (pend.type === "setGigValue") {
    inner = "<h3>Imposta il valore di un Gig</h3><p>Scegli uno dei tuoi Gig e il nuovo valore.</p>" +
      '<section class="sim-gig-group you"><h4>I tuoi Gig</h4>' +
      S.players[0].gigs.map(function (g, i) {
        var vals = [];
        S.players.forEach(function (pl) { pl.gigs.forEach(function (h) { if (h.value <= g.die) vals.push(h.value); }); });
        vals = vals.filter(function (v, j, a) { return a.indexOf(v) === j; }).sort(function (a, b) { return a - b; });
        return '<div class="sim-gig-adjustrow">' + gigDieHtml(0, g) +
          vals.map(function (v) {
            return '<button class="btn" data-sim-act="setgig" data-i="' + i + '" data-v="' + v + '">' +
              g.value + " → " + v + "</button>";
          }).join("") + "</div>";
      }).join("") + "</section>";
  } else if (pend.type === "stealChoice") {
    var rvGigs = S.players[1].gigs;
    var atkInst = pend.attackerUid ? findField(0, pend.attackerUid) : null;
    var eligible = stealEligibleIdx(0, atkInst, { gorillaExtra: pend.gorillaExtra });
    inner = "<h3>Scegli " + (pend.total > 1 ? "i Gig da rubare" : "il Gig da rubare") +
      (pend.total > 1 ? " (" + (pend.total - pend.remaining + 1) + " di " + pend.total + ")" : "") +
      "</h3><p>Scegli tu, attaccante: il Gig passa subito a te e la Street Cred si aggiorna immediatamente. " +
      "Tu " + S.players[0].gigs.length + " Gig (SC " + streetCred(0) + ") · Bot " +
      rvGigs.length + " Gig (SC " + streetCred(1) + ").</p>" +
      '<section class="sim-gig-group bot"><h4>Gig del bot</h4><div class="sim-gig-options">' +
      rvGigs.map(function (g, i) {
        var ok = eligible.indexOf(i) >= 0;
        var altNote = ok && atkInst && altCountInField(1) > 0
          ? " · Alt può prevenire (scarto " + g.value + ")" : "";
        return '<button type="button" class="sim-gig-choice" data-sim-act="steal-pick" data-i="' + i + '"' +
          (ok ? "" : " disabled") + ' aria-label="Ruba il Gig del bot d' + g.die + ' valore ' + g.value + '">' +
          gigDieHtml(1, g) + '<small>' + (ok ? "Ruba" : "Non rubabile") + ' · d' + g.die + ' = ' + g.value + altNote + '</small></button>';
      }).join("") + "</div></section>";
  } else if (pend.type === "altPrevent") {
    var altAtk = pend.attackerUid ? findField(pend.attackerP, pend.attackerUid) : null;
    var altOpts = altDiscardOptions(0, pend.gigValue);
    inner = "<h3>Alt Cunningham — prevenire il furto?</h3><p>" +
      (altAtk ? "<b>" + escHtml(cardOf(altAtk).name) + "</b> sta per rubare" : "Sta per essere rubato") +
      " il tuo Gig <b>d" + pend.gigDie + " = " + pend.gigValue + "</b>" +
      (pend.total > 1 ? " (tentativo " + (pend.total - pend.remaining + 1) + " di " + pend.total + ")" : "") +
      (pend.gorillaExtra ? " (furto extra Gorilla Arms)" : "") +
      ". Tu " + S.players[0].gigs.length + " Gig (SC " + streetCred(0) + ") · Bot " +
      S.players[1].gigs.length + " Gig (SC " + streetCred(1) + "). " +
      "Scarta 1 carta di costo esattamente " + pend.gigValue + " per prevenire: il Gig resta a te. " +
      "Oppure non prevenire: non paghi nulla e il Gig viene rubato.</p>" +
      choiceGridHtml(altOpts.map(function (id) {
        return choiceCardHtml(id, "alt-prevent", { sub: "Scarta e previeni" });
      })) + '<div class="sim-actions">' +
      '<button class="btn" data-sim-act="alt-prevent-none">Non prevenire — lascia rubare il Gig</button></div>';
  } else if (pend.type === "payment") {
    var warns = paymentCoachWarning(pend);
    inner = '<div class="sim-paybar" role="dialog" aria-label="Pagamento">' +
      '<div class="paytxt">Paga ' + pend.amount + ' \u20ac$ \u00b7 scegli tu Eddies/Legends' +
      '<small>' + (pend.payHint ? escHtml(pend.payHint) + " " :
        "Tocca il riquadro Eddies; le Legend sceglile singolarmente.") +
      (warns.length ? " " + warns.map(escHtml).join(" ") : "") + '</small></div>' +
      '<div class="paycount" aria-label="Selezionati su costo">' + pend.selected.length + "/" + pend.amount + '</div>' +
      '<button class="btn pay-confirm" data-sim-act="pay-confirm"' +
      (pend.selected.length === pend.amount ? "" : " disabled") +
      ">Conferma</button>" +
      '<button class="btn pay-cancel" data-sim-act="pay-cancel">Annulla</button></div>';
  } else if (pend.type === "swapGigs") {
    inner = "<h3>Scambia un Gig</h3><p>Scegli il tuo Gig da cedere e quello del bot da prendere.</p>" +
      '<div class="sim-gig-groups"><section class="sim-gig-group you"><h4>I tuoi Gig</h4><div class="sim-gig-options">' +
      S.players[0].gigs.map(function (g, i) {
        return '<button type="button" class="sim-gig-choice" data-sim-act="swap-mine" data-i="' + i + '">' +
          gigDieHtml(0, g) + '<small>Tuo · d' + g.die + ' = ' + g.value + '</small></button>';
      }).join("") + '</div></section><section class="sim-gig-group bot"><h4>Gig del bot</h4><div class="sim-gig-options">' +
      S.players[1].gigs.map(function (g, i) {
        return '<button type="button" class="sim-gig-choice" data-sim-act="swap-theirs" data-i="' + i + '">' +
          gigDieHtml(1, g) + '<small>Del bot · d' + g.die + ' = ' + g.value + '</small></button>';
      }).join("") + "</div></section></div>";
  }
  return inner;
}
/* Solo setup/mulligan/Gig di inizio turno usano il modale. Tutte le
   decisioni in partita (reazione, bersagli, scelte, furto Gig, manuale)
   vanno nella barra integrata: campo sempre visibile. */
var INITIAL_PENDING = { firstChoice: 1, firstBotChoice: 1, mulligan: 1 };
function isInitialPending() { return !!(S && S.pending && INITIAL_PENDING[S.pending.type]); }
function initialDecisionHtml() {
  if (!isInitialPending()) return "";
  return '<div class="sim-initial-overlay"><div class="sim-initial-panel sim-decisionbar" role="dialog" aria-modal="true" aria-label="Decisione iniziale">' +
    pendingInner() + "</div></div>";
}
function pendingHtml() { return decisionBarHtml(); }
function punkChoiceLabel(iid) { return punkCardNameByIid(iid); }

/* Scelte "choose one" del motore: codificate confirm_optional con prompt
   "Effetto A? (No = Effetto B)". Mai Sì/No generici: pulsanti con i due
   effetti espliciti in italiano, ramo senza bersagli disabilitato. */
function punkEffectLabelIt(t) {
  var s = String(t || "").trim().replace(/\.$/, "");
  s = s.replace(/^[A-Z][A-Za-z' ]+:\s*/, "");
  var reps = [
    [/^spend a rival Unit$/i, "Spendi una Unit rivale"],
    [/^draw (\d+)$/i, "Pesca $1 carta"],
    [/^draw 2$/i, "Pesca 2 carte"],
    [/^give a rival Unit (-?\d+) power$/i, "Dai $1 potenza a una Unit rivale"],
    [/^give a friendly Unit \+(\d+) power$/i, "Dai +$1 potenza a una tua Unit"],
    [/^make a friendly Unit safe from fight defeats this turn$/i, "Una tua Unit non può essere sconfitta in Fight questo turno"],
    [/^bottom-deck a rival Unit with power 0$/i, "Metti in fondo al mazzo una Unit rivale con potenza 0"],
    [/^give all rival Units (-?\d+) power$/i, "Dai $1 potenza a tutte le Unit rivali"],
    [/^bottom-deck all rival Units with power 0$/i, "Metti in fondo al mazzo tutte le Unit rivali con potenza 0"],
    [/^let it attack ready Units$/i, "Può attaccare Unit ready"],
    [/^give it \+(\d+) power instead$/i, "Dalle +$1 potenza"],
    [/^a Unit can't attack until your next turn$/i, "Una Unit non può attaccare fino al tuo prossimo turno"],
    [/^a friendly Legend solos for -2 €\$ this turn$/i, "Go Solo di una tua Legend a -2 €$ questo turno"],
    [/^choose another effect$/i, "Scegli un altro effetto"]
  ];
  for (var i = 0; i < reps.length; i++) if (reps[i][0].test(s)) return s.replace(reps[i][0], reps[i][1]);
  return s.charAt(0).toUpperCase() + s.slice(1);
}
function punkChoiceInfo(ch) {
  var prompt = String(ch.prompt || "");
  var m = prompt.match(/^(.*?)\?\s*\(No\s*=\s*(.+)\)\s*$/);
  var info = {
    accept: ch.accept_label || (m ? punkEffectLabelIt(m[1]) : "Sì, attiva"),
    decline: ch.decline_label || (m ? punkEffectLabelIt(m[2]) : "No, non attivare"),
    chooseOne: !!m, acceptDisabled: false, reason: ""
  };
  var body = ch.pending_body || [];
  if (body.length === 1 && body[0].target && body[0].target.type === "Unit" && S.punkBoard) {
    var side = body[0].target.side;
    var pids = side === "opponent" ? ["p2"] : side === "friendly" ? ["p1"] : ["p1", "p2"];
    var filter = body[0].target.filter || {};
    var any = pids.some(function (pid) {
      return (S.punkBoard[pid].zones.field || []).some(function (f) {
        return !filter.state || f.state === filter.state;
      });
    });
    if (!any) {
      info.acceptDisabled = true;
      info.reason = side === "opponent" ? "Nessuna Unit rivale " + (filter.state === "ready" ? "ready" : "") + " in campo: quel ramo non farebbe nulla."
        : "Nessuna Unit eleggibile in campo: quel ramo non farebbe nulla.";
    }
  }
  return info;
}
function punkPendingHtml(pend) {
  var w = pend.waiting || {}, ch = pend.choice || w.choice_needed || {};
  if (pend.type === "punkBot") return ""; /* status temporaneo + Registro, nessun pannello permanente */
  if (pend.type === "punkGig") {
    return "<h3>Scegli il dado Gig</h3><p>Pesca un Gig dal Fixer: scegli il dado da lanciare.</p>" +
      '<section class="sim-gig-group you"><h4>I tuoi Gig</h4><div class="sim-gig-options">' +
      (w.available || []).map(function (d) {
        return '<button type="button" class="sim-gig-choice" data-sim-act="punk-gig" data-v="' + d +
          '" aria-label="Prendi il dado d' + d + '">' + gigDieHtml(0, { die: d, value: "d" + d }) +
          '<small>Prendi d' + d + '</small></button>';
      }).join("") + "</div></section>";
  }
  if (pend.type === "punkSteal") {
    return "<h3>Scegli " + w.count + " Gig da rubare</h3><p>Sono i Gig del bot: tocca i dadi rosa da rubare, poi conferma. Selezionati " +
      PUNK_MULTI.length + " di " + w.count + ".</p>" +
      gigChoiceGroupsHtml(w.available_iids || [], "punk-toggle", PUNK_MULTI) +
      '<div class="sim-actions"><button class="btn primary" data-sim-act="punk-steal-confirm"' +
      (PUNK_MULTI.length === w.count ? "" : " disabled") + ">Conferma furto</button></div>";
  }
  if (pend.type === "punkCallChoose") {
    var fdLegs = S.players[0].legends.filter(function (l) { return !l.faceUp && !l.removed && !l.inField; });
    return "<h3>Call · scegli la Legend</h3><p>Tocca una tua Legend coperta evidenziata in plancia, oppure scegli qui. " +
      (pend.defensive ? "Costo 1 €$." : "Poi scegli come pagare.") + " Annulla prima di pagare: nessun costo.</p>" +
      choiceGridHtml(fdLegs.map(function (l) {
        return choiceCardHtml(l.uid, "punk-call-pick", { code: l.n, sub: "Chiama questa Legend" });
      })) +
      '<div class="sim-actions"><button class="btn" data-sim-act="punk-call-cancel">Annulla Call</button></div>';
  }
  if (pend.type === "punkDefense" || pend.type === "punkInterrupt") {
    var atkName = punkChoiceLabel(w.attacker_iid);
    var tgt = w.target && w.target.kind === "unit" ? punkChoiceLabel(w.target.iid) : "i tuoi Gig";
    var html = "<h3>" + (pend.type === "punkDefense" ? "Il bot attacca" : "Finestra attacco") + "</h3>" +
      choiceGridHtml([w.attacker_iid, w.target && w.target.kind === "unit" ? w.target.iid : null]
        .filter(Boolean).map(function (iid, ix) {
          return choiceCardHtml(iid, "choice-zoom", { sub: ix === 0 ? "Attaccante" : "Bersaglio" });
        })) + "<p><b>" + escHtml(atkName) + "</b> attacca <b>" + escHtml(tgt) + "</b>.</p>";
    if (pend.type === "punkDefense") {
      if ((w.blocker_iids || []).length) html += '<div class="sim-label">Blocker</div>' +
        choiceGridHtml(w.blocker_iids.map(function (iid) {
          return choiceCardHtml(iid, "punk-block", { sub: "Blocca con questa carta" });
        }));
      if ((w.interrupt_castable_iids || []).length) html += '<div class="sim-label">Quick</div>' +
        choiceGridHtml(w.interrupt_castable_iids.map(function (iid) {
          return choiceCardHtml(iid, "punk-quick", { sub: "Gioca Quick" });
        }));
      if (w.can_call_legend) html += '<div class="sim-actions"><button class="btn" data-sim-act="punk-call-def">Chiama una Legend (scegli tu, 1 €$)</button></div>';
    }
    if ((w.interrupt_spendable_iids || []).length) html += '<div class="sim-label">Spend</div>' +
      choiceGridHtml(w.interrupt_spendable_iids.map(function (o, i) {
        return choiceCardHtml(o.iid, "punk-spend-opp", { i: i, sub: "Attiva {Spend}" });
      }));
    html += '<div class="sim-actions"><button class="btn primary" data-sim-act="punk-pass">' +
      (pend.type === "punkDefense" ? "Non bloccare / lascia risolvere" : "Continua") + "</button></div>";
    return html;
  }
  if (pend.type === "punkChoice") {
    var src = ch.source_card_id ? punkChoiceLabel("x") && (function () {
      var m = punkMaps(), ours = m && m.engToOurs[ch.source_card_id];
      return ours && CARDS[ours] ? CARDS[ours].name : ch.source_card_id;
    })() : "";
    var srcCode = ch.source_card_id && punkMaps() ? punkMaps().engToOurs[ch.source_card_id] : null;
    var gigPrompt = /gig/i.test(ch.prompt || "");
    var promptIt = gigPrompt
      ? (/adjust|increase|decrease|set|swap|copy|reroll/i.test(ch.prompt || "")
          ? "Scegli il Gig da modificare: oro = tuo, rosa = del bot. Il numero grande è il valore attuale."
          : "Scegli un Gig: oro = tuo, rosa = del bot. Il numero grande è il valore attuale.")
      : (ch.prompt || "Scegli");
    var head = "<h3>Decisione" + (src ? " · " + escHtml(src) : "") + "</h3>" +
      (srcCode ? sourceCardHtml(srcCode) : "") + "<p>" + escHtml(promptIt) + "</p>";
    if (ch.context && ch.context.revealed_refs) head += '<div class="sim-label">Carte rivelate</div>' +
      choiceGridHtml(ch.context.revealed_refs.map(function (r) {
        var m2 = punkMaps(), o2 = m2 && m2.engToOurs[r.card_id];
        return choiceCardHtml(r.iid || o2, "choice-zoom", { code: o2, sub: "Rivelata" });
      }));
    if (ch.kind === "confirm_optional") {
      var ci = punkChoiceInfo(ch);
      var headCi = "<h3>Decisione" + (src ? " · " + escHtml(src) : "") + "</h3>" +
        (srcCode ? sourceCardHtml(srcCode) : "") + "<p>" +
        (ci.chooseOne ? "Scegli un effetto:" : escHtml(ch.prompt || "Scegli")) +
        (ci.reason ? " " + escHtml(ci.reason) : "") + "</p>";
      return headCi + '<div class="sim-actions">' +
        '<button class="btn primary" data-sim-act="punk-accept"' + (ci.acceptDisabled ? " disabled" : "") + ">" + escHtml(ci.accept) + "</button>" +
        '<button class="btn' + (ci.acceptDisabled ? " primary" : "") + '" data-sim-act="punk-decline">' + escHtml(ci.decline) + "</button></div>";
    }
    if (ch.kind === "choose_amount") {
      var lastGigIid = (typeof LAST_GIG_CHOICE !== "undefined" && LAST_GIG_CHOICE) || S.lastGigChoice;
      var lastGig = lastGigIid ? gigByIid(lastGigIid) : null;
      var btns = "";
      for (var a = ch.min; a <= ch.max; a++) if (!(ch.exclude_zero && a === 0)) {
        var label = String(a > 0 ? "+" + a : a);
        if (lastGig && lastGig.gig.value !== "?") {
          var nv2 = Math.max(1, Math.min(lastGig.gig.die, lastGig.gig.value + a));
          label = lastGig.gig.value + " → " + nv2 + " (" + label + ")";
        }
        btns += '<button class="btn primary" data-sim-act="punk-amount" data-v="' + a + '">' + label + "</button>";
      }
      var amountHead = lastGig
        ? "<h3>Decisione" + (src ? " · " + escHtml(src) : "") + "</h3>" +
          (srcCode ? sourceCardHtml(srcCode) : "") +
          '<section class="sim-gig-group ' + (lastGig.owner === 0 ? "you" : "bot") + '"><h4>' +
          gigOwnerName(lastGig.owner) + '</h4><div class="sim-gig-options">' +
          '<span class="sim-gig-choice">' + gigDieHtml(lastGig.owner, lastGig.gig) +
          '<small>Valore attuale ' + lastGig.gig.value + ' · d' + lastGig.gig.die + '</small></span>' +
          '</div></section><p>Di quanto vuoi modificare questo Gig?</p>'
        : head;
      return amountHead + '<div class="sim-actions">' + btns + "</div>";
    }
    if (ch.kind === "choose_card_type") {
      return head + '<div class="sim-actions">' + (ch.options || []).map(function (t) {
        return '<button class="btn primary" data-sim-act="punk-type" data-v="' + escHtml(t) + '">' + escHtml(t) + "</button>";
      }).join("") + "</div>";
    }
    if (ch.kind === "acknowledge_reveal") {
      return head + choiceGridHtml((ch.revealed_refs || []).map(function (r) {
        var m3 = punkMaps(), o3 = m3 && m3.engToOurs[r.card_id];
        return choiceCardHtml(r.iid || o3, "choice-zoom", { code: o3, sub: "Rivelata" });
      })) + '<div class="sim-actions"><button class="btn primary" data-sim-act="punk-ack">Continua</button></div>';
    }
    if (ch.kind === "choose_units" || ch.kind === "choose_from_top_n") {
      var avail = ch.available_iids || ch.eligible_iids || [];
      var refs = {};
      (ch.available_refs || []).forEach(function (r) { refs[r.iid] = r.card_id; });
      if (avail.length && avail.every(isGigIid)) {
        return head + "<p>Seleziona fino a " + ch.take_up_to + " Gig, poi conferma. Selezionati " +
          PUNK_MULTI.length + ".</p>" + gigChoiceGroupsHtml(avail, "punk-toggle", PUNK_MULTI) +
          '<div class="sim-actions"><button class="btn primary" data-sim-act="punk-multi-confirm"' +
          (PUNK_MULTI.length >= (ch.take_min || 0) ? "" : " disabled") + ">Conferma scelta</button></div>";
      }
      return head + "<p>Seleziona fino a " + ch.take_up_to + " (anche nessuna), poi conferma. Selezionate " +
        PUNK_MULTI.length + ".</p>" +
        choiceGridHtml(avail.map(function (iid) {
          var on = PUNK_MULTI.indexOf(iid) >= 0;
          var m4 = punkMaps(), o4 = refs[iid] && m4 ? m4.engToOurs[refs[iid]] : null;
          return choiceCardHtml(iid, "punk-toggle", { code: o4, selected: on,
            sub: on ? "Selezionata" : "Tocca per selezionare" });
        })) +
        '<div class="sim-actions"><button class="btn primary" data-sim-act="punk-multi-confirm"' +
        (PUNK_MULTI.length >= (ch.take_min || 0) ? "" : " disabled") + ">Conferma scelta</button></div>";
    }
    /* scelta singola iid */
    var singleRefs = {};
    (ch.available_refs || []).forEach(function (r) { singleRefs[r.iid] = r.card_id; });
    if ((ch.available_iids || []).length && (ch.available_iids || []).every(isGigIid)) {
      return head + gigChoiceGroupsHtml(ch.available_iids, "punk-iid", []) +
        (ch.optional ? '<div class="sim-actions"><button class="btn" data-sim-act="punk-iid-none">Nessuno</button></div>' : "");
    }
    return head + choiceGridHtml((ch.available_iids || []).map(function (iid) {
      var m5 = punkMaps(), o5 = singleRefs[iid] && m5 ? m5.engToOurs[singleRefs[iid]] : null;
      return choiceCardHtml(iid, "punk-iid", { code: o5, sub: "Scegli questa carta" });
    })) +
      (ch.optional ? '<div class="sim-actions"><button class="btn" data-sim-act="punk-iid-none">Nessuna</button></div>' : "");
  }
  return "";
}

function decisionBarHtml() {
  var pend = S.pending;
  if (!pend || INITIAL_PENDING[pend.type] || pend.type === "punkBot") return "";
  return '<div class="sim-decisionbar' + (pend.type === "payment" ? " sim-decisionbar-pay" : "") +
    '" role="dialog" aria-label="Decisione in linea, campo visibile">' +
    pendingInner() + "</div>";
}
function reactionHtml() {
  var atk = S.attack;
  var attacker = findField(atk.p, atk.attackerUid);
  var pl = S.players[0];
  var aPowR = powerOf(atk.p, attacker, { attacking: true });
  var tgtR = atk.targetUid ? findField(0, atk.targetUid) : null;
  var stealN = tgtR ? 0 : Math.max(0, (aPowR === 0 ? 0 : 1 + Math.floor(aPowR / 10)) -
    (pl.stealMinus || 0));
  var html = "<h3>Il bot attacca — campo visibile sopra, decidi tu</h3><p><b>" +
    escHtml(cardOf(attacker).name) + " " + aPowR + "⚔</b> attacca " +
    (tgtR ? "<b>" + escHtml(cardOf(tgtR).name) + " " +
      powerOf(0, tgtR, { vsLegend: !!attacker.isLegend, fightingUnit: !attacker.isLegend }) + "⚔</b>"
      : "<b>i tuoi Gig</b>: se passa ruba " + stealN + " Gig (tu " + pl.gigs.length +
        " Gig SC " + streetCred(0) + " · bot " + S.players[1].gigs.length +
        " Gig SC " + streetCred(1) + ")") +
    ". Tocca un Blocker evidenziato sul campo, oppure:</p>";
  var blockers = pl.field.filter(function (f) { return !f.spent && hasKeyword(f, "Blocker"); });
  if (blockers.length) {
    html += '<div class="sim-label">Blocker</div>' + choiceGridHtml(blockers.map(function (f) {
      return choiceCardHtml(f.uid, "block", { sub: "Blocca · " + powerOf(0, f) + "⚔" });
    }));
  }
  var quicks = pl.hand.filter(function (id) {
    var c = CARDS[S.cards[id].n];
    return (c.keywords || []).indexOf("Quick") >= 0 && availableEddies(0) >= playCost(0, c);
  });
  if (quicks.length) {
    html += '<div class="sim-label">Quick</div>' + choiceGridHtml(quicks.map(function (id) {
      var c = CARDS[S.cards[id].n];
      return choiceCardHtml(id, "quick", { sub: "Gioca Quick · " + playCost(0, c) + " €$" });
    }));
  }
  var owHosts = overwatchHostsAll(0);
  if (owHosts.length) {
    var owReady = owHosts.filter(function (h) { return overwatchStatus(0, h.uid).ok; });
    if (owReady.length) {
      html += '<div class="sim-label">Overwatch {Quick} 1 €$</div>' + choiceGridHtml(owReady.map(function (h) {
        return choiceCardHtml(h.uid, "overwatch", { sub: "Host Overwatch · spend + scarta 1" });
      }));
    } else {
      var owReason = overwatchStatus(0, owHosts[0].uid).reason;
      html += '<div class="sim-actions"><button class="btn" disabled>Overwatch non attivabile: ' +
        escHtml(owReason) + "</button></div>";
    }
  }
  if (!pl.calledThisTurn && pl.legends.some(function (l) { return !l.faceUp && !l.removed; }) &&
      availableEddies(0) >= 1) {
    html += '<div class="sim-actions"><button class="btn" data-sim-act="call-react">Chiama una Legend (1 €$)</button></div>';
  }
  html += '<div class="sim-actions"><button class="btn primary" data-sim-act="no-react">' +
    (tgtR ? "Non reagire / lascia risolvere" : "Non bloccare / lascia passare") + "</button></div>";
  return html;
}
function manualToolsHtml() {
  return '<div class="sim-label">Strumenti manuali</div><div class="sim-actions">' +
    '<button class="btn" data-sim-act="tool-draw">Pesca 1</button>' +
    '<button class="btn" data-sim-act="tool-steal">Ruba 1 Gig</button>' +
    '<button class="btn" data-sim-act="tool-defeat">Sconfiggi una Unit…</button>' +
    '<button class="btn" data-sim-act="tool-spend">Spend una Unit…</button>' +
    '<button class="btn" data-sim-act="tool-ready">Ready una Unit…</button>' +
    '<button class="btn" data-sim-act="tool-plus">+1 potenza…</button>' +
    '<button class="btn" data-sim-act="tool-minus">−1 potenza…</button>' +
    '<button class="btn" data-sim-act="tool-bottom">Bottom-deck una Unit…</button>' +
    '<button class="btn" data-sim-act="tool-discard">Scarta 1…</button>' +
    "</div>";
}

function simLegendInfo(n, fallback) {
  var c = CARDS[n] || fallback || {};
  return { n: n, name: c.name || n, color: c.color || (fallback && fallback.color) || "" };
}
function simLegendShort(info) { return String(info.name || info.n).split(":")[0].trim(); }
function simColorCode(legends) {
  var trio = (legends || []).map(function (l) { return l.n; }).slice().sort().join("|");
  var known = {
    "MS01-001|MS01-039|SD01-001": "RYY",  // Adam / River / Viktor
    "MS01-001|MS01-038|MS01-039": "RYY",  // Adam / Muamar / River
    "MS01-001|MS01-005A|MS01-074": "GRR", // Adam / Padre / V
    "MS01-001|MS01-005A|SD02-013": "RRG"  // Adam / Saburo / V
  };
  if (known[trio]) return known[trio];
  var counts = {}, order = [];
  (legends || []).forEach(function (l) {
    var c = String(l.color || "?")[0].toUpperCase();
    if (!counts[c]) order.push(c);
    counts[c] = (counts[c] || 0) + 1;
  });
  return order.sort(function (a, b) { return counts[b] - counts[a] || order.indexOf(a) - order.indexOf(b); })
    .map(function (c) { return c.repeat(counts[c]); }).join("");
}
function simColoredCode(code) {
  return '<span class="sim-deck-code" aria-hidden="true">' + String(code).split("").map(function (c) {
    return '<span class="c-' + c.toLowerCase() + '">' + escHtml(c) + "</span>";
  }).join("") + "</span>";
}
function simColoredLegends(legends) {
  return (legends || []).map(function (l) {
    return '<span class="sim-deck-legend c-' + String(l.color || "?")[0].toLowerCase() + '">' +
      escHtml(simLegendShort(l)) + "</span>";
  }).join(" · ");
}
function simDeckGroups() {
  var groups = [], byKey = {};
  function groupFor(legends, metaIndex) {
    var key = legends.map(function (l) { return l.n; }).slice().sort().join("|");
    if (!byKey[key]) {
      byKey[key] = { key: key, legends: legends, code: simColorCode(legends), options: [],
                     metaIndex: metaIndex == null ? null : metaIndex };
      groups.push(byKey[key]);
    }
    return byKey[key];
  }
  (META_ARCH || []).forEach(function (arch, ai) {
    var legends = (arch.legends || []).map(function (l) { return simLegendInfo(l.n, l); });
    var g = groupFor(legends, ai);
    (arch.variants || []).forEach(function (v, vi) {
      var main = deckEntryTotal(v.main), side = deckEntryTotal(v.side);
      g.options.push({ value: "arch:" + ai + ":" + vi, kind: "meta",
        label: v.title || v.label || ("Variante Meta " + (vi + 1)),
        badge: v.kind === "conglomerate" ? "Conglomerato" : "Meta",
        valid: legends.length === 3 && main === 40 && side === 7,
        detail: main + "+7" });
    });
  });
  var saved = (typeof DB !== "undefined" && DB.decks) || [];
  var incomplete = null;
  saved.forEach(function (deck, di) {
    var counts = savedDeckCounts(deck);
    var legendEntries = (deck.cards || []).filter(function (e) { return e.zone === "legend"; });
    var value = "saved:" + encodeURIComponent(deck.id != null ? String(deck.id) : String(di));
    var option = { value: value, kind: "saved", label: deck.name || "Deck senza nome",
      badge: "Mio deck", valid: counts.valid,
      detail: counts.valid ? (counts.side ? "40+" + counts.side : "40 · senza sideboard") :
        "Incompleto · Legend " + counts.legend + "/3 · Main " + counts.main + "/40 · Side " + counts.side + "/7" };
    if (!counts.legendsOk) {
      if (!incomplete) {
        incomplete = { key: "__incomplete", legends: [], code: "—", options: [], incomplete: true };
        groups.push(incomplete);
      }
      incomplete.options.push(option);
      return;
    }
    var legends = legendEntries.map(function (e) { return simLegendInfo(e.cardNumber); });
    groupFor(legends, null).options.push(option);
  });
  // Gruppo incompleti sempre in fondo.
  groups.sort(function (a, b) { return (a.incomplete ? 1 : 0) - (b.incomplete ? 1 : 0); });
  return groups;
}
function simFindDeckOption(value) {
  var groups = simDeckGroups();
  for (var i = 0; i < groups.length; i++) {
    for (var j = 0; j < groups[i].options.length; j++) {
      if (groups[i].options[j].value === value) return { group: groups[i], option: groups[i].options[j] };
    }
  }
  return null;
}
function ensureSimDeckChoice(side) {
  var found = SIM_DECK_CHOICE[side] ? simFindDeckOption(SIM_DECK_CHOICE[side]) : null;
  if (found && found.option.valid) return SIM_DECK_CHOICE[side];
  var groups = simDeckGroups(), firstSaved = null, firstMeta = null;
  groups.forEach(function (g) { g.options.forEach(function (o) {
    if (!o.valid) return;
    if (o.kind === "saved" && !firstSaved) firstSaved = o.value;
    if (o.kind === "meta" && !firstMeta) firstMeta = o.value;
  }); });
  SIM_DECK_CHOICE[side] = firstSaved || firstMeta || null;
  return SIM_DECK_CHOICE[side];
}
function simDeckPickerHtml(side, label) {
  var value = ensureSimDeckChoice(side);
  var found = value ? simFindDeckOption(value) : null;
  var groups = simDeckGroups();
  var current = found
    ? simColoredCode(found.group.code) + " — " + simColoredLegends(found.group.legends) +
      '<span class="sim-deck-current-name">' + escHtml(found.option.label) + "</span>"
    : '<span class="sim-deck-current-name">Nessun mazzo valido disponibile</span>';
  var html = '<div class="sim-field sim-deck-field"><label>' + escHtml(label) + "</label>" +
    '<input type="hidden" id="' + (side === "you" ? "simYouDeck" : "simBotDeck") +
      '" value="' + escHtml(value || "") + '">' +
    '<div class="sim-deck-current" data-current-for="' + side + '"><span class="sim-deck-chosen">Scelto</span>' +
      " " + current + "</div>";
  if (!(META_ARCH || []).length) {
    html += '<p class="sim-deck-note">Liste Meta in caricamento o non disponibili offline: intanto puoi scegliere i tuoi deck validi.</p>';
  }
  html += '<div class="sim-deck-groups" data-deck-picker="' + side + '">';
  if (!groups.length) html += '<p class="sim-deck-note">Nessun mazzo disponibile.</p>';
  groups.forEach(function (g) {
    var open = !!(SIM_DECK_OPEN[side] && SIM_DECK_OPEN[side][g.key]);
    var title = g.incomplete ? '<span class="sim-deck-code">Deck incompleti</span>'
      : simColoredCode(g.code) + " — " + simColoredLegends(g.legends);
    html += '<details class="sim-deck-group' + (found && found.group.key === g.key ? " has-selected" : "") +
      '" data-deck-group="' + escHtml(g.key) + '" data-picker-side="' + side + '"' + (open ? " open" : "") + ">" +
      '<summary><span class="sim-deck-group-title">' + title + '</span>' +
      ' <span class="sim-deck-count">(' + g.options.length + ')</span></summary>' +
      '<div class="sim-deck-options">' + g.options.map(function (o) {
        var selected = o.value === value;
        return '<button type="button" class="sim-deck-option' + (selected ? " selected" : "") +
          '" data-sim-act="deck-choice" data-side="' + side + '" data-value="' + escHtml(o.value) +
          '" aria-pressed="' + selected + '"' + (o.valid ? "" : " disabled") + ">" +
          '<span class="sim-deck-option-main"><span class="sim-deck-badge ' + o.kind + '">' +
          escHtml(o.badge) + '</span><span class="sim-deck-option-name">' + escHtml(o.label) + "</span></span>" +
          '<span class="sim-deck-option-detail">' + (selected ? "✓ " : "") + escHtml(o.detail) + "</span></button>";
      }).join("") + "</div></details>";
  });
  return html + "</div></div>";
}
function resolveDeckChoice(value) {
  if (!value) return null;
  var parts = value.split(":");
  if (parts[0] === "saved") {
    var saved = (typeof DB !== "undefined" && DB.decks) || [];
    var key = decodeURIComponent(parts.slice(1).join(":"));
    var deck = saved.filter(function (d) { return String(d.id) === key; })[0] || saved[+key];
    return savedDeckSpec(deck);
  }
  if (parts[0] === "arch") return META_ARCH[+parts[1]] ? archetypeDeck(META_ARCH[+parts[1]], parts[2] != null ? +parts[2] : null) : null;
  return null;
}
function simDeckPreviewHtml(spec, label) {
  if (!spec) return '<details class="sim-deck-preview"><summary>' + escHtml(label) + ' per categoria — carico i mazzi…</summary></details>';
  var cats = [["Unit", "Unità"], ["Program", "Programmi"], ["Gear", "Gear"], ["Other", "Altre"]];
  function catOf(n) {
    var t = CARDS[n] && CARDS[n].type;
    return (t === "Unit" || t === "Program" || t === "Gear") ? t : "Other";
  }
  function rows(entries) {
    return entries.slice().sort(function (a, b) {
      var ca = CARDS[a.n] || {}, cb = CARDS[b.n] || {};
      return (ca.cost == null ? 99 : ca.cost) - (cb.cost == null ? 99 : cb.cost) ||
        String(ca.name || a.n).localeCompare(String(cb.name || b.n));
    }).map(function (e) {
      return '<div class="sim-preview-row"><b>×' + e.qty + "</b><span>" +
        escHtml(CARDS[e.n] ? CARDS[e.n].name : e.n) + "</span></div>";
    }).join("");
  }
  function groups(entries) {
    return cats.map(function (c) {
      var items = (entries || []).filter(function (e) { return catOf(e.n) === c[0]; });
      var count = items.reduce(function (t, e) { return t + e.qty; }, 0);
      return { key: c[0], label: c[1], items: items, count: count };
    });
  }
  var mainGroups = groups(spec.main);
  var sideTotal = (spec.side || []).reduce(function (t, e) { return t + e.qty; }, 0);
  var summary = "Legend (" + (spec.legends || []).length + ")" + mainGroups
    .filter(function (g) { return g.key !== "Other" || g.count; })
    .map(function (g) { return " · " + g.label + " (" + g.count + ")"; }).join("") +
    (sideTotal ? " · Sideboard (" + sideTotal + ")" : "");
  var html = '<details class="sim-deck-preview"><summary>' + escHtml(label) + " per categoria — " +
    escHtml(summary) + "</summary>";
  html += '<h4 data-deck-category="Legend" data-count="' + (spec.legends || []).length + '">Legend (' +
    (spec.legends || []).length + ")</h4>" +
    rows((spec.legends || []).map(function (n) { return { n: n, qty: 1 }; }));
  mainGroups.forEach(function (g) {
    if (!g.count) return;
    html += '<h4 data-deck-category="' + g.key + '" data-count="' + g.count + '">' +
      g.label + " (" + g.count + ")</h4>" + rows(g.items);
  });
  if (sideTotal) {
    html += '<h4 data-deck-category="Sideboard" data-count="' + sideTotal + '">Sideboard (' + sideTotal + ")</h4>";
    groups(spec.side).forEach(function (g) {
      if (!g.count) return;
      html += '<h5 data-side-category="' + g.key + '" data-count="' + g.count + '">' +
        g.label + " (" + g.count + ")</h5>" + rows(g.items);
    });
  }
  return html + "</details>";
}
function simDeckPreviewsHtml() {
  return simDeckPreviewHtml(resolveDeckChoice(ensureSimDeckChoice("you")), "Il tuo mazzo") +
    simDeckPreviewHtml(resolveDeckChoice(ensureSimDeckChoice("bot")), "Mazzo del bot");
}
function setupHtml() {
  var saved = loadSim();
  return '<div class="panel sim-setup"><h3>Simulatore</h3>' +
    simDeckPickerHtml("you", "Il tuo mazzo") +
    simDeckPickerHtml("bot", "Mazzo del bot") +
    '<div class="sim-field"><label>Livello bot</label><select id="simBotLevel">' +
    '<option value="pro" selected>Pro</option>' +
    '<option value="classic">Classico</option></select></div>' +
    '<div class="sim-field"><label>Chi inizia</label><select id="simFirst">' +
    '<option value="random" selected>Casuale</option><option value="0">Io</option><option value="1">Bot</option></select></div>' +
    '<div id="simDeckPreviews">' + simDeckPreviewsHtml() + "</div>" +
    '<details><summary>Decklist</summary>' +
    '<textarea id="simImport" rows="6" placeholder="Legends\n1x Jackie Welles: Mama\'s Favorite (MS01-073)\n...\n\nMain (40)\n3x ..."></textarea>' +
    '<label><input type="checkbox" id="simImportUse"> Usa decklist incollata</label></details>' +
    '<div class="sim-actions">' +
    '<button class="btn primary" data-sim-act="start">Inizia partita</button>' +
    '<button class="btn" data-sim-act="ggr-training">Allenamento GGR</button>' +
    (saved && !saved.over ? '<button class="btn" data-sim-act="resume">Riprendi partita</button>' : "") +
    '<button class="btn" data-sim-act="prepare">Prepara offline</button>' +
    '<button class="btn" data-sim-act="verify-offline">Verifica offline</button>' +
    "</div>" +
    '<div class="sim-progress" id="simPrepareBar" style="display:none"><i></i></div>' +
    '<div id="simPrepareStatus" class="small" role="status"></div></div>';
}
function visBannerHtml() {
  var ev = VIS.current;
  var controls = '<div class="sim-controls"><span class="lbl">Mosse avversario</span>' +
    '<button class="btn" data-sim-act="vis-pause">' + (VIS.paused ? "▶ Riprendi" : "⏸ Pausa") + "</button>" +
    '<button class="btn" data-sim-act="vis-step">Passo ▸</button>' +
    '<button class="btn" data-sim-act="vis-skip">Salta animazione ⏭</button></div>';
  if (!ev) return controls;
  var img = null, card = null;
  if (ev.uid && S.cards[ev.uid]) { card = CARDS[S.cards[ev.uid].n]; img = card && cardImgUrl(card); }
  var lines = (ev.lines || []).filter(function (l) { return l !== ev.text; }).slice(-4);
  return controls + '<div class="sim-banner" role="status">' +
    (img ? '<img src="' + img + '" alt="' + escHtml(card.name) + '">' : "") +
    '<div><div class="bt">' + escHtml(ev.text) +
    (ev.targetUid ? ' <span class="sim-arrow">➜ bersaglio evidenziato</span>' : "") + "</div>" +
    (lines.length ? '<div class="bl">' + escHtml(lines.join("\n")) + "</div>" : "") +
    "</div></div>";
}

function eddiesBacksHtml(p) {
  var pl = S.players[p];
  return pl.eddies.map(function (e) {
    var ps = (p === 0 && S.pending && S.pending.type === "payment" && S.pending.selected.indexOf(e.uid) >= 0);
    var pe = (p === 0 && S.pending && S.pending.type === "payment" && !e.spent);
    return '<button type="button" class="sim-eddieback' + (e.spent ? " spent" : "") + (ps ? " pay-sel" : (pe ? " pay-eligible" : "")) +
      '" data-sim-eddie="' + e.uid + '" data-sim-side="' + p + '" aria-label="Eddie' + (e.spent ? " spent" : "") + '">' +
      backLogoSvg(false) + '</button>';
  }).join("");
}
function gigZoneHtml(p, withFixer) {
  var pl = S.players[p];
  return (withFixer ? '<div class="sim-fixerrow">' + fixerDiceHtml(p) + '</div>' : '') +
    '<div class="sim-gigrow" data-zone="gigs-' + p + '">' +
    '<span class="sim-gig-ownerlabel ' + (p === 0 ? "you" : "bot") + '">' +
      (p === 0 ? "I tuoi Gig" : "Gig del bot") +
      (p === 1 ? ' <small>· turno ' + Math.max(S.players[0].turns, S.players[1].turns) + '</small>' : '') +
      '</span>' +
    gigsHtml(p) +
    '<span class="sim-count sim-gigtotal"><b>' + pl.gigs.length + '<small> Gig</small></b>' +
    '<span class="sim-sc"><b>' + streetCred(p) + '</b><small>Street Cred</small></span></span></div>';
}
function mockupBoardHtml() {
  var humanTurn = S.turn === 0 && !S.over && !S.pending;
  var pend = decisionBarHtml();
  var sel = S.pending ? "" : selectionPanelHtml();
  var logLines = S.log.slice(-9).map(function (l) { return '<p>' + escHtml(l) + '</p>'; }).join("");
  var turnLabel = S.over ? (S.winner === 0 ? "HAI VINTO" : "HA VINTO IL BOT")
    : isInitialPending() ? "INIZIO PARTITA"
    : (S.turn === 0 ? "IL TUO TURNO" : "TURNO DEL BOT");
  var turnNo = Math.max(S.players[0].turns, S.players[1].turns);
  var overtime = !S.over && S.players[0].turns >= 7 && S.players[1].turns >= 7;
  var phase = isInitialPending()
    ? (S.pending.type === "mulligan" ? "MULLIGAN \u00b7 DECISIONE" : "TIRO INIZIALE \u00b7 DECISIONE")
    : "Turno " + turnNo + " · " + (S.turn === 0 ? "tu" : "bot") +
    (S.pending ? " · decisione" : " · fase principale") +
    (overtime ? " \u00b7 OVERTIME" : "");
  var turnCounts = "Tu: turno " + S.players[0].turns + " \u00b7 Bot: turno " + S.players[1].turns +
    (overtime ? " \u00b7 Overtime: 7+ Gig vince subito" : "");
  var html = '<div class="sim-stage stage-on mockup">' +
    '<nav class="sim-phonetools" aria-label="Registro, coach e strumenti">' +
    '<button class="btn" data-sim-act="drawer" data-v="log" aria-label="Registro">\u2630</button>' +
    '<button class="btn" data-sim-act="drawer" data-v="coach" aria-label="Coach">◎</button>' +
    '<button class="btn" data-sim-act="drawer" data-v="tools" aria-label="Strumenti manuali">\u2699</button>' +
    '<button class="btn" data-sim-act="stage-toggle" aria-label="Esci dal simulatore">✕</button></nav>' +
    '<div class="sim-board">' + intentHtml() +
    /* riga 1 */
    '<section class="zone z-opphand"><div class="sim-fan opp" data-zone="hand-1" aria-label="Mano avversario: ' +
      S.players[1].hand.length + ' carte">' +
      S.players[1].hand.map(function () { return '<span class="sim-back">' + backLogoSvg(false) + '</span>'; }).join("") +
      '<span class="sim-opphand-count">Mano bot <b>' + S.players[1].hand.length + '</b></span></div></section>' +
    '<section class="zone z-opplegends"><div class="sim-legends" data-zone="legends-1">' +
      S.players[1].legends.map(function (l) { return legendTileHtml(1, l); }).join("") + '</div></section>' +
    '<section class="zone z-partita sim-rightcol"><h3>PARTITA</h3><p>' + escHtml(S.youDeckName.split('—')[0].split('(')[0].trim()) + ' contro ' + escHtml(S.botDeckName.split('—')[0].split('(')[0].trim()) + '</p>' +
      '<div class="sim-roombtns">' +
      '<button class="btn" data-sim-act="new">ARRENDITI</button>' +
      '<button class="btn" data-sim-act="stage-toggle">ESCI</button>' +
      '<button class="btn" data-sim-act="drawer" data-v="tools" aria-label="Strumenti">\u2699</button></div>' +
      '<div class="sim-speedrow">' +
      '<button class="btn" data-sim-act="vis-pause" aria-label="Pausa mosse bot">' + (VIS.paused ? "\u25b6" : "\u23f8") + '</button>' +
      '<button class="btn" data-sim-act="vis-skip" aria-label="Salta animazione">\u23ed</button></div></section>' +
    /* riga 2 */
    '<section class="zone z-oppfixer">' + gigZoneHtml(1, true) +
      '<div class="sim-oppmeta"><span class="sim-bot-eddies-count"><b>' +
      S.players[1].eddies.filter(function (e) { return !e.spent; }).length + '/' + S.players[1].eddies.length +
      '</b><small>Eddies bot</small></span><span data-zone="eddies-1" class="sim-eddies">' + eddiesBacksHtml(1) + '</span>' +
      '<span class="sim-count" data-zone="deck-1"><b>' + S.players[1].deck.length + '</b><small>mazzo</small></span>' +
      trashPileHtml(1) + '</div></section>' +
    '<section class="zone z-oppfield"><div class="sim-fieldrow" data-zone="field-1">' +
      S.players[1].field.map(function (f) { return tileHtml(1, f); }).join("") + '</div></section>' +
    '<section class="zone z-log sim-rightcol">' + (pend ? pend :
      '<div class="sim-log"><p><b>Turno ' + Math.max(S.players[0].turns, S.players[1].turns) + '</b></p>' + logLines + '</div>') + '</section>' +
    /* riga 3 */
    '<section class="zone z-turn"><div class="sim-turnbox"><div class="your' + (S.turn === 0 ? "" : " botturn") + '">' + turnLabel + '</div>' +
      '<div class="phase">' + phase + '</div><div class="sim-turncounts">' + turnCounts + '</div>' +
      (humanTurn ? '<div><button class="btn primary" data-sim-act="end-turn">FINE TURNO</button></div>' : '') +
      gigZoneHtml(0, false) + '</div></section>' +
    '<section class="zone z-youfield"><div class="sim-fieldrow" data-zone="field-0">' +
      S.players[0].field.map(function (f) { return tileHtml(0, f); }).join("") + '</div></section>' +
    '<section class="zone z-sel sim-rightcol">' + (S.pending
      ? '<div class="sim-log">' + logLines + '</div>'
      : (sel || coachPanelHtml())) + '</section>' +
    /* riga 4 */
    '<section class="zone z-youhand"><div class="sim-selldrop" data-zone="sell-0" aria-label="Zona vendita">+1 Eddie</div>' +
      '<div class="sim-fan" data-zone="hand-0">' + S.players[0].hand.map(function (id) {
        return tileHtml(0, { uid: id, n: S.cards[id].n, gear: [] });
      }).join("") + '</div></section>' +
    '<section class="zone z-youlegends"><div class="sim-legends" data-zone="legends-0">' +
      S.players[0].legends.map(function (l) { return legendTileHtml(0, l); }).join("") + '</div></section>' +
    '<section class="zone z-eddies"><div class="sim-eddies" data-zone="eddies-0">' + eddiesBacksHtml(0) + '</div>' +
      '<div class="sim-deckmeta"><span class="sim-count" data-zone="deck-0"><b>' + S.players[0].deck.length + '</b><small>mazzo</small></span>' +
      trashPileHtml(0) +
      '</div></section>' +
    '</div>';
  if (uiDrawer === "log" || uiDrawer === "tools" || uiDrawer === "coach") {
    html += '<div class="sim-drawer"><div class="sim-drawer-head"><span class="sim-label">' +
      (uiDrawer === "log" ? "Registro partita" : uiDrawer === "coach" ? "Coach" : "Strumenti manuali") + '</span>' +
      '<button class="btn x" data-sim-act="drawer" data-v="" aria-label="Chiudi">\u2715</button></div>' +
      (uiDrawer === "log" ? '<div class="sim-log">' + S.log.slice(-80).map(function (l) { return "<div>" + escHtml(l) + "</div>"; }).join("") + "</div>"
       : uiDrawer === "coach" ? coachPanelHtml()
                          : manualToolsHtml()) + '</div>';
  }
  html += '</div>' + initialDecisionHtml();
  if (uiDrawer === "trash0" || uiDrawer === "trash1") html += trashHtml(+uiDrawer.slice(5));
  return html;
}
function boardHtml() {
  var humanTurn = S.turn === 0 && !S.over && !S.pending;
  var stageOn = stageEnabled();
  if (stageOn) return mockupBoardHtml();
  var html = '<div class="sim-stage' + (stageOn ? " stage-on" : " stage-off") + '">' + visBannerHtml() +
    '<div class="sim-board"><div class="sim-maincol">' + sideHtml(1) + sideHtml(0) + "</div>" +
    (stageOn ? '<div class="sim-rightcol">' + decisionBarHtml() + selectionPanelHtml() + coachPanelHtml() + "</div>" : "") + "</div>";
  if (uiDrawer === "log") {
    html += '<div class="sim-drawer"><div class="sim-drawer-head">' +
      '<span class="sim-label">Registro partita</span>' +
      '<button class="btn x" data-sim-act="drawer" data-v="" aria-label="Chiudi registro">✕</button></div>' +
      '<div class="sim-log">' +
      S.log.slice(-80).map(function (l) { return "<div>" + escHtml(l) + "</div>"; }).join("") +
      "</div></div>";
  } else if (uiDrawer === "tools") {
    html += '<div class="sim-drawer"><div class="sim-drawer-head">' +
      '<span class="sim-label">Strumenti manuali</span>' +
      '<button class="btn x" data-sim-act="drawer" data-v="" aria-label="Chiudi strumenti">✕</button></div>' +
      manualToolsHtml() + "</div>";
  }
  if (!stageOn) html += decisionBarHtml() + initialDecisionHtml() + (S.pending ? "" : selectionPanelHtml());
  html += '<div class="sim-actionbar">' +
    '<span class="matchup"><b>' + escHtml(S.youDeckName) + "</b> vs <b>" +
    escHtml(S.botDeckName) + "</b>" +
    (S.over ? " · <b>Finita: " + (S.winner === 0 ? "hai vinto! 🏆" : "ha vinto il bot") + "</b>" : "") +
    "</span>" +
    (humanTurn ? '<button class="btn" data-sim-act="call">Chiama Legend (1 €$)</button>' +
      '<button class="btn primary" data-sim-act="end-turn">Fine turno ▸</button>' : "") +
    '<button class="btn" data-sim-act="drawer" data-v="tools" aria-label="Strumenti manuali" title="Strumenti manuali">⚙</button>' +
    '<button class="btn" data-sim-act="drawer" data-v="log" aria-label="Registro" title="Registro">☰</button>' +
    '<button class="btn" data-sim-act="stage-toggle" title="Nuova scena / classica">' + (stageOn ? "Scena classica" : "Nuova scena") + '</button>' +
    '<button class="btn" data-sim-act="new">Nuova partita</button>' +
    "</div></div>";
  if (uiDrawer === "trash0" || uiDrawer === "trash1") html += trashHtml(+uiDrawer.slice(5));
  return html;
}

/* ---------- Animazioni fisiche delle mosse (FLIP/WAAPI) ----------
   Overlay carta in volo da una zona all'altra con giro/rivelazione,
   affondi d'attacco, dado Gig che rotola. Solo transform/opacity.
   Rispetta prefers-reduced-motion: nessuna animazione, solo banner. */
function visReducedMotion() {
  return typeof window !== "undefined" && window.matchMedia &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
function captureRects() {
  var snap = { uid: {}, zone: {}, spent: {} };
  if (typeof document === "undefined") return snap;
  document.querySelectorAll("[data-sim-card],[data-sim-legend]").forEach(function (el) {
    var id = el.dataset.simCard || el.dataset.simLegend;
    snap.uid[id] = el.getBoundingClientRect();
    if (el.classList.contains("spent")) snap.spent[id] = 1;
  });
  document.querySelectorAll("[data-zone]").forEach(function (el) {
    snap.zone[el.dataset.zone] = el.getBoundingClientRect();
  });
  return snap;
}
function rectNowUid(id) {
  if (!id || typeof document === "undefined") return null;
  var el = document.querySelector('[data-sim-card="' + id + '"],[data-sim-legend="' + id + '"]');
  return el ? { rect: el.getBoundingClientRect(), el: el } : null;
}
function rectNowZone(z) {
  if (!z || typeof document === "undefined") return null;
  var el = document.querySelector('[data-zone="' + z + '"]');
  return el ? { rect: el.getBoundingClientRect(), el: el } : null;
}
function flyCard(from, to, opts) {
  opts = opts || {};
  if (!from || !to || visReducedMotion()) return;
  var dur = Math.min(1100, Math.max(420, visDelay() * 0.78));
  if (opts.fast) dur = Math.round(dur * 0.55); // mosse tue: brevi, input libero
  var el = document.createElement("div");
  el.className = "sim-fly";
  el.style.left = from.left + "px"; el.style.top = from.top + "px";
  el.style.width = from.width + "px"; el.style.height = from.height + "px";
  var img = opts.img ? '<img src="' + opts.img + '" alt="">' : "";
  el.innerHTML = img + '<div class="flyback">' + backLogoSvg(false) + '</div>';
  document.body.appendChild(el);
  var imgEl = el.querySelector("img"), backEl = el.querySelector(".flyback");
  var showBackFirst = opts.backStart || !opts.img;
  if (imgEl) imgEl.style.opacity = showBackFirst ? "0" : "1";
  backEl.style.opacity = showBackFirst ? "1" : "0";
  var dx = (to.left + to.width / 2) - (from.left + from.width / 2);
  var dy = (to.top + to.height / 2) - (from.top + from.height / 2);
  var scale = Math.max(0.35, Math.min(1.6, to.width / Math.max(1, from.width)));
  var flip = opts.flip ? " rotateY(360deg)" : "";
  var anim = el.animate([
    { transform: "translate(0,0) scale(1) rotate(0deg)", opacity: 1 },
    { transform: "translate(" + dx * 0.5 + "px," + (dy * 0.5 - 46) + "px) scale(" +
        ((1 + scale) / 2 * 1.12) + ")" + (opts.flip ? " rotateY(180deg)" : " rotate(-3deg)"),
      opacity: 1, offset: 0.55 },
    { transform: "translate(" + dx + "px," + dy + "px) scale(" + scale + ")" + flip,
      opacity: opts.fadeOut ? 0 : 1 }
  ], { duration: dur, easing: "cubic-bezier(.22,.9,.28,1)", fill: "forwards" });
  if (opts.flip && imgEl) {
    var toBack = !!opts.backEnd;
    imgEl.animate([{ opacity: showBackFirst ? 0 : 1, offset: 0 },
                   { opacity: showBackFirst ? 0 : 1, offset: 0.45 },
                   { opacity: toBack ? 0 : 1, offset: 0.6 },
                   { opacity: toBack ? 0 : 1, offset: 1 }],
                  { duration: dur, fill: "forwards" });
    backEl.animate([{ opacity: showBackFirst ? 1 : 0, offset: 0 },
                    { opacity: showBackFirst ? 1 : 0, offset: 0.45 },
                    { opacity: toBack ? 1 : 0, offset: 0.6 },
                    { opacity: toBack ? 1 : 0, offset: 1 }],
                   { duration: dur, fill: "forwards" });
  }
  var done = function () { el.remove(); };
  if (anim.finished && anim.finished.then) anim.finished.then(done).catch(done);
  else setTimeout(done, dur + 60);
}
function lungeEl(el, targetRect, back) {
  if (!el || !targetRect || visReducedMotion()) return;
  var r = el.getBoundingClientRect();
  var dx = (targetRect.left + targetRect.width / 2) - (r.left + r.width / 2);
  var dy = (targetRect.top + targetRect.height / 2) - (r.top + r.height / 2);
  var k = back ? 0.72 : 0.66;
  var endSpent = el.classList && el.classList.contains("spent");
  el.animate([
    { transform: "translate(0,0) scale(1)", filter: "drop-shadow(0 4px 8px rgba(0,0,0,.5))" },
    /* anticipazione: indietreggia e si carica */
    { transform: "translate(" + (-dx * 0.07) + "px," + (-dy * 0.07 + 10) + "px) scale(1.1) rotate(" +
        (dx >= 0 ? -6 : 6) + "deg)", filter: "drop-shadow(0 18px 22px rgba(0,0,0,.7)) brightness(1.15)", offset: 0.22 },
    { transform: "translate(" + dx * 0.3 + "px," + (dy * 0.3 - 42) + "px) scale(1.22) rotate(" +
        (dx >= 0 ? -4 : 4) + "deg)", filter: "drop-shadow(0 24px 28px rgba(0,0,0,.7))", offset: 0.38 },
    /* affondo rapido sull'impatto */
    { transform: "translate(" + dx * k + "px," + dy * k + "px) scale(1.38) rotate(" +
        (dx >= 0 ? 8 : -8) + "deg)", filter: "drop-shadow(0 28px 34px rgba(255,42,109,.55)) brightness(1.3)", offset: 0.54 },
    { transform: "translate(" + dx * k * 0.97 + "px," + (dy * k * 0.97 - 4) + "px) scale(1.3)", offset: 0.62 },
    { transform: "translate(" + dx * k * 0.82 + "px," + (dy * k * 0.82 - 14) + "px) scale(1.16)", offset: 0.76 },
    endSpent
      ? { transform: "translate(0,0) rotate(90deg) scale(.72)", filter: "brightness(.62) saturate(.75)" }
      : { transform: "translate(0,0) scale(1)", filter: "drop-shadow(0 4px 8px rgba(0,0,0,.5))" }
  ], { duration: Math.min(1350, Math.max(720, visDelay() * 0.98)),
       easing: "cubic-bezier(.2,.9,.3,1)" });
  el.style.zIndex = 70; el.style.position = "relative";
}
function pulseEl(el) {
  if (!el || visReducedMotion()) return;
  el.animate([{ transform: "scale(1)" }, { transform: "scale(1.16) rotate(-2deg)", offset: 0.4 },
              { transform: "scale(1)" }],
             { duration: Math.min(800, Math.max(360, visDelay() * 0.6)), easing: "ease-out" });
}
function animateDieRoll(die, value, side, human, targetRect) {
  if (typeof document === "undefined" || visReducedMotion()) return;
  document.querySelectorAll(".sim-dieroll").forEach(function (el) { el.remove(); });
  if (VIS.dieTimer) { clearInterval(VIS.dieTimer); VIS.dieTimer = null; }
  var dur = Math.min(1500, Math.max(650, visDelay() * 0.95));
  if (human) dur = Math.round(dur * 0.72);
  var el = document.createElement("div");
  el.className = "sim-dieroll" + (side === 0 ? " you" : "");
  el.innerHTML = '<div class="die d' + die + '">' + value + '</div>' +
    '<div class="lbl">' + (side === 0 ? "Tuo Gig" : "Gig bot") + " \u00b7 d" + die + "</div>";
  document.body.appendChild(el);
  var dieEl = el.querySelector(".die");
  var started = Date.now();
  VIS.dieTimer = setInterval(function () {
    if (VIS.paused) return;
    var t = (Date.now() - started) / dur;
    if (t >= 0.72) {
      dieEl.textContent = value;
      clearInterval(VIS.dieTimer); VIS.dieTimer = null;
    } else dieEl.textContent = 1 + Math.floor(Math.random() * die);
  }, 70);
  var dx = 0, dy = 0;
  if (targetRect) {
    dx = (targetRect.left + targetRect.width / 2) - window.innerWidth / 2;
    dy = (targetRect.top + targetRect.height / 2) - window.innerHeight * 0.42;
  }
  var anim = el.animate([
    { transform: "translate(-50%,-50%) translate(-160px,-190px) rotate(-260deg) scale(.55)", opacity: 0 },
    { transform: "translate(-50%,-50%) translate(-50px,-60px) rotate(120deg) scale(1.12)", opacity: 1, offset: 0.34 },
    { transform: "translate(-50%,-50%) translate(28px,26px) rotate(-38deg) scale(.94)", opacity: 1, offset: 0.58 },
    { transform: "translate(-50%,-50%) translate(0,0) rotate(0deg) scale(1.18)", opacity: 1, offset: 0.76 },
    { transform: "translate(-50%,-50%) translate(0,0) rotate(0deg) scale(1)", opacity: 1, offset: 0.86 },
    { transform: "translate(-50%,-50%) translate(" + dx + "px," + dy + "px) rotate(24deg) scale(.34)", opacity: 0 }
  ], { duration: dur, easing: "cubic-bezier(.2,.85,.3,1)", fill: "forwards" });
  var done = function () {
    if (VIS.dieTimer) { clearInterval(VIS.dieTimer); VIS.dieTimer = null; }
    el.remove();
  };
  if (anim.finished && anim.finished.then) anim.finished.then(done).catch(done);
  else setTimeout(done, dur + 60);
}

var prevPowMap = {};
function flyDie(from, to, die, value, human) {
  if (!from || !to || typeof document === "undefined" || visReducedMotion()) return;
  var el = document.createElement("div");
  el.className = "sim-flydie sim-gig die d" + die + (human ? " owner-you" : " owner-bot");
  var w = Math.max(40, Math.min(58, to.width || 46));
  el.style.left = (from.left + from.width / 2 - w / 2) + "px";
  el.style.top = (from.top + from.height / 2 - w / 2) + "px";
  el.style.width = w + "px"; el.style.height = w + "px"; el.style.fontSize = "20px";
  el.textContent = value;
  document.body.appendChild(el);
  var dx = (to.left + to.width / 2) - (from.left + from.width / 2);
  var dy = (to.top + to.height / 2) - (from.top + from.height / 2);
  var anim = el.animate([
    { transform: "translate(0,0) scale(1) rotate(0deg)", opacity: 1 },
    { transform: "translate(0,-26px) scale(1.45) rotate(-24deg)", opacity: 1, offset: 0.16 },
    { transform: "translate(" + dx * 0.42 + "px," + (dy * 0.42 - 110) + "px) scale(1.65) rotate(170deg)", opacity: 1, offset: 0.46 },
    { transform: "translate(" + dx + "px," + (dy - 22) + "px) scale(1.25) rotate(332deg)", opacity: 1, offset: 0.74 },
    { transform: "translate(" + dx + "px," + dy + "px) scale(0.88) rotate(360deg)", opacity: 1, offset: 0.84 },
    { transform: "translate(" + dx + "px," + (dy - 13) + "px) scale(1.08) rotate(360deg)", opacity: 1, offset: 0.92 },
    { transform: "translate(" + dx + "px," + dy + "px) scale(1) rotate(360deg)", opacity: 0 }
  ], { duration: human ? 1050 : 1550, easing: "cubic-bezier(.22,.9,.28,1)", fill: "forwards" });
  var done = function () { el.remove(); };
  if (anim.finished && anim.finished.then) anim.finished.then(done).catch(done);
  else setTimeout(done, 1650);
}
function animatePowerChanges() {
  if (typeof document === "undefined" || visReducedMotion()) return;
  document.querySelectorAll("[data-pow-uid]").forEach(function (el) {
    var uid = el.dataset.powUid, now = +el.dataset.pow;
    var prev = prevPowMap[uid];
    prevPowMap[uid] = now;
    if (prev == null || prev === now) return;
    el.classList.add(now > prev ? "pow-up" : "pow-down");
    var t0 = performance.now(), dur = 650;
    (function tick(t) {
      var k = Math.min(1, (t - t0) / dur);
      el.textContent = "ATK " + Math.round(prev + (now - prev) * k);
      if (k < 1) requestAnimationFrame(tick);
      else { el.textContent = "ATK " + now; setTimeout(function () {
        el.classList.remove("pow-up", "pow-down"); }, 900); }
    })(t0);
    el.animate([{ transform: "scale(1)" }, { transform: "scale(1.45)", offset: 0.4 },
                { transform: "scale(1)" }], { duration: 650, easing: "ease-out" });
  });
  document.querySelectorAll(".sim-gigtotal").forEach(function (el) {
    el.classList.remove("sc-pulse"); void el.offsetWidth; el.classList.add("sc-pulse");
  });
}

function impactRing(rect, delay) {
  if (!rect || typeof document === "undefined" || visReducedMotion()) return;
  setTimeout(function () {
    var el = document.createElement("div"); el.className = "sim-impact";
    var w = Math.max(rect.width, rect.height) * 1.05;
    el.style.left = (rect.left + rect.width / 2 - w / 2) + "px";
    el.style.top = (rect.top + rect.height / 2 - w / 2) + "px";
    el.style.width = w + "px"; el.style.height = w + "px";
    document.body.appendChild(el);
    var a = el.animate([
      { transform: "scale(.35)", opacity: 1 },
      { transform: "scale(1.25)", opacity: .95, offset: 0.45 },
      { transform: "scale(1.75)", opacity: 0 }
    ], { duration: 620, easing: "cubic-bezier(.2,.9,.3,1)", fill: "forwards" });
    var done = function () { el.remove(); };
    if (a.finished && a.finished.then) a.finished.then(done).catch(done);
    else setTimeout(done, 680);
  }, delay || 0);
}
function boardShake(delay, strong) {
  if (typeof document === "undefined" || visReducedMotion()) return;
  setTimeout(function () {
    var board = document.querySelector("#view-sim .sim-board") ||
                document.querySelector("#view-sim .sim-stage");
    if (!board || !board.animate) return;
    var a = strong ? 9 : 5;
    board.animate([
      { transform: "translate(0,0)" },
      { transform: "translate(-" + a + "px," + (a * 0.5) + "px) rotate(-.35deg)", offset: 0.18 },
      { transform: "translate(" + a + "px,-" + (a * 0.6) + "px) rotate(.35deg)", offset: 0.38 },
      { transform: "translate(-" + (a * 0.6) + "px,-" + (a * 0.3) + "px)", offset: 0.58 },
      { transform: "translate(" + (a * 0.4) + "px," + (a * 0.3) + "px)", offset: 0.78 },
      { transform: "translate(0,0)" }
    ], { duration: 460, easing: "ease-in-out" });
  }, delay || 0);
}
function shockwave(rect, delay, strong) {
  if (!rect || typeof document === "undefined" || visReducedMotion()) return;
  boardShake(delay, strong);
  setTimeout(function () {
    var cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
    var base = Math.max(rect.width, rect.height);
    var flash = document.createElement("div"); flash.className = "sim-flash";
    var fw = base * 1.9;
    flash.style.left = (cx - fw / 2) + "px"; flash.style.top = (cy - fw / 2) + "px";
    flash.style.width = fw + "px"; flash.style.height = fw + "px";
    document.body.appendChild(flash);
    var fa = flash.animate([
      { transform: "scale(.35)", opacity: 1 },
      { transform: "scale(1.25)", opacity: 0 }
    ], { duration: 420, easing: "ease-out", fill: "forwards" });
    var fdone = function () { flash.remove(); };
    if (fa.finished && fa.finished.then) fa.finished.then(fdone).catch(fdone);
    else setTimeout(fdone, 480);
    [0, 110].forEach(function (off, ri) {
      setTimeout(function () {
        var el = document.createElement("div");
        el.className = "sim-shock" + (ri ? " r2" : "");
        var w = base * (ri ? 0.8 : 1.0);
        el.style.left = (cx - w / 2) + "px"; el.style.top = (cy - w / 2) + "px";
        el.style.width = w + "px"; el.style.height = w + "px";
        document.body.appendChild(el);
        var a = el.animate([
          { transform: "scale(.3)", opacity: 1 },
          { transform: "scale(1.5)", opacity: .95, offset: 0.45 },
          { transform: "scale(" + (strong ? 2.5 : 2.1) + ")", opacity: 0 }
        ], { duration: 680, easing: "cubic-bezier(.15,.85,.25,1)", fill: "forwards" });
        var done = function () { el.remove(); };
        if (a.finished && a.finished.then) a.finished.then(done).catch(done);
        else setTimeout(done, 740);
      }, off);
    });
    for (var i = 0; i < (strong ? 18 : 12); i++) {
      var sp = document.createElement("div"); sp.className = "sim-spark";
      var len = 16 + Math.random() * 30;
      sp.style.left = cx + "px"; sp.style.top = cy + "px";
      sp.style.width = len + "px"; sp.style.height = "3px";
      document.body.appendChild(sp);
      var ang = Math.random() * Math.PI * 2;
      var dist = base * (0.55 + Math.random() * 0.75);
      var sa = sp.animate([
        { transform: "translate(0,0) rotate(" + (ang * 180 / Math.PI) + "deg) scaleX(.4)", opacity: 1 },
        { transform: "translate(" + Math.cos(ang) * dist + "px," + Math.sin(ang) * dist +
            "px) rotate(" + (ang * 180 / Math.PI) + "deg) scaleX(1)", opacity: 0 }
      ], { duration: 480 + Math.random() * 260, easing: "cubic-bezier(.15,.8,.3,1)", fill: "forwards" });
      (function (node, anim) { var d = function () { node.remove(); };
        if (anim.finished && anim.finished.then) anim.finished.then(d).catch(d);
        else setTimeout(d, 820); })(sp, sa);
    }
  }, delay || 0);
}
function powerVsBadge(rect, atkPow, defPow, delay) {
  if (!rect || atkPow == null || defPow == null || typeof document === "undefined" || visReducedMotion()) return;
  setTimeout(function () {
    var el = document.createElement("div"); el.className = "sim-power-vs";
    el.textContent = atkPow + "⚔  vs  " + defPow + "⚔";
    el.style.left = (rect.left + rect.width / 2) + "px";
    el.style.top = (rect.top - 14) + "px";
    document.body.appendChild(el);
    var a = el.animate([
      { transform: "translate(-50%,-50%) scale(.6)", opacity: 0 },
      { transform: "translate(-50%,-50%) scale(1.12)", opacity: 1, offset: 0.3 },
      { transform: "translate(-50%,-50%) scale(1)", opacity: 1, offset: 0.75 },
      { transform: "translate(-50%,-70%) scale(1)", opacity: 0 }
    ], { duration: 1250, easing: "ease-out", fill: "forwards" });
    var done = function () { el.remove(); };
    if (a.finished && a.finished.then) a.finished.then(done).catch(done);
    else setTimeout(done, 1320);
  }, delay || 0);
}
function defeatGhost(id, fromRect, trashRect) {
  if (!fromRect || typeof document === "undefined" || visReducedMotion()) return;
  shockwave(fromRect, 0, true);
  var c = S.cards[id] ? CARDS[S.cards[id].n] : null;
  var img = c ? cardImgUrl(c) : null;
  var el = document.createElement("div"); el.className = "sim-fly";
  el.style.left = fromRect.left + "px"; el.style.top = fromRect.top + "px";
  el.style.width = fromRect.width + "px"; el.style.height = fromRect.height + "px";
  el.innerHTML = (img ? '<img src="' + img + '" alt="">' : "") +
    '<div class="flyback">' + backLogoSvg(false) + '</div>';
  document.body.appendChild(el);
  for (var i = 0; i < 14; i++) {
    var f = document.createElement("div"); f.className = "sim-fragment";
    var sz = 8 + Math.random() * 16;
    f.style.left = (fromRect.left + Math.random() * fromRect.width) + "px";
    f.style.top = (fromRect.top + Math.random() * fromRect.height) + "px";
    f.style.width = sz + "px"; f.style.height = sz + "px";
    document.body.appendChild(f);
    var fa = f.animate([
      { transform: "translate(0,0) rotate(0deg) scale(1)", opacity: 1 },
      { transform: "translate(" + (Math.random() * 180 - 90) + "px," +
          (Math.random() * 160 - 40) + "px) rotate(" + (Math.random() * 540 - 270) +
          "deg) scale(.2)", opacity: 0 }
    ], { duration: 780 + Math.random() * 350, easing: "cubic-bezier(.2,.8,.3,1)", fill: "forwards" });
    (function (node, anim) { var d = function () { node.remove(); };
      if (anim.finished && anim.finished.then) anim.finished.then(d).catch(d);
      else setTimeout(d, 1200); })(f, fa);
  }
  var dx = 0, dy = 70;
  if (trashRect) {
    dx = (trashRect.left + trashRect.width / 2) - (fromRect.left + fromRect.width / 2);
    dy = (trashRect.top + trashRect.height / 2) - (fromRect.top + fromRect.height / 2);
  }
  var a = el.animate([
    { transform: "translate(0,0) scale(1.06) rotate(0deg)", opacity: 1, filter: "brightness(1.7) saturate(1.4)" },
    { transform: "translate(" + dx * 0.3 + "px," + (dy * 0.3 - 46) + "px) scale(.82) rotate(-9deg)", opacity: .92, filter: "brightness(1.15) grayscale(.35)", offset: 0.42 },
    { transform: "translate(" + dx + "px," + dy + "px) scale(.28) rotate(16deg)", opacity: 0, filter: "grayscale(.9) brightness(.6)" }
  ], { duration: 1180, easing: "cubic-bezier(.22,.9,.28,1)", fill: "forwards" });
  var done = function () { el.remove(); };
  if (a.finished && a.finished.then) a.finished.then(done).catch(done);
  else setTimeout(done, 1250);
}
function animateDefeated(before, ev) {
  if (!before || !before.uid || ev.kind === "sell" || ev.kind === "program") return;
  Object.keys(before.uid).forEach(function (id) {
    if (rectNowUid(id)) return;
    var owner = S.players[1].trash.indexOf(id) >= 0 ? 1 :
                (S.players[0].trash.indexOf(id) >= 0 ? 0 : null);
    if (owner == null) return;
    var tr = rectNowZone("trash-" + owner);
    defeatGhost(id, before.uid[id], tr ? tr.rect : null);
  });
}
function animateEvent(ev, before) {
  if (!ev || typeof document === "undefined" || visReducedMotion()) return;
  before = before || { uid: {}, zone: {}, spent: {} };
  animatePowerChanges();
  var card = ev.uid && S.cards[ev.uid] ? CARDS[S.cards[ev.uid].n] : null;
  var img = card ? cardImgUrl(card) : null;
  var now = rectNowUid(ev.uid);
  var tgt = rectNowUid(ev.targetUid) || rectNowZone(ev.zone);
  var side = ev.human ? 0 : 1;
  var handBot = before.zone["hand-" + side] ||
    (rectNowZone("hand-" + side) || {}).rect;
  /* Legends/Eddies appena spent per pagare: rotazione visibile */
  var spentIdx = 0;
  document.querySelectorAll("[data-sim-legend].spent,[data-sim-card].spent").forEach(function (el) {
    var id = el.dataset.simLegend || el.dataset.simCard;
    if (id && !before.spent[id] && before.uid[id]) {
      el.animate([{ transform: "rotate(0deg) scale(1)" },
                  { transform: "rotate(90deg) scale(.82)", offset: 0.7 },
                  { transform: "rotate(90deg) scale(.74)" }],
                 { duration: 520, delay: (spentIdx++) * 240, easing: "ease-out" });
    }
  });
  animateDefeated(before, ev);
  switch (ev.kind) {
    case "play": case "equip":
      if (now) flyCard(before.uid[ev.uid] || handBot, now.rect,
        { img: img, backStart: true, flip: true, fast: ev.human });
      break;
    case "gosolo":
      if (now) flyCard(before.uid[ev.uid] || handBot, now.rect,
        { img: img, backStart: true, flip: true, fast: ev.human });
      break;
    case "program": {
      var trash = rectNowZone("trash-" + side);
      var center = rectNowZone("field-" + side);
      if (center) flyCard(handBot, center.rect, { img: img, backStart: true, flip: true, fadeOut: true, fast: ev.human });
      else if (trash) flyCard(handBot, trash.rect, { img: img, backStart: true, flip: true, fadeOut: true, fast: ev.human });
      break;
    }
    case "sell": {
      var ed = rectNowZone("eddies-" + side);
      if (ed) flyCard(handBot, ed.rect, { img: img, backStart: false, backEnd: true, flip: true, fadeOut: true, fast: ev.human });
      break;
    }
    case "call":
      if (now) now.el.animate(
        [{ transform: "rotateY(0deg) scale(1)" },
         { transform: "rotateY(90deg) scale(1.12)", offset: 0.5 },
         { transform: "rotateY(0deg) scale(1.06)" }],
        { duration: Math.min(900, Math.max(420, visDelay() * 0.7)), easing: "ease-in-out" });
      break;
    case "spend": case "action": case "choice":
      if (now) pulseEl(now.el);
      break;
    case "attack": case "attack-you": {
      if (now && tgt) lungeEl(now.el, tgt.rect, false);
      var impactDelay = Math.min(680, Math.max(340, visDelay() * 0.52));
      if (tgt) {
        impactRing(tgt.rect, impactDelay);
        shockwave(tgt.rect, impactDelay, !!ev.targetUid);
        if (ev.targetUid) powerVsBadge(tgt.rect, ev.power, ev.targetPower, impactDelay - 120);
        else if (tgt.el) {
          tgt.el.classList.add("vis-gigtgt");
          setTimeout(function () { tgt.el.classList.remove("vis-gigtgt"); }, 1500);
          tgt.el.querySelectorAll(".sim-gig").forEach(function (g, gi) {
            g.animate([{ transform: "scale(1)" },
                       { transform: "scale(1.3) rotate(-6deg)", offset: 0.45 },
                       { transform: "scale(1)" }],
                      { duration: 620, delay: impactDelay + gi * 90, easing: "ease-out" });
          });
        }
      }
      if (tgt && tgt.el && tgt.el.classList.contains("sim-card")) {
        var tEl = tgt.el;
        setTimeout(function () {
          tEl.animate([
            { transform: "translate(0,0) scale(1)", filter: "brightness(1)" },
            { transform: "translate(-11px,4px) scale(.94) rotate(-3deg)", filter: "brightness(1.9) saturate(1.5)", offset: 0.28 },
            { transform: "translate(9px,-3px) scale(1.03) rotate(2deg)", filter: "brightness(1.25)", offset: 0.55 },
            { transform: "translate(-5px,0) scale(1)", offset: 0.78 },
            { transform: "translate(0,0) scale(1)", filter: "brightness(1)" }],
                      { duration: 560, easing: "ease-in-out" });
        }, impactDelay);
      }
      break; }
    case "block":
      if (now && tgt) { lungeEl(now.el, tgt.rect, true);
        shockwave(tgt.rect, Math.min(620, Math.max(320, visDelay() * 0.5)), true); }
      break;
    case "steal": {
      var fromG = (rectNowZone("gigs-" + (1 - side)) || {}).rect;
      var toG = (rectNowZone("gigs-" + side) || {}).rect;
      flyDie(fromG, toG, ev.die || 6, ev.value != null ? ev.value : "?", ev.human);
      if (toG) { impactRing(toG, ev.human ? 820 : 1220);
        shockwave(toG, ev.human ? 820 : 1220, false); }
      if (tgt && tgt.el) setTimeout(function () { pulseEl(tgt.el); }, ev.human ? 820 : 1220);
      break; }
    case "draw": {
      var deck = (rectNowZone("deck-" + side) || {}).rect;
      var hand = (rectNowZone("hand-" + side) || {}).rect;
      if (deck && hand) flyCard(deck, hand, { backStart: true, fast: ev.human });
      break;
    }
    case "gig": {
      var gz = document.querySelector('[data-zone="gigs-' + side + '"]');
      var chips = gz ? gz.querySelectorAll(".sim-gig") : [];
      var chip = chips[chips.length - 1];
      var gigSide = ev.side != null ? ev.side : side;
      var lastGig = S.players[gigSide].gigs[S.players[gigSide].gigs.length - 1];
      animateDieRoll(ev.die || (lastGig && lastGig.die) || 6,
                     ev.value != null ? ev.value : (lastGig && lastGig.value),
                     gigSide, ev.human,
                     chip ? chip.getBoundingClientRect() : null);
      if (chip) chip.animate(
        [{ transform: "scale(.4)", opacity: 0 },
         { transform: "scale(1.35)", opacity: 1, offset: 0.75 },
         { transform: "scale(1)", opacity: 1 }],
        { duration: Math.min(1300, Math.max(650, visDelay() * 0.9)),
          easing: "cubic-bezier(.2,.9,.3,1.2)" });
      break;
    }
    case "firstroll": {
      animateDieRoll(20, ev.winner === 0 ? ev.youRoll : ev.botRoll, ev.winner, false, null);
      break;
    }
    case "mulligan": {
      var backs = document.querySelectorAll('[data-zone="hand-' + side + '"] .sim-back, [data-zone="hand-' + side + '"] .sim-card');
      backs.forEach(function (b, i) {
        b.animate([{ transform: "rotate(0deg) translateY(0)" },
                   { transform: "rotate(" + (i % 2 ? 14 : -14) + "deg) translateY(-16px)", offset: 0.5 },
                   { transform: "rotate(0deg) translateY(0)" }],
                  { duration: 620, delay: i * 55, easing: "ease-in-out" });
      });
      break;
    }
    case "resolve": {
      /* Carta sconfitta: vola nel Trash del proprietario */
      [ev.targetUid, ev.uid].forEach(function (id) {
        if (!id || !before.uid[id] || rectNowUid(id)) return;
        var owner = S.players[1].trash.indexOf(id) >= 0 ? 1 :
                    (S.players[0].trash.indexOf(id) >= 0 ? 0 : null);
        if (owner == null) return;
        var tr = rectNowZone("trash-" + owner);
        var c2 = S.cards[id] ? CARDS[S.cards[id].n] : null;
        if (tr) flyCard(before.uid[id], tr.rect,
          { img: c2 ? cardImgUrl(c2) : null, fadeOut: true, fast: ev.human });
      });
      if (now) pulseEl(now.el);
      break;
    }
    default:
      if (now) pulseEl(now.el);
  }
}
/* Layout per dispositivo: viewport + orientamento + pointer, non user-agent.
   phone: lato corto <=520 (iPhone). tablet: lato corto <=1100 con touch,
   o finestra <=1366 sul lato lungo (iPad). Oltre: desktop. */
function simLayoutInfo() {
  if (typeof window === "undefined") return { device: "desktop", orientation: "landscape", touch: false, w: 0, h: 0 };
  var vv = window.visualViewport;
  var w = Math.round((vv && vv.width) || window.innerWidth || 0);
  var h = Math.round((vv && vv.height) || window.innerHeight || 0);
  var coarse = !!(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
  var shortSide = Math.min(w, h), longSide = Math.max(w, h);
  var device = shortSide <= 520 ? "phone"
    : (shortSide <= 1100 && (coarse || longSide <= 1366)) ? "tablet" : "desktop";
  return { device: device, orientation: h >= w ? "portrait" : "landscape",
           touch: coarse, w: w, h: h };
}
function applySimLayout() {
  if (typeof document === "undefined") return null;
  var info = simLayoutInfo();
  var view = document.getElementById("view-sim");
  var targets = [];
  if (view) targets.push(view);
  var stage = document.querySelector("#view-sim .sim-stage");
  if (stage) targets.push(stage);
  var all = ["sim-phone", "sim-tablet", "sim-desktop", "sim-portrait",
             "sim-landscape", "sim-touch", "sim-mouse"];
  targets.forEach(function (el) {
    all.forEach(function (c) { el.classList.remove(c); });
    el.classList.add("sim-" + info.device, "sim-" + info.orientation,
                     info.touch ? "sim-touch" : "sim-mouse");
    el.dataset.simLayout = info.device + "-" + info.orientation;
  });
  return info;
}
function simPhonePortrait(info) {
  info = info || simLayoutInfo();
  return info.device === "phone" && info.orientation === "portrait";
}
function simRotateGateHtml() {
  return '<div class="sim-rotate-gate" role="alert">' +
    '<div class="sim-rotate-icon" aria-hidden="true">▭</div>' +
    '<h3>Ruota l\u2019iPhone in orizzontale</h3>' +
    '<p>Il simulatore su telefono si gioca solo in orizzontale: ' +
    (S ? "la partita è in pausa e riprende da dove eri." :
     simPendingStart ? "la partita parte appena ruoti, con i mazzi già scelti." :
         "ruota per iniziare.") + '</p></div>';
}
var simGateWasPortrait = false;
var simPendingStart = null; /* start/resume premuto in portrait: parte ruotando */
function executeSimPendingStart() {
  var ps = simPendingStart; simPendingStart = null;
  if (!ps) return false;
  if (ps.resume) {
    S = loadSim();
    if (S && S.punkBoard) { punkSync(); renderSim();
      if (S.punkWaiting && S.punkWaiting.owner === "p2") scheduleBot(); }
    else { renderSim(); afterPending(); }
    return true;
  }
  newGame(ps.you, ps.bot, ps.firstVal === "random" ? {} : { first: +ps.firstVal });
  if (ps.classic && S) S.players[1].botClassic = true;
  renderSim();
  return true;
}
function updateSimViewport() {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  var vv = window.visualViewport;
  var h = Math.round((vv && vv.height) || window.innerHeight || 0);
  var w = Math.round((vv && vv.width) || window.innerWidth || 0);
  if (h > 0) document.documentElement.style.setProperty("--sim-vh", h + "px");
  if (w > 0) document.documentElement.style.setProperty("--sim-vw", w + "px");
  var info = applySimLayout();
  var gate = simPhonePortrait(info);
  if (gate !== simGateWasPortrait) {
    simGateWasPortrait = gate;
    if (gate) {
      VIS.portraitPaused = true;
      if (botTimer) { clearTimeout(botTimer); botTimer = null; }
      if (VIS.timer) { clearTimeout(VIS.timer); VIS.timer = null; }
      clearVisCurrent();
    } else if (simPendingStart && !S) {
      VIS.portraitPaused = false;
      executeSimPendingStart();
      return;
    } else if (VIS.portraitPaused) {
      VIS.portraitPaused = false;
      renderSim();
      if (S && !S.over && !S.pending && S.players[S.turn].isBot) scheduleBot();
      else if (S && S.punkBoard && S.punkWaiting && S.punkWaiting.owner === "p2" && !S.over) scheduleBot();
      return;
    }
    renderSim();
  }
}
function renderSim() {
  if (typeof document === "undefined") return;
  var el = document.getElementById("simRoot");
  if (!el) return;
  updateSimViewport();
  document.documentElement.classList.toggle("sim-playing", !!S);
  if (document.body) document.body.classList.toggle("sim-playing", !!S);
  var viewEl = document.getElementById("view-sim");
  if (viewEl) {
    viewEl.classList.toggle("sim-paying", !!(S && S.pending && S.pending.type === "payment"));
    viewEl.classList.toggle("sim-deciding", !!(S && S.pending && S.pending.type !== "punkBot"));
  }
  if (S && typeof window !== "undefined" && window.scrollY) window.scrollTo(0, 0);
  if (typeof window !== "undefined" && window.__ggrTraining && !S) return;
  if (simPhonePortrait() && (S || simPendingStart)) {
    el.innerHTML = simRotateGateHtml();
    applySimLayout();
    return;
  }
  el.innerHTML = S ? boardHtml() : setupHtml();
  applySimLayout();
  var rollKey = S && S.firstRoll
    ? S.startedAt + ":" + S.firstRoll.you + ":" + S.firstRoll.bot : null;
  if (S && S.pending && (S.pending.type === "firstChoice" ||
      S.pending.type === "firstBotChoice") && !visReducedMotion() &&
      VIS.firstRollAnimatedFor !== rollKey) {
    VIS.firstRollAnimatedFor = rollKey;
    el.querySelectorAll("[data-roll-die]").forEach(function (dieEl) {
      dieEl.classList.add("rolling");
      var finalVal = +dieEl.dataset.rollDie;
      var ticks = 0;
      var iv = setInterval(function () {
        if (!document.body.contains(dieEl)) { clearInterval(iv); return; }
        if (VIS.paused) return;
        ticks++;
        if (ticks >= 14) {
          dieEl.textContent = finalVal;
          dieEl.classList.remove("rolling");
          clearInterval(iv);
        } else dieEl.textContent = 1 + Math.floor(Math.random() * 20);
      }, 75);
    });
  }
  var logEl = el.querySelector(".sim-log");
  if (logEl) logEl.scrollTop = logEl.scrollHeight;
}
function afterPending() {
  saveSim();
  if (S.over) { renderSim(); return; }
  /* Prima gli step dell'effetto in coda (es. scelta bersaglio Overwatch/Quick):
     solo quando la coda è vuota e non c'è una decisione aperta si torna
     alla finestra di reazione. Invertire l'ordine faceva sparire la scelta
     del bersaglio con host già spent e scarto già pagato. */
  if (!S.pending && S.queue.length) processQueue();
  if (S.pending) { renderSim(); return; }
  if (S.deferredResume && !S.queue.length) {
    var dr = S.deferredResume; S.deferredResume = null;
    if (dr.kind === "combat") { continueCombat(dr); return; }
    if (dr.kind === "startTurn") { if (!S.over) startTurn(dr.p); return; }
  }
  if (S.attack && S.attack.waitingEffect) {
    S.attack.waitingEffect = false;
    reactionWindow();
    renderSim();
    return;
  }
  if (S.turn === 1 && !S.pending && !S.over) scheduleBot();
  renderSim();
}
function cardActionMenu(p, uidCard) {
  var card = CARDS[S.cards[uidCard].n];
  var pl = S.players[0];
  var inHand = pl.hand.indexOf(uidCard) >= 0;
  var inst = findField(0, uidCard);
  var leg = pl.legends.filter(function (l) { return l.uid === uidCard; })[0];
  var actions = [];
  if (S.turn === 0 && !S.pending && !S.over) {
    if (inHand) {
      if (card.type === "Gear") {
        pl.field.concat(pl.legends.filter(function (l) { return l.faceUp && !l.removed && !l.inField; }))
          .forEach(function (host) {
            actions.push({ label: "Equipaggia a " + CARDS[host.n].name + " (" + playCost(0, card) + " €$)",
                           act: "equip", host: host.uid });
          });
      } else if (card.type === "Unit" || card.type === "Program") {
        actions.push({ label: "Gioca (" + playCost(0, card) + " €$)", act: "play" });
      }
      if ((card.keywords || []).indexOf("Sell") >= 0 && !pl.soldThisTurn) {
        actions.push({ label: "Vendi (Eddie)", act: "sell" });
      }
    }
    if (inst && canAttack(0, inst)) {
      actions.push({ label: "Attacca i Gig rivali", act: "attack-gig" });
      S.players[1].field.forEach(function (f) {
        var canHit = S.punkBoard ? !!((S.punkWaiting.attack_targets || {})[uidCard] &&
          (S.punkWaiting.attack_targets[uidCard].unit_iids || []).indexOf(f.uid) >= 0)
          : f.spent || inst.attackReady ||
          (inst.n === "MS01-021" && streetCred(0) > streetCred(1) && hasKeyword(f, "Blocker"));
        if (canHit) actions.push({ label: "Attacca " + cardOf(f).name + " (" + powerOf(1, f) + "⚔)",
                                    act: "attack-unit", target: f.uid });
      });
    }
    if (S.punkBoard && S.punkWaiting && (S.punkWaiting.spend_activatable_iids || [])
        .some(function (o) { return o.iid === uidCard; })) {
      actions.push({ label: "Attiva abilità {Spend}", act: "spend-ability" });
    }
    if (!S.punkBoard && ((inst && !inst.spent) || (leg && leg.faceUp && !leg.spent && !leg.inField))) {
      if (triggerSegment(card, "Spend")) actions.push({ label: "Attiva abilità {Spend}", act: "spend-ability" });
      ((inst || leg).gear || []).forEach(function (g) {
        var gc = CARDS[S.cards[g].n];
        if (triggerSegment(gc, "Spend"))
          actions.push({ label: "Attiva {Spend} di " + gc.name, act: "spend-gear", gear: g });
      });
    }
    if (leg && !leg.removed && !leg.inField &&
        (card.keywords || []).indexOf("Go Solo") >= 0) {
      actions.push({ label: "Go Solo (" + (card.cost || 0) + " €$)", act: "go-solo" });
    }
  }
  var menuImg = cardImgUrl(card);
  var html = "<h3>" + escHtml(card.name) + "</h3>" +
    (menuImg ? '<img src="' + menuImg + '" alt="" style="width:min(60vw,320px);display:block;margin:0 auto" onerror="this.remove()">' : "") +
    "<p>" + card.type + " · " + card.color +
    (card.cost != null ? " · costo " + card.cost : "") +
    (card.power != null ? " · potenza " + card.power : "") +
    (card.ram != null ? " · RAM " + card.ram : "") + "</p>" +
    (card.effect ? "<p style='white-space:pre-wrap'>" + escHtml(card.effect.replace(/€\$/g, "eddie")) + "</p>" : "") +
    '<div class="sim-actions">' + actions.map(function (a, i) {
      return '<button class="btn primary" data-sim-act="card-action" data-i="' + i + '">' +
        escHtml(a.label) + "</button>";
    }).join("") +
    '<button class="btn" data-sim-act="close-menu">Chiudi</button></div>';
  uiSel = uidCard;
  S.menuActions = actions;
  S.menuUid = uidCard;
  renderSim();
}
function handleSimClick(ev) {
  if (Date.now() < suppressClickUntil) return;
  /* Zoom aperto: QUALSIASI tocco (X, sfondo, carta, pulsante) lo chiude
     e non fa altro. Mai intrappolare l'utente nello zoom. */
  if (ev.target.closest && ev.target.closest("#simZoom")) { closeZoom(); return; }
  /* Menu carta: tocco sullo sfondo fuori dal box lo chiude */
  var menuEl = document.getElementById("simMenu");
  if (menuEl && ev.target === menuEl) { uiSel = null; renderSim(); return; }
  var trashEl = document.getElementById("simTrash");
  if (trashEl && ev.target === trashEl) { uiDrawer = null; renderSim(); return; }
  /* Tocco durante un'animazione: la salta subito, senza bloccare l'input */
  document.querySelectorAll(".sim-fly,.sim-dieroll").forEach(function (el) { el.remove(); });
  if (VIS.dieTimer) { clearInterval(VIS.dieTimer); VIS.dieTimer = null; }
  var actEl = ev.target.closest("[data-sim-act]");
  var cardEl = ev.target.closest("[data-sim-card],[data-sim-legend]");
  var targetEl = ev.target.closest("[data-sim-target]");
  if (targetEl && S && S.pending && S.pending.type === "target") {
    handleAction("target", { dataset: { i: targetEl.dataset.simTarget } });
    return;
  }
  if (S && S.pending && S.pending.type === "punkCallChoose" && cardEl && !actEl &&
      cardEl.dataset.simSide === "0" && cardEl.dataset.simLegend) {
    handleAction("punk-call-pick", { dataset: { uid: cardEl.dataset.simLegend } });
    return;
  }
  if (S && S.punkBoard && S.pending && (S.pending.type === "punkChoice" || S.pending.type === "punkSteal")) {
    var gigEl = ev.target.closest && ev.target.closest("[data-sim-gig]");
    var availIds = S.pending.type === "punkSteal" ? (S.pending.waiting.available_iids || [])
      : ((S.pending.choice.available_iids || []).concat(S.pending.choice.eligible_iids || []));
    var tapId = gigEl ? gigEl.dataset.simGig :
      (cardEl ? (cardEl.dataset.simCard || cardEl.dataset.simLegend) : null);
    if (tapId && availIds.indexOf(tapId) >= 0 && !actEl) {
      var multi = S.pending.type === "punkSteal" || S.pending.choice.kind === "choose_units" ||
        S.pending.choice.kind === "choose_from_top_n";
      handleAction(multi ? "punk-toggle" : "punk-iid", { dataset: { uid: tapId } });
      return;
    }
  }
  var blockEl = ev.target.closest("[data-sim-block]");
  if (blockEl && S && S.pending && S.pending.type === "reaction") {
    handleAction("block", { dataset: { uid: blockEl.dataset.simBlock } });
    return;
  }
  var stealEl = ev.target.closest && ev.target.closest("[data-sim-steal]");
  if (stealEl && S && S.pending && S.pending.type === "stealChoice") {
    handleAction("steal-pick", { dataset: { i: stealEl.dataset.simSteal } }); return;
  }
  if (S && S.pending && S.pending.type === "payment") {
    /* v73: tap sul riquadro Eddies = seleziona il prossimo Eddie normale
       ready non selezionato. Le Legend restano manuali. Tap su un Eddie
       gia selezionato lo deseleziona; a costo coperto il tap-zona e
       un no-op con hint (non deseleziona a sorpresa). Deck/Trash esclusi. */
    var eddieZoneEl = ev.target.closest && ev.target.closest(".z-eddies");
    if (eddieZoneEl && !(ev.target.closest && ev.target.closest(".sim-deckmeta,[data-sim-act='trash']"))) {
      var eddieBtn = ev.target.closest && ev.target.closest("[data-sim-eddie]");
      var eddieUid = eddieBtn && eddieBtn.dataset.simSide === "0" ? eddieBtn.dataset.simEddie : null;
      if (eddieUid && S.pending.selected.indexOf(eddieUid) >= 0) {
        handleAction("pay-toggle", { dataset: { uid: eddieUid } }); return;
      }
      if (S.pending.selected.length >= S.pending.amount) {
        S.pending.payHint = "Costo già coperto: Conferma, oppure tocca un Eddie selezionato per deselezionarlo.";
        renderSim(); return;
      }
      var nextEddie = S.players[0].eddies.filter(function (e) {
        return !e.spent && S.pending.selected.indexOf(e.uid) < 0 &&
          paymentSources(0, S.pending.excludeUid).some(function (x) { return x.uid === e.uid && x.kind === "eddie"; });
      })[0];
      if (nextEddie) {
        S.pending.payHint = null;
        handleAction("pay-toggle", { dataset: { uid: nextEddie.uid } }); return;
      }
      S.pending.payHint = "Nessun altro Eddie normale ready: scegli una Legend spendibile.";
      renderSim(); return;
    }
    var payEl = ev.target.closest && ev.target.closest("[data-sim-eddie],[data-sim-legend],[data-sim-card]");
    if (payEl && payEl.dataset.simSide === "0") {
      var payUid = payEl.dataset.simEddie || payEl.dataset.simLegend || payEl.dataset.simCard;
      var srcs = paymentSources(0, S.pending.excludeUid);
      if (srcs.some(function (x) { return x.uid === payUid; })) {
        handleAction("pay-toggle", { dataset: { uid: payUid } }); return;
      }
      var payLeg = S.players[0].legends.filter(function (l) { return l.uid === payUid; })[0];
      S.pending.payHint = payLeg && payLeg.faceUp && !payLeg.spent
        ? CARDS[payLeg.n].name + " scoperta senza Sell non può pagare."
        : "Quella risorsa è spent o non eleggibile.";
      renderSim(); return;
    }
  }
  /* Manipolazione diretta con carta selezionata: tocca la destinazione */
  if (S && uiSel && !S.pending && S.turn === 0 && !S.over && !actEl) {
    var zoneEl2 = ev.target.closest && ev.target.closest("[data-zone]");
    var zone2 = zoneEl2 ? zoneEl2.dataset.zone : "";
    var selCard = S.cards[uiSel] && CARDS[S.cards[uiSel].n];
    var selInHand = S.players[0].hand.indexOf(uiSel) >= 0;
    var selField = findField(0, uiSel);
    var selLeg = S.players[0].legends.filter(function (l) { return l.uid === uiSel; })[0];
    var tgtEl2 = ev.target.closest && ev.target.closest("[data-sim-card],[data-sim-legend]");
    if (selInHand && selCard && (zone2 === "eddies-0" || zone2 === "sell-0")) {
      var e1 = sellCard(0, uiSel); if (e1) log(e1); uiSel = null; renderSim(); return;
    }
    if (selInHand && selCard && selCard.type === "Gear" && tgtEl2 &&
        tgtEl2.dataset.simSide === "0" && (tgtEl2.dataset.simCard || tgtEl2.dataset.simLegend) !== uiSel) {
      var e2 = playCard(0, uiSel, tgtEl2.dataset.simCard || tgtEl2.dataset.simLegend);
      if (e2) log(e2); uiSel = null; renderSim(); return;
    }
    if (selInHand && selCard && selCard.type !== "Gear" && zone2 === "field-0") {
      var e3 = playCard(0, uiSel); if (e3) log(e3); uiSel = null; renderSim();
      if (S && !S.pending && !S.over && S.players[S.turn].isBot) scheduleBot();
      return;
    }
    if (selField && tgtEl2 && tgtEl2.dataset.simSide === "1" && tgtEl2.dataset.simCard) {
      var e4 = declareAttack(0, uiSel, tgtEl2.dataset.simCard);
      if (e4) log(e4); uiSel = null; renderSim(); return;
    }
    if (selField && (zone2 === "gigs-1" || zone2 === "field-1" || zone2 === "side-1")) {
      var e5 = declareAttack(0, uiSel, null);
      if (e5) log(e5); uiSel = null; renderSim(); return;
    }
    if (selLeg && zone2 === "field-0") {
      var e6 = goSolo(0, uiSel); if (e6) log(e6); uiSel = null; renderSim(); return;
    }
  }
  if (actEl) {
    var act = actEl.dataset.simAct;
    var beforeClick = captureRects();
    var evBefore = VIS.events.length;
    handleAction(act, actEl);
    /* Anima le tue mosse in sequenza breve, input mai bloccato */
    var mine = VIS.queue.filter(function (e) { return e.human; });
    if (mine.length && S) {
      VIS.queue = VIS.queue.filter(function (e) { return !e.human; });
      var showMine = function (i) {
        if (i >= mine.length) {
          if (S && !S.pending && !S.over && S.players[S.turn].isBot) scheduleBot();
          return;
        }
        setVisCurrent(mine[i], 1500);
        renderSim();
        animateEvent(mine[i], i === 0 ? beforeClick : null);
        setTimeout(function () { showMine(i + 1); }, 460);
      };
      showMine(0);
    } else if (S && !S.pending && !S.over && S.players[S.turn].isBot &&
               VIS.queue.length) {
      scheduleBot();
    }
    return;
  }
  if (cardEl && S && S.pending &&
      (S.pending.type === "firstChoice" || S.pending.type === "firstBotChoice" ||
       S.pending.type === "mulligan" || S.pending.type === "jackieProtect")) {
    /* Decisione iniziale/Jackie aperta: i tocchi sulle carte non
       selezionano, non rilanciano i dadi e non scavalcano la decisione.
       Per Jackie, toccare Eddies/Legends cambia la fonte di pagamento. */
    if (S.pending.type === "jackieProtect" && cardEl.dataset.simSide === "0") {
      var jUid = cardEl.dataset.simLegend || cardEl.dataset.simCard;
      if (paymentSources(0).some(function (x) { return x.uid === jUid; })) {
        handleAction("jackie-source", { dataset: { uid: jUid } });
      }
    }
    return;
  }
  if (S && S.pending && S.pending.type === "jackieProtect") {
    var jEddie = ev.target.closest && ev.target.closest("[data-sim-eddie]");
    if (jEddie && jEddie.dataset.simSide === "0") {
      handleAction("jackie-source", { dataset: { uid: jEddie.dataset.simEddie } });
      return;
    }
  }
  if (cardEl && S) {
    var uidCard = cardEl.dataset.simCard || cardEl.dataset.simLegend;
    var known = S.cards[uidCard] && CARDS[S.cards[uidCard].n];
    if (!known) return;
    var legTap = S.players[0].legends.filter(function (l) { return l.uid === uidCard; })[0];
    if (cardEl.dataset.simSide === "0" && !S.pending && legTap && !legTap.faceUp &&
        !legTap.removed && !legTap.inField && S.turn === 0 && !S.over &&
        !S.players[0].calledThisTurn && availableEddies(0) >= 1 &&
        !(ev.target.closest && ev.target.closest("#simTrash"))) {
      var callErr = callLegend(0, false, null, uidCard);
      if (callErr) log(callErr);
      renderSim();
      if (S && !S.pending && !S.over && S.players[S.turn].isBot) scheduleBot();
    } else if (cardEl.dataset.simSide === "0" && !S.pending &&
        !(ev.target.closest && ev.target.closest("#simTrash"))) {
      cardActionMenu(0, uidCard);
    } else {
      uiSel = uidCard; S.menuActions = []; S.menuUid = uidCard; renderSim();
    }
  }
}
function handleAction(act, el) {
  var err = null;
  if (act === "deck-choice") {
    var side = el.dataset.side === "bot" ? "bot" : "you";
    var foundChoice = simFindDeckOption(el.dataset.value);
    if (foundChoice && foundChoice.option.valid) {
      SIM_DECK_CHOICE[side] = el.dataset.value;
      SIM_DECK_OPEN[side][foundChoice.group.key] = true;
      renderSim();
    }
    return;
  }
  if (act === "start") {
    var importUsed = document.getElementById("simImportUse").checked;
    var you = importUsed
      ? parseDecklist(document.getElementById("simImport").value)
      : resolveDeckChoice(ensureSimDeckChoice("you"));
    var bot = resolveDeckChoice(ensureSimDeckChoice("bot"));
    function validSpec(spec, exactSide) {
      return spec && spec.legends.length === 3 && deckEntryTotal(spec.main) === 40 &&
        (!exactSide || deckEntryTotal(spec.side) === 7);
    }
    if (!validSpec(you, false)) {
      alert(importUsed
        ? "Decklist incollata non valida: servono 3 Legends e 40 carte main."
        : "Il tuo mazzo non è valido: servono 3 Legends e 40 carte main (sideboard facoltativa nel simulatore).");
      return;
    }
    if (!validSpec(bot, false)) {
      alert("Mazzo del bot non valido: servono 3 Legends e 40 carte main (sideboard facoltativa nel simulatore).");
      return;
    }
    var firstVal = document.getElementById("simFirst").value;
    var lvl = document.getElementById("simBotLevel");
    if (simPhonePortrait()) {
      simPendingStart = { you: you, bot: bot, firstVal: firstVal,
                          classic: !!(lvl && lvl.value === "classic") };
      renderSim();
      return;
    }
    newGame(you, bot, firstVal === "random" ? {} : { first: +firstVal });
    if (lvl && lvl.value === "classic") S.players[1].botClassic = true;
    renderSim();
    return;
  }
  if (act === "stage-toggle") {
    try { localStorage.setItem("cyberpunk-tcg-sim-stage", stageEnabled() ? "off" : "on"); } catch (e) {}
    renderSim(); return;
  }
  if (act === "ggr-training") { if (typeof openGgrTraining === "function") openGgrTraining(); return; }
  if (act === "resume") { if (simPhonePortrait()) { simPendingStart = { resume: true }; renderSim(); return; } S = loadSim(); if (S && S.punkBoard) { punkSync(); renderSim(); if (S.punkWaiting && S.punkWaiting.owner === "p2") scheduleBot(); } else { renderSim(); afterPending(); } return; }
  if (act === "new") { simPendingStart = null; S = null; uiSel = null; uiDrawer = null; renderSim(); return; }
  if (act === "prepare") { prepareOffline(); return; }
  if (act === "vis-pause") { botPlaybackPause(); return; }
  if (act === "vis-step") { botPlaybackStep(); return; }
  if (act === "vis-skip") { botPlaybackSkip(); return; }
  if (act === "verify-offline") { verifyOffline(); return; }
  if (act === "close-zoom") { closeZoom(); return; }
  if (act === "drawer") { uiDrawer = el.dataset.v || null; renderSim(); return; }
  if (!S) return;
  if (act === "trash") { uiDrawer = "trash" + el.dataset.v; renderSim(); return; }
  if (act === "trash-close") { uiDrawer = null; renderSim(); return; }
  if (act === "choice-zoom") {
    var root = document.getElementById("simRoot");
    var oldZoom = document.getElementById("simZoom"); if (oldZoom) oldZoom.remove();
    var code = el.dataset.code || (S.cards[el.dataset.uid] && S.cards[el.dataset.uid].n);
    if (root && code) root.insertAdjacentHTML("beforeend", zoomCardByCodeHtml(code));
    return;
  }
  if (act.indexOf("punk-") === 0) {
    var pw = S.punkWaiting || {};
    if (act === "punk-gig") punkStep({ step: "choose_gig_die", sides: +el.dataset.v });
    else if (act === "punk-accept") punkStep({ step: "effect_choice_response", response: { accept: true } });
    else if (act === "punk-decline") punkStep({ step: "effect_choice_response", response: { accept: false } });
    else if (act === "punk-amount") { punkStep({ step: "effect_choice_response", response: { amount: +el.dataset.v } }); LAST_GIG_CHOICE = null; S.lastGigChoice = null; }
    else if (act === "punk-type") punkStep({ step: "effect_choice_response", response: { card_type: el.dataset.v } });
    else if (act === "punk-ack") punkStep({ step: "effect_choice_response", response: {} });
    else if (act === "punk-iid") { if (isGigIid(el.dataset.uid)) { LAST_GIG_CHOICE = el.dataset.uid; S.lastGigChoice = el.dataset.uid; } punkStep({ step: "effect_choice_response", response: { iid: el.dataset.uid } }); }
    else if (act === "punk-iid-none") punkStep({ step: "effect_choice_response", response: { iid: null } });
    else if (act === "punk-toggle") {
      var ti = PUNK_MULTI.indexOf(el.dataset.uid);
      var maxSel = S.pending && S.pending.type === "punkSteal" ? pw.count :
        (S.pending && S.pending.choice ? S.pending.choice.take_up_to : 99);
      if (ti >= 0) PUNK_MULTI.splice(ti, 1);
      else if (PUNK_MULTI.length < maxSel) PUNK_MULTI.push(el.dataset.uid);
      renderSim();
    }
    else if (act === "punk-multi-confirm") punkStep({ step: "effect_choice_response", response: { selected_iids: PUNK_MULTI.slice() } });
    else if (act === "punk-steal-confirm") punkStep({ step: "choose_gig_to_steal", iids: PUNK_MULTI.slice() });
    else if (act === "punk-block") punkStep({ step: "blocker", iid: el.dataset.uid });
    else if (act === "punk-quick") punkStep({ step: "play_card_interrupt_cast", iid: el.dataset.uid });
    else if (act === "punk-call-def") {
      var fdd = S.punkBoard.p1.zones.legends.filter(function (l) { return l.face !== "face_up"; });
      if (fdd.length) {
        S.pending = { type: "punkCallChoose", defensive: true, prevPending: S.pending };
        saveSim(); renderSim();
      }
    }
    else if (act === "punk-call-pick") {
      var pendCall = S.pending;
      if (pendCall && pendCall.defensive) {
        S.pending = pendCall.prevPending || null;
        punkStep({ step: "call_legend_defensive", iid: el.dataset.uid });
      } else {
        var pickErr = punkCall(el.dataset.uid);
        if (pickErr) { log(pickErr); renderSim(); }
      }
    }
    else if (act === "punk-call-cancel") {
      var pendCancel = S.pending;
      S.pending = pendCancel && pendCancel.prevPending ? pendCancel.prevPending : null;
      saveSim(); renderSim();
    }
    else if (act === "punk-spend-opp") {
      var opp2 = (pw.interrupt_spendable_iids || [])[+el.dataset.i];
      if (opp2) punkStep({ step: "activate_asset_spend", iid: opp2.iid, ability_idx: opp2.ability_idx });
    }
    else if (act === "punk-pass") punkStep({ step: pw.step === "attacker_interrupt_step" ? "pass_attacker_interrupt" : "pass_defensive" });
    return;
  }
  if (act === "first-choice") { chooseFirstPlayer(+el.dataset.v); renderSim(); return; }
  if (act === "first-bot-ok") { chooseFirstPlayer(S.botFirstChoice); renderSim(); return; }
  if (act === "keep" || act === "mulligan") {
    if (act === "mulligan") doMulligan(0);
    if (botMulligan(1)) doMulligan(1);
    S.pending = null;
    if (S.punkBoard) { punkBegin(); return; }
    startTurn(S.turn);
    return;
  }
  if (act === "gig") {
    S.pending = null;
    gainGig(0, +el.dataset.die);
    saveSim(); renderSim();
    return;
  }
  if (act === "target") {
    var pend = S.pending;
    var cand = pend.options[+el.dataset.i];
    S.pending = null;
    applyTargetAction(pend.step, cand);
    afterPending();
    return;
  }
  if (act === "choice") {
    var pend2 = S.pending;
    var opt = pend2.step.options[+el.dataset.i];
    S.pending = null;
    S.queue = opt.steps.concat(S.queue);
    afterPending();
    return;
  }
  if (act === "pick" || act === "pick-none") {
    var pend3 = S.pending;
    if (!pend3) return;
    S.pending = null;
    if (act === "pick-none" && pend3.action === "overwatchDiscard") {
      /* Annullato prima di pagare: host ready, scarto in mano, reazione aperta. */
      if (S.attack) { S.attack.waitingEffect = false; S.pending = { type: "reaction", p: 0 }; }
      saveSim(); renderSim();
      return;
    }
    if (act === "pick") {
      var id = el.dataset.uid;
      if (pend3.action === "trashToHand") {
        S.players[0].trash = S.players[0].trash.filter(function (x) { return x !== id; });
        S.players[0].hand.push(id);
        log("Aggiungi " + CARDS[S.cards[id].n].name + " alla mano.");
      } else if (pend3.action === "searchTopPick") {
        pend3.pool.forEach(function (x) {
          S.players[0].deck = S.players[0].deck.filter(function (y) { return y !== x; });
        });
        S.players[0].hand.push(id);
        pend3.pool.filter(function (x) { return x !== id; })
          .forEach(function (x) { S.players[0].deck.unshift(x); });
        log("Aggiungi " + CARDS[S.cards[id].n].name + " alla mano.");
      } else if (pend3.action === "playFromTrash") {
        playUnitFromTrash(0, id);
        if (pend3.remaining > 0) {
          S.queue.unshift({ kind: "playFromTrash", p: 0, count: pend3.remaining, maxCost: pend3.maxCost });
        }
      } else if (pend3.action === "pepeReady") {
        var legPepe = S.players[0].legends.filter(function (l) { return l.uid === id; })[0];
        if (legPepe) {
          legPepe.spent = false;
          log("Pepe Najarro: " + CARDS[legPepe.n].name + " torna ready (value-pair).");
        }
        if (pend3.remaining > 0) {
          S.queue.unshift({ kind: "readyMercLegends", p: 0, count: pend3.remaining });
        }
      } else if (pend3.action === "playFreeUnit") {
        playFreeUnit(0, id);
      } else if (pend3.action === "overwatchDiscard" ||
                 pend3.action === "overwatchDiscardPaid") {
        var discardedCost = CARDS[S.cards[id].n].cost || 0;
        var host = findField(0, pend3.hostUid) ||
          S.players[0].legends.filter(function (l) { return l.uid === pend3.hostUid; })[0];
        var owValid = host && !host.spent &&
          S.players[0].hand.indexOf(id) >= 0 &&
          overwatchTargets(0).some(function (t) {
            return (cardOf(t).cost || 0) <= discardedCost;
          }) &&
          (pend3.action === "overwatchDiscardPaid" ||
           availableEddies(0, host.uid) >= 1);
        if (!owValid) {
          log("Overwatch: attivazione non più valida, nessun pagamento.");
          if (S.attack) { S.attack.waitingEffect = false;
                          S.pending = { type: "reaction", p: 0 }; }
          saveSim(); renderSim();
          return;
        }
        S.players[0].hand = S.players[0].hand.filter(function (x) { return x !== id; });
        S.players[0].trash.push(id);
        if (pend3.action !== "overwatchDiscardPaid") payCost(0, 1, host.uid);
        host.spent = true;
        if (findField(0, host.uid)) onUnitSpent(0, host); else onLegendSpent(0, host);
        log("Overwatch: paghi 1 €$, spendi " + cardOf(host).name +
            ", scarti " + CARDS[S.cards[id].n].name + " (costo " + discardedCost + ").");
        S.queue.unshift({ kind: "target", p: 0,
          filter: { side: "rival", zone: "field", spentOnly: true, maxCost: discardedCost },
          action: "defeat",
          label: "Overwatch: sconfiggi Unit spent rivale costo ≤" + discardedCost +
                 (S.attack ? " — l'attaccante è un bersaglio valido" : "") });
      } else if (pend3.action === "discard") {
        S.players[0].hand = S.players[0].hand.filter(function (x) { return x !== id; });
        S.players[0].trash.push(id);
        log("Scarti " + CARDS[S.cards[id].n].name + ".");
      }
    }
    afterPending();
    return;
  }
  if (act === "pay-toggle") {
    var pp = S.pending; if (!pp || pp.type !== "payment") return;
    var i = pp.selected.indexOf(el.dataset.uid);
    if (i >= 0) pp.selected.splice(i, 1);
    else if (pp.selected.length < pp.amount) pp.selected.push(el.dataset.uid);
    renderSim(); return;
  }
  if (act === "pay-cancel") {
    var pc = S.pending; S.pending = pc && pc.returnPending ? pc.returnPending : null;
    if (S.attack && S.pending && S.pending.type === "reaction") S.attack.waitingEffect = false;
    saveSim(); renderSim(); return;
  }
  if (act === "pay-confirm") {
    var pf = S.pending; if (!pf || pf.type !== "payment") return;
    var action = pf.action, selected = pf.selected.slice(), ret = pf.returnPending;
    S.pending = ret || null;
    var perr = null;
    if (action.kind === "punk") perr = punkStep(action.input, selected);
    else if (action.kind === "play") perr = playCard(0, action.uid, action.equip, selected);
    else if (action.kind === "call") perr = callLegend(0, false, selected);
    else if (action.kind === "gosolo") perr = goSolo(0, action.uid, selected);
    else if (action.kind === "spend") perr = spendAbility(0, action.uid, selected);
    if (perr) { log(perr); if (ret) S.pending = ret; renderSim(); return; }
    afterPending(); return;
  }
  if (act === "manual-done") { S.pending = null; afterPending(); return; }
  if (act === "gigadj") {
    var step = S.pending.step;
    S.pending = null;
    adjustGig(step && step.side === "rival" ? 1 : 0, +el.dataset.i, +el.dataset.v, 0);
    if (step && step.faceplate) faceplateDraw(0);
    afterPending();
    return;
  }
  if (act === "setgig") {
    var pend4 = S.pending;
    S.pending = null;
    S.players[0].gigs[+el.dataset.i].value = +el.dataset.v;
    log("Gig impostato a " + el.dataset.v + ".");
    if (pend4.step && pend4.step.drawOnPair && valuePairs(0) > 0) drawCards(0, 1);
    afterPending();
    return;
  }
  if (act === "swap-mine" || act === "swap-theirs") {
    S.swapSel = S.swapSel || {};
    if (act === "swap-mine") S.swapSel.mine = +el.dataset.i;
    else S.swapSel.theirs = +el.dataset.i;
    if (S.swapSel.mine != null && S.swapSel.theirs != null) {
      var mine = S.players[0].gigs.splice(S.swapSel.mine, 1)[0];
      var theirs = S.players[1].gigs.splice(S.swapSel.theirs, 1)[0];
      S.players[0].gigs.push(theirs);
      S.players[1].gigs.push(mine);
      log("Scambi un Gig " + mine.value + " con un Gig " + theirs.value + ".");
      S.swapSel = null;
      S.pending = null;
      afterPending();
    } else renderSim();
    return;
  }
  if (act === "steal-pick") { resolveStealChoice(+el.dataset.i); return; }
  if (act === "alt-prevent") { resolveAltPrevent(el.dataset.uid); return; }
  if (act === "alt-prevent-none") { resolveAltPrevent(null); return; }
  if (act === "block") {
    var blocker = findField(0, el.dataset.uid);
    var blockerWasReady = !blocker.spent;
    blocker.spent = true;
    S.attack.blockedBy = blocker.uid;
    log("Blocchi con " + cardOf(blocker).name + ".");
    emitVis("block", "Blocchi l'attacco con " + cardOf(blocker).name +
      " (" + powerOf(0, blocker) + "⚔).", blocker.uid, S.attack.attackerUid, null, true);
    if (blocker.n === "MS01-013" && S.players[0].gigs.length) {
      altSpentDraw(0, blocker, blockerWasReady);
      S.pending = { type: "gigAdjust", p: 0,
        step: { label: "La Llorona: aumenta un Gig fino a 3", amount: 3, mode: "increase" } };
      S.attack.waitingEffect = true;
      renderSim();
      return;
    }
    onUnitSpent(0, blocker, blockerWasReady);
    S.pending = null;
    resolveAttack();
    return;
  }
  if (act === "quick") {
    /* La pending "reaction" bloccherebbe processQueue: va tolta prima di
       giocare il Quick, così i suoi step (bersaglio/scelta) si aprono.
       afterPending processa la coda e poi riapre la reazione. */
    S.pending = null;
    S.attack.waitingEffect = true;
    err = playCard(0, el.dataset.uid);
    if (err) {
      S.attack.waitingEffect = false;
      S.pending = { type: "reaction", p: 0 };
      log(err); renderSim(); return;
    }
    afterPending();
    return;
  }
  if (act === "overwatch") {
    var owErr2 = startOverwatchPick(0, el.dataset.uid);
    if (owErr2) { log("Overwatch: " + owErr2 + "."); renderSim(); }
    return;
  }
  if (act === "call-react") {
    S.pending = null;
    S.attack.waitingEffect = true;
    err = callLegend(0, false);
    if (err) {
      S.attack.waitingEffect = false;
      S.pending = { type: "reaction", p: 0 };
      log(err); renderSim(); return;
    }
    afterPending();
    return;
  }
  if (act === "no-react") {
    S.pending = null;
    resolveAttack();
    return;
  }
  if (act === "end-turn") { endTurn(0); return; }
  if (act === "call") { err = callLegend(0, false); if (err) alert(err); return; }
  if (act === "jackie-protect") { resolveJackieProtect(true); return; }
  if (act === "jackie-decline") { resolveJackieProtect(false); return; }
  if (act === "jackie-source") {
    if (S.pending && S.pending.type === "jackieProtect") {
      S.pending.selected = el.dataset.uid; saveSim(); renderSim();
    }
    return;
  }
  if (act === "close-menu") { uiSel = null; renderSim(); return; }
  if (act === "card-action") {
    var action = S.menuActions[+el.dataset.i];
    var uidCard = S.menuUid;
    uiSel = null;
    if (action.act === "play") err = playCard(0, uidCard);
    else if (action.act === "equip") err = playCard(0, uidCard, action.host);
    else if (action.act === "sell") err = sellCard(0, uidCard);
    else if (action.act === "attack-gig") err = declareAttack(0, uidCard, null);
    else if (action.act === "attack-unit") err = declareAttack(0, uidCard, action.target);
    else if (action.act === "spend-ability") err = spendAbility(0, uidCard);
    else if (action.act === "spend-gear") err = spendAbility(0, action.gear);
    else if (action.act === "go-solo") err = goSolo(0, uidCard);
    if (err) alert(err);
    renderSim();
    return;
  }
  if (act.indexOf("tool-") === 0) { manualTool(act); return; }
}
function manualTool(act) {
  if (S.punkBoard) { log("Strumenti manuali disattivati col motore PunkSim: le regole le applica il motore."); renderSim(); return; }
  var wasManual = S.pending && S.pending.type === "manual";
  var manualStep = wasManual ? S.pending.step : null;
  function reopen() {
    if (wasManual) S.pending = { type: "manual", p: 0, step: manualStep };
  }
  if (act === "tool-draw") { drawCards(0, 1); log("Strumento manuale: pesci 1."); reopen(); renderSim(); return; }
  if (act === "tool-steal") {
    stealGigs(0, 1, null, { afterManual: wasManual ? { type: "manual", p: 0, step: manualStep } : null });
    if (!S.pending) reopen();
    renderSim(); return;
  }
  if (act === "tool-discard") {
    S.pending = { type: "pickCard", p: 0, label: "Scarta 1 carta",
      options: S.players[0].hand.map(function (id) {
        return { uid: id, label: CARDS[S.cards[id].n].name };
      }), action: "discard" };
    renderSim(); return;
  }
  var map = {
    "tool-defeat": { action: "defeat", label: "Sconfiggi una Unit" },
    "tool-spend": { action: "spend", label: "Spend una Unit" },
    "tool-ready": { action: "ready", label: "Ready una Unit" },
    "tool-plus": { action: "tempPow", amount: 1, label: "+1 potenza a una Unit" },
    "tool-minus": { action: "tempPow", amount: -1, label: "−1 potenza a una Unit" },
    "tool-bottom": { action: "bottom", label: "Bottom-deck una Unit" }
  };
  var cfg = map[act];
  if (!cfg) return;
  var step = { kind: "target", p: 0, filter: { side: "any", zone: "field" },
               action: cfg.action, amount: cfg.amount, label: cfg.label };
  S.pending = { type: "target", p: 0, step: step, options: targetCandidates(0, step.filter) };
  renderSim();
}
var SIM_CACHE = "cyberpunk-tcg-v49";
function embeddedImageStatus() {
  var imgs = (typeof window !== "undefined" && window.SIM_CARD_IMAGES) || {};
  var codes = Object.keys(CARDS);
  var present = codes.filter(function (n) {
    return typeof imgs[n] === "string" && imgs[n].indexOf("data:image/webp;base64,") === 0 && imgs[n].length > 1000;
  });
  var presetCodes = {};
  META_ARCH.forEach(function (arch) {
    var spec = archetypeDeck(arch);
    spec.legends.forEach(function (n) { presetCodes[n] = 1; });
    spec.main.forEach(function (e) { presetCodes[e.n] = 1; });
  });
  var preset = Object.keys(presetCodes);
  var presetPresent = preset.filter(function (n) { return present.indexOf(n) >= 0; });
  return { present: present.length, total: codes.length,
           presetPresent: presetPresent.length, presetTotal: preset.length,
           missing: codes.filter(function (n) { return present.indexOf(n) < 0; }) };
}
function verifyOffline() {
  var status = document.getElementById("simPrepareStatus");
  var st = embeddedImageStatus();
  if (status) status.textContent = "Verifica offline: " + st.present + "/" + st.total +
    " immagini base incorporate nell’app; mazzi top tier " + st.presetPresent + "/" + st.presetTotal + "." +
    (st.present === st.total ? " Pronto: attiva la modalità aereo e prova una partita."
      : " Mancanti: " + st.missing.join(", ") + " (si vedranno come carte testuali complete). Ricarica l’app con internet per aggiornare gli asset.");
  return Promise.resolve(st.present);
}
function prepareOffline() {
  var status = document.getElementById("simPrepareStatus");
  var bar = document.getElementById("simPrepareBar");
  if (bar) { bar.style.display = "block"; bar.firstChild.style.width = "100%"; }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
  /* Niente download immagini da rete: gli asset base sono già nei file
     sim-images-*.js precachati dal service worker. Qui verifichiamo solo
     che siano davvero caricati in memoria. */
  return verifyOffline().then(function (present) {
    if (status && present === embeddedImageStatus().total) {
      status.textContent = "Pronto per offline: " + present + "/" + embeddedImageStatus().total +
        " immagini base incorporate. Ora attiva la modalità aereo, chiudi e riapri l’app e gioca una partita di prova.";
    }
    return present;
  });
}

/* ---------- Nuova scena: coach, registro, drag-and-drop ---------- */
function stageEnabled() {
  try { return localStorage.getItem("cyberpunk-tcg-sim-stage") !== "off"; }
  catch (e) { return true; }
}
var COACH_KEY = { "MS01-100": "Memory Relapse è il motore del mazzo GGR: venderla quasi sempre è un errore.",
                  "MS01-093": "Overwatch è la tua minaccia difensiva principale: pensaci bene prima di venderla." };
function coachTips() {
  var tips = [];
  if (!S || S.over) return ["Nessuna partita in corso."];
  if (S.turn !== 0) return ["Turno del bot (lento, una mossa alla volta): osserva registro e campo, poi ragioniamo nel tuo turno."];
  var me = S.players[0], bot = S.players[1];
  var eddies = availableEddies(0);
  var hand = me.hand.map(function (id) { return { id: id, c: CARDS[S.cards[id].n] }; });
  if (me.gigs.length >= 6) tips.push("Sei a " + me.gigs.length + " Gig: priorità a rubare l'ultimo Gig e chiudere. Street Cred " + streetCred(0) + ".");
  else if (bot.gigs.length >= 6) tips.push("Il bot è a " + bot.gigs.length + " Gig: rubagli Gig o difendi il campo, non giocare lento.");
  else tips.push("Race Gig " + me.gigs.length + "–" + bot.gigs.length + " (Street Cred " + streetCred(0) + "–" + streetCred(1) + "): attacca i Gig con un attaccante pronto senza regalare il campo. Trascina l'attaccante sui Gig rivali.");
  var sellable = hand.filter(function (h) { return h.c && (h.c.keywords || []).indexOf("Sell") >= 0 && !COACH_KEY[h.c.n]; });
  var playable = hand.filter(function (h) { return h.c && h.c.type === "Unit" && (h.c.cost || 99) <= eddies + 1; });
  if (sellable.length && playable.length)
    tips.push("Economia: " + eddies + " eddies pronti. Trascina " + sellable[0].c.name + " sugli Eddies per venderla e giocare " + playable[0].c.name + " (costo " + playable[0].c.cost + "), senza toccare le carte chiave.");
  else if (sellable.length)
    tips.push("Economia: " + eddies + " eddies pronti. Se serve un eddie, vendi " + sellable[0].c.name + " trascinandola sugli Eddies.");
  var ow = me.field.concat(me.legends).some(function (f) {
    return (f.gear || []).some(function (g) { return S.cards[g].n === "MS01-093"; });
  });
  if (ow) tips.push("Overwatch in campo: lascia almeno 1 eddie aperto a fine turno per attivarla nel turno avversario.");
  var faceDown = me.legends.filter(function (l) { return !l.faceUp && !l.removed; });
  if (faceDown.length && me.field.length && tips.length < 3)
    tips.push("Call: " + faceDown.length + " Legend coperte. Nel simulatore scegli tu quale chiamare (in partita vera sarebbe casuale): tocca la Legend coperta che vuoi rivelare.");
  var ready = me.field.filter(function (f) { return !f.spent; });
  if (ready.length && bot.gigs.length && tips.length < 3)
    tips.push("Attacco: " + ready.length + " Unit pronte. Scegli il Gig da rubare evitando di regalare minimo o coppie utili; guarda i Blocker pronti.");
  return tips.slice(0, 3);
}
function selectionPanelHtml() {
  if (S.pending || !uiSel || !S.cards[uiSel]) return "";
  var c = CARDS[S.cards[uiSel].n];
  var actions = (S.menuUid === uiSel && S.menuActions) ? S.menuActions : [];
  var selImg = cardImgUrl(c);
  return '<aside class="sim-selectionpanel" aria-label="Carta selezionata">' +
    (selImg ? '<img class="sim-selection-img" src="' + selImg + '" alt="' + escHtml(c.name) + '">' : "") +
    "<h4>" + escHtml(c.name) + "</h4>" +
    (c.effect ? "<p>" + escHtml(c.effect) + "</p>" : "") +
    (actions.some(function (a) { return a.host || a.target; })
      ? '<p><b>Scegli la carta bersaglio:</b></p>' + choiceGridHtml(actions.map(function (a, i) {
          return (a.host || a.target)
            ? choiceCardHtml(a.host || a.target, "card-action", { i: i, sub: a.label }) : "";
        }).filter(Boolean))
      : "") +
    '<div class="sim-actions">' + actions.map(function (a, i) {
      return (a.host || a.target) ? "" :
        '<button class="btn primary" data-sim-act="card-action" data-i="' + i + '">' + escHtml(a.label) + "</button>";
    }).join("") +
    '<button class="btn" data-sim-act="choice-zoom" data-uid="' + uiSel + '" data-code="' + c.n + '">⌕ Ingrandisci</button>' +
    '<button class="btn" data-sim-act="close-menu">Chiudi</button></div></aside>';
}
function coachPanelHtml() {
  return '<aside class="sim-coachpanel" aria-label="Coach e registro">' +
    "<details open><summary>COACH</summary>" +
    coachTips().map(function (t, i) { return '<div class="coach"><b>' + (i + 1) + ".</b> " + escHtml(t) + "</div>"; }).join("") +
    "</details>" +
    '<div class="sim-log"><b>Registro mosse</b>' +
    S.log.slice(-14).map(function (l) { return "<div>• " + escHtml(l) + "</div>"; }).join("") +
    "</div></aside>";
}
var dragState = null, suppressClickUntil = 0;
function dragSource(uidCard) {
  var pl = S.players[0];
  if (pl.hand.indexOf(uidCard) >= 0) return "hand";
  if (findField(0, uidCard)) return "field";
  if (pl.legends.some(function (l) { return l.uid === uidCard; })) return "legend";
  return null;
}
function dragDrop(uidCard, dropEl) {
  if (!dropEl || !S || S.turn !== 0 || S.pending || S.over) return false;
  var src = dragSource(uidCard);
  var card = CARDS[S.cards[uidCard].n];
  var zoneEl = dropEl.closest ? dropEl.closest("[data-zone]") : null;
  var zone = zoneEl ? zoneEl.dataset.zone : "";
  var targetCardEl = dropEl.closest ? dropEl.closest("[data-sim-card],[data-sim-legend]") : null;
  var err = null, acted = true;
  if (src === "hand" && (zone === "eddies-0" || zone === "sell-0" || zone === "deck-0" || zone === "handcount-0")) {
    if (COACH_KEY[card.n]) {
      log("Coach: " + COACH_KEY[card.n]);
      uiSel = uidCard; S.menuUid = uidCard;
      S.menuActions = [{ label: "Vendi comunque (Eddie)", act: "sell" }];
      renderSim(); return true;
    }
    err = sellCard(0, uidCard);
  } else if (src === "hand" && card.type === "Gear" && targetCardEl &&
             targetCardEl.dataset.simSide === "0") {
    err = playCard(0, uidCard, targetCardEl.dataset.simCard || targetCardEl.dataset.simLegend);
  } else if (src === "hand" && (zone === "field-0" || zone === "field-1" || zone === "gigs-1")) {
    if (card.type === "Gear") { cardActionMenu(0, uidCard); return true; }
    err = playCard(0, uidCard);
  } else if (src === "field" && targetCardEl && targetCardEl.dataset.simSide === "1" &&
             targetCardEl.dataset.simCard) {
    err = declareAttack(0, uidCard, targetCardEl.dataset.simCard);
  } else if (src === "field" && (zone === "gigs-1" || zone === "field-1" || zone === "side-1")) {
    err = declareAttack(0, uidCard, null);
  } else if (src === "legend" && zone === "field-0") {
    err = goSolo(0, uidCard);
  } else acted = false;
  if (acted) {
    if (err) { log(err); }
    renderSim();
    if (S && !S.pending && !S.over && S.players[S.turn].isBot) scheduleBot();
  }
  return acted;
}
function initDrag(root) {
  if (!root || root.__dragInit) return;
  root.__dragInit = true;
  var longPressTimer = null;
  root.addEventListener("pointerdown", function (ev) {
    var lpEl = ev.target.closest && ev.target.closest("[data-sim-card],[data-sim-legend]");
    if (lpEl && S && S.cards[lpEl.dataset.simCard || lpEl.dataset.simLegend]) {
      var lpUid = lpEl.dataset.simCard || lpEl.dataset.simLegend;
      clearTimeout(longPressTimer);
      longPressTimer = setTimeout(function () {
        if (dragState && dragState.active) return;
        suppressClickUntil = Date.now() + 400;
        var r = document.getElementById("simRoot");
        var old = document.getElementById("simZoom"); if (old) old.remove();
        if (r) r.insertAdjacentHTML("beforeend", zoomCardHtml(lpUid));
      }, 550);
    }
    if (!stageEnabled() || !S || S.turn !== 0 || S.pending || S.over) return;
    var cardEl = ev.target.closest && ev.target.closest("[data-sim-card],[data-sim-legend]");
    if (!cardEl || cardEl.dataset.simSide !== "0") return;
    dragState = { uid: cardEl.dataset.simCard || cardEl.dataset.simLegend,
                  x: ev.clientX, y: ev.clientY, el: cardEl, ghost: null, active: false };
  });
  document.addEventListener("pointermove", function (ev) {
    if (!dragState) return;
    if (!dragState.active && Math.hypot(ev.clientX - dragState.x, ev.clientY - dragState.y) < 10) return;
    if (!dragState.active) {
      dragState.active = true;
      var g = dragState.el.cloneNode(true);
      g.classList.add("drag-ghost");
      var r = dragState.el.getBoundingClientRect();
      g.style.width = r.width + "px"; g.style.height = r.height + "px";
      document.getElementById("view-sim").appendChild(g);
      dragState.ghost = g;
      root.querySelectorAll("[data-zone]").forEach(function (z) { z.classList.add("drop-hot"); });
      var dc = S.cards[dragState.uid] && CARDS[S.cards[dragState.uid].n];
      if (dc && dragSource(dragState.uid) === "hand" &&
          (dc.keywords || []).indexOf("Sell") >= 0 && !S.players[0].soldThisTurn) {
        var vs = document.getElementById("view-sim");
        if (vs) vs.classList.add("dragging-sell");
        root.querySelectorAll('[data-zone="sell-0"],[data-zone="eddies-0"]')
          .forEach(function (z) { z.classList.add("sell-hot"); });
      }
    }
    dragState.ghost.style.left = ev.clientX + "px";
    dragState.ghost.style.top = ev.clientY + "px";
    ev.preventDefault();
  }, { passive: false });
  document.addEventListener("pointerup", function (ev) {
    clearTimeout(longPressTimer);
    if (!dragState) return;
    var wasActive = dragState.active, uidCard = dragState.uid;
    if (dragState.ghost) dragState.ghost.remove();
    root.querySelectorAll(".drop-hot,.sell-hot").forEach(function (z) { z.classList.remove("drop-hot"); z.classList.remove("sell-hot"); });
    var vs2 = document.getElementById("view-sim"); if (vs2) vs2.classList.remove("dragging-sell");
    dragState = null;
    if (!wasActive) return;
    suppressClickUntil = Date.now() + 350;
    var dropEl = document.elementFromPoint(ev.clientX, ev.clientY);
    dragDrop(uidCard, dropEl);
  });
  document.addEventListener("pointercancel", function () {
    if (dragState && dragState.ghost) dragState.ghost.remove();
    dragState = null;
  });
}

function initSim() {
  if (typeof document === "undefined") return;
  window.renderSim = renderSim;
  var style = document.createElement("style");
  style.textContent = SIM_CSS;
  document.head.appendChild(style);
  var catalog = (typeof activeCatalog === "function") ? activeCatalog() : BAKED_CATALOG;
  catalog.cards.forEach(function (c) { CARDS[c.n] = c; });
  var root = document.getElementById("simRoot");
  window.setSimDeckChoice = function (side, value) {
    side = side === "bot" ? "bot" : "you";
    var found = simFindDeckOption(value);
    if (!found || !found.option.valid) return false;
    SIM_DECK_CHOICE[side] = value;
    SIM_DECK_OPEN[side][found.group.key] = true;
    if (!S) renderSim();
    return true;
  };
  if (root) { root.addEventListener("click", handleSimClick); initDrag(root);
    root.addEventListener("toggle", function (ev) {
      var g = ev.target.closest && ev.target.closest("[data-deck-group]");
      if (!g) return;
      var side = g.dataset.pickerSide === "bot" ? "bot" : "you";
      SIM_DECK_OPEN[side][g.dataset.deckGroup] = !!g.open;
    }, true);
  }
  updateSimViewport();
  window.addEventListener("resize", updateSimViewport);
  window.addEventListener("orientationchange", function () {
    updateSimViewport(); setTimeout(updateSimViewport, 120); setTimeout(updateSimViewport, 400);
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", updateSimViewport);
    window.visualViewport.addEventListener("scroll", updateSimViewport);
  }
  /* Swipe giù sullo zoom = chiudi; Esc = chiudi zoom/menu */
  var zoomTouchY = null;
  document.addEventListener("touchstart", function (ev) {
    zoomTouchY = (ev.target.closest && ev.target.closest("#simZoom") &&
      ev.touches && ev.touches[0]) ? ev.touches[0].clientY : null;
  }, { passive: true });
  document.addEventListener("touchend", function (ev) {
    if (zoomTouchY != null && ev.changedTouches && ev.changedTouches[0] &&
        ev.changedTouches[0].clientY - zoomTouchY > 60) closeZoom();
    zoomTouchY = null;
  }, { passive: true });
  document.addEventListener("keydown", function (ev) {
    if (ev.key !== "Escape") return;
    if (closeZoom()) return;
    if (document.getElementById("simTrash")) { uiDrawer = null; renderSim(); return; }
    if (document.getElementById("simMenu")) { uiSel = null; renderSim(); }
  });
  function loadArch() {
    fetch("meta.json").then(function (r) { return r.json(); }).then(function (data) {
      META_ARCH = data.archetypes || [];
      if (!S) renderSim();
    }).catch(function () {
      if (typeof META !== "undefined" && META) { META_ARCH = META.archetypes || []; renderSim(); }
    });
  }
  loadArch();
  renderSim();
}
if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initSim);
  else initSim();
}
/* Export per i test Node */
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    setCatalog: function (cards, arch) {
      cards.forEach(function (c) { CARDS[c.n] = c; });
      META_ARCH = arch || [];
    },
    newGame: newGame, startTurn: startTurn, endTurn: endTurn,
    botTurn: botTurn, botStepOnce: botStepOnce, botMulligan: botMulligan, doMulligan: doMulligan,
    botReactStep: botReactStep, botHandScore: botHandScore, botChooseGig: botChooseGig,
    botCardValue: botCardValue, botUnitThreat: botUnitThreat, botProfile: botProfile,
    botSellChoice: botSellChoice, botPro: botPro, setupHtml: setupHtml, botAttackChoice: botAttackChoice, botEval: botEval,
    botIsGGR: botIsGGR, botPepeReadyValue: botPepeReadyValue,
    defeatUnit: defeatUnit, resolveJackieProtect: resolveJackieProtect, botJackieProtection: botJackieProtection,
    botProgramScore: botProgramScore, botGearChoice: botGearChoice,
    botGoSoloScore: botGoSoloScore, botUnitPlayScore: botUnitPlayScore,
    resolveAttack: resolveAttack, botGigUtility: botGigUtility,
    getVis: function () { return VIS; }, visBannerHtml: visBannerHtml,
    playCard: playCard, sellCard: sellCard, callLegend: callLegend,
    goSolo: goSolo, spendAbility: spendAbility, declareAttack: declareAttack,
    gainGig: gainGig, chooseFirstPlayer: chooseFirstPlayer,
    applyFirstPlayer: applyFirstPlayer, botChooseFirst: botChooseFirst,
    trashHtml: trashHtml, firstRollHtml: firstRollHtml,
    setDrawer: function (d) { uiDrawer = d; },
    archetypeDeck: archetypeDeck, parseDecklist: parseDecklist, simDeckGroups: simDeckGroups, savedDeckSpec: savedDeckSpec, savedDeckCounts: savedDeckCounts, resolveDeckChoice: resolveDeckChoice,
    getState: function () { return S; },
    setState: function (s) { S = s; },
    parseEffectText: parseEffectText, programText: programText,
    triggerSegment: triggerSegment, SPECIFIC: SPECIFIC,
    powerOf: powerOf, streetCred: streetCred, tileHtml: tileHtml, cardTextHtml: cardTextHtml, pendingHtml: pendingHtml, decisionBarHtml: decisionBarHtml, pendingInner: pendingInner,
    stealGigs: stealGigs, resolveStealChoice: resolveStealChoice, resolveAltPrevent: resolveAltPrevent,
    altCanPrevent: altCanPrevent, altDiscardOptions: altDiscardOptions,
    botAltPreventDecision: botAltPreventDecision, handleAction: handleAction, gearPower: gearPower,
    powerBreakdown: powerBreakdown, boardHtml: boardHtml, coachTips: coachTips, dragDrop: dragDrop, paymentSources: paymentSources, setPaymentChoiceEnabled: setPaymentChoiceEnabled, paymentCoachWarning: paymentCoachWarning, innateAdrenaline: innateAdrenaline, stageEnabled: stageEnabled, sideHtml: sideHtml, zoomCardHtml: zoomCardHtml, SIM_CSS: SIM_CSS, availableEddies: availableEddies, SIM_CACHE: SIM_CACHE, cardImgUrl: cardImgUrl, embeddedImageStatus: embeddedImageStatus, punkStep: punkStep, punkBegin: punkBegin, punkBotStep: punkBotStep, punkBotChoose: punkBotChoose, punkSync: punkSync, punkPendingHtml: punkPendingHtml, punkIntent: punkIntent, punkChooseFor: punkChooseFor, punkCandidates: punkCandidates, punkResolvedValue: punkResolvedValue, punkScore2: punkScore2, setPunkBotMode: function (m) { PUNK_BOT_MODE = m; }, intentHtml: intentHtml, simLayoutInfo: simLayoutInfo, applySimLayout: applySimLayout
  };
}
})();
