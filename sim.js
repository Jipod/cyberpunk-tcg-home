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
var botTimer = null;
/* Riproduzione visiva passo-passo delle mosse del bot.
   Ogni azione del bot emette un evento (banner + carta evidenziata);
   in browser il turno bot avanza un passo alla volta con pausa tra
   un'azione e l'altra, così nessuna mossa avviene di nascosto. */
var VIS = { events: [], queue: [], current: null, playing: false,
            paused: false, timer: null, capturing: false, logBuffer: [],
            reactionStage: null, skipping: false };
var BOTSEQ = null;     // stato macchina a fasi del turno bot
var VIS_SPEEDS = { lenta: 2000, normale: 1200, veloce: 550 };
function visSpeedName() {
  try {
    var v = (typeof localStorage !== "undefined") &&
      localStorage.getItem("cyberpunk-tcg-sim-speed");
    if (v && VIS_SPEEDS[v]) return v;
  } catch (e) {}
  return "normale";
}
function visDelay() { return VIS_SPEEDS[visSpeedName()]; }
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
  var c = cardOf(inst);
  if ((c.keywords || []).indexOf(kw) >= 0) return true;
  return (inst.gear || []).some(function (g) {
    return (CARDS[S.cards[g].n].keywords || []).indexOf(kw) >= 0;
  });
}
function gearPower(inst) {
  return (inst.gear || []).reduce(function (s, g) {
    var p = CARDS[S.cards[g].n].power;
    return s + (p || 0);
  }, 0);
}
/* Potenza corrente di una Unit/Legend in campo. ctx: {attacking, vsLegend} */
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
    if (pl.legends.some(function (l) { return l.n === "SD02-013" && !l.removed; })) pow += 1; // Saburo
  }
  if (inst.n === "MS01-014" && ctx.vsLegend) pow += 2; // Meredith
  if (inst.isLegend && inst.n === "MS01-004") pow += 2 * (inst.gear || []).length; // Royce Legend
  if (inst.fightBonus) pow += inst.fightBonus;
  return Math.max(0, pow);
}
function availableEddies(p) {
  var pl = S.players[p];
  var n = pl.eddies.filter(function (e) { return !e.spent; }).length;
  n += pl.legends.filter(function (l) { return !l.spent && !l.removed && !l.inField; }).length;
  return n;
}
/* Paga costi: prima Eddies, poi Legends coperte, poi scoperte. */
function payCost(p, amount) {
  if (amount <= 0) return true;
  if (availableEddies(p) < amount) return false;
  var pl = S.players[p];
  var left = amount;
  pl.eddies.forEach(function (e) { if (left > 0 && !e.spent) { e.spent = true; left--; } });
  [false, true].forEach(function (faceUp) {
    pl.legends.forEach(function (l) {
      if (left > 0 && !l.spent && !l.removed && !l.inField && !!l.faceUp === faceUp) {
        l.spent = true; left--;
        onLegendSpent(p, l);
      }
    });
  });
  return left === 0;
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
/* Sconfigge una Unit in campo (con protezione Jackie Mama's Favorite). */
function defeatUnit(p, inst, cause) {
  var pl = S.players[p];
  if (!findField(p, inst.uid)) return false;
  var jackie = pl.legends.filter(function (l) {
    return l.n === "MS01-073" && !l.removed && !l.inField;
  })[0];
  if (jackie && !inst.isLegend && availableEddies(p) >= 1 && pl.jackieProtect !== false &&
      (powerOf(p, inst) >= 5 || (cardOf(inst).cost || 0) >= 5)) {
    payCost(p, 1);
    jackie.removed = true;
    log(pname(p) + " paga 1 €$: Jackie Welles: Mama's Favorite è sconfitta al posto di " +
        cardOf(inst).name + " ed è rimossa dal gioco.");
    return false;
  }
  var wasArasaka = /ARASAKA/i.test(cardOf(inst).traits || "");
  log(cardOf(inst).name + " di " + pname(p) + " è sconfitta" + (cause ? " (" + cause + ")" : "") + ".");
  var defeatedText = triggerSegment(cardOf(inst), "Defeated");
  removeFromField(p, inst, "trash");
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
    jackieProtect: true, yorinobuDrew: false, johnnyReadied: false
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
  S.players = [newPlayer("Tu", false, youSpec), newPlayer("Bot", true, botSpec)];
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
  saveSim();
}
function botChooseFirst() {
  var costs = S.players[1].hand.map(function (id) { return CARDS[S.cards[id].n].cost || 0; });
  var avg = costs.reduce(function (a, b) { return a + b; }, 0) / Math.max(1, costs.length);
  return avg <= 2.6 ? 1 : 0;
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

/* ---------- Effetti: parsing e risoluzione ---------- */
function triggerSegment(card, trigger) {
  var lines = (card.effect || "").split("\n");
  var out = [];
  var active = false;
  lines.forEach(function (line) {
    var m = line.match(/^\{([^}]+)\}\s*(.*)$/);
    if (m) {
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
        if (filter.maxPower != null && powerOf(side, f) > filter.maxPower) return;
        if (filter.maxCost != null && (c.cost || 0) > filter.maxCost) return;
        if (filter.spentOnly && !f.spent) return;
        if (filter.readyOnly && f.spent) return;
        if (filter.lessThanFriendly) {
          var best = Math.max.apply(null, S.players[p].field.map(function (x) { return powerOf(p, x); }).concat([0]));
          if (powerOf(side, f) >= best) return;
        }
        out.push({ side: side, uid: f.uid, label: c.name + " (" + powerOf(side, f) + "⚔" +
                   (f.spent ? ", spent" : "") + ") — " + pname(side) });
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
  else if (step.action === "spend") { inst.spent = true; log(cardOf(inst).name + " viene spent."); onUnitSpent(cand.side, inst); }
  else if (step.action === "ready") { inst.spent = false; log(cardOf(inst).name + " torna ready."); }
  else if (step.action === "tempPow") {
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
function botPickTarget(step, cands) {
  // Sceglie il bersaglio più prezioso per azioni ostili, il migliore per i buff.
  var scored = cands.map(function (cand) {
    var inst = findField(cand.side, cand.uid);
    var val = inst ? powerOf(cand.side, inst) + (cardOf(inst).cost || 0) : 0;
    if (step.action === "tempPow" && step.amount > 0) val = inst && !inst.spent ? val : val - 5;
    return { cand: cand, val: val };
  }).sort(function (a, b) { return b.val - a.val; });
  return scored[0].cand;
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
function stealGigs(p, count, attackerInst) {
  var rv = S.players[opp(p)];
  var stolen = [];
  for (var i = 0; i < count && rv.gigs.length; i++) {
    // Il difensore sceglie quale Gig perdere: cede il valore più basso.
    var idx = 0;
    rv.gigs.forEach(function (g, j) { if (g.value < rv.gigs[idx].value) idx = j; });
    var g = rv.gigs.splice(idx, 1)[0];
    S.players[p].gigs.push(g);
    stolen.push(g);
    log(pname(p) + " ruba un Gig d" + g.die + " (valore " + g.value + ").");
  }
  if (stolen.length && attackerInst) {
    // 6th Street Recruits: rubare un d6 aumenta un Gig fino a 6.
    if (stolen.some(function (g) { return g.die === 6; }) &&
        S.players[p].field.some(function (f) { return f.n === "MS01-006"; })) {
      var own = S.players[p].gigs;
      var target = own.slice().sort(function (a, b) { return a.value - b.value; })[0];
      if (target) adjustGig(p, own.indexOf(target), 6, p);
    }
  }
  checkOvertime();
  return stolen.length;
}
function botAutoPick(pend) {
  var p = pend.p, pl = S.players[p];
  var opts = pend.options.slice().sort(function (a, b) {
    return (CARDS[S.cards[b.uid].n].cost || 0) - (CARDS[S.cards[a.uid].n].cost || 0);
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
          return (b.score || 0) - (a.score || 0);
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
      if (inst) inst.tempPow = (inst.tempPow || 0) + step.amount;
      break;
    }
    case "spendAll":
      S.players[opp(p)].field.forEach(function (f) { f.spent = true; });
      log("Tutte le Unit rivali vengono spent.");
      break;
    case "gigAdjust": {
      var ownGigs = pl.gigs;
      if (!ownGigs.length) { log("Nessun Gig da modificare."); break; }
      if (pl.isBot) {
        var idx = 0;
        ownGigs.forEach(function (g, j) {
          if (step.mode === "decrease" ? g.value > ownGigs[idx].value
                                       : g.value < ownGigs[idx].value) idx = j;
        });
        adjustGig(p, idx, step.mode === "decrease" ? -step.amount : step.amount, p);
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
            return powerOf(side, a) - powerOf(side, b);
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
          return (CARDS[S.cards[b].n].power || 0) - (CARDS[S.cards[a].n].power || 0);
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
        // Crea una value-pair se possibile, altrimenti alza il Gig più basso.
        var done = false;
        pl.gigs.forEach(function (g) {
          pl.gigs.forEach(function (h) {
            if (!done && g !== h && g.value < h.value && h.value <= g.die) {
              g.value = h.value; done = true;
              log("Bot imposta un Gig a " + h.value + " (value-pair).");
            }
          });
        });
        if (!done && pl.gigs.length) {
          var lowG = pl.gigs.slice().sort(function (a, b) { return a.value - b.value; })[0];
          lowG.value = lowG.die;
          log("Bot imposta un Gig al massimo (" + lowG.die + ").");
        }
        if (valuePairs(p) > 0 && step.drawOnPair) drawCards(p, 1);
      } else {
        S.pending = { type: "setGigValue", p: p, step: step };
      }
      break;
    }
    case "stealGig": stealGigs(p, step.count, null); break;
    case "swapGigs": {
      var mine = pl.gigs, theirs = S.players[opp(p)].gigs;
      if (!mine.length || !theirs.length) break;
      if (pl.isBot) {
        var myLow = mine.slice().sort(function (a, b) { return a.value - b.value; })[0];
        var thHigh = theirs.slice().sort(function (a, b) { return b.value - a.value; })[0];
        if (thHigh.value > myLow.value) {
          mine.splice(mine.indexOf(myLow), 1); theirs.splice(theirs.indexOf(thHigh), 1);
          mine.push(thHigh); theirs.push(myLow);
          log("Bot scambia un Gig " + myLow.value + " con un Gig " + thHigh.value + ".");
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
function onUnitSpent(p, inst) {
  // Arasaka Emergency Radioport: quando l'host viene spent, Call gratis possibile.
  if ((inst.gear || []).some(function (g) { return S.cards[g].n === "MS01-023"; })) {
    maybeRadioport(p);
  }
}
function onLegendSpent(p, legend) {
  if ((legend.gear || []).some(function (g) { return S.cards[g].n === "MS01-023"; })) {
    maybeRadioport(p);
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
  "MS01-088": function (p) { // Sandayu Oda
    var steps = [];
    for (var i = 0; i < valuePairs(p); i++) {
      steps.push({ kind: "target", p: p, filter: { side: "rival", zone: "field", readyOnly: true },
                   action: "spend", label: "Sandayu Oda: spend una Unit rivale" });
    }
    if (!steps.length) steps.push({ kind: "log", text: "Sandayu Oda: nessuna value-pair, nessuno spend." });
    return steps;
  },
  "MS01-091": function (p) {
    return [{ kind: "target", p: p, filter: { side: "friendly", zone: "field", maxCost: 5 },
              action: "adrenaline", label: "Valentino Street Racer: dai Adrenaline a una tua Unit (costo ≤5)" }];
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
    return [{ kind: "choice", p: p, label: "Gunpoint Diplomacy: scegli un effetto", options: [
      { label: "Una tua Unit può attaccare Unit ready questo turno", score: 1, steps: [
        { kind: "target", p: p, filter: { side: "friendly", zone: "field" },
          action: "attackReady", label: "Scegli la Unit" }] },
      { label: "Una tua Unit +3 potenza questo turno", score: 2, steps: [
        { kind: "target", p: p, filter: { side: "friendly", zone: "field" },
          action: "tempPow", amount: 3, label: "Scegli la Unit (+3)" }] }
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
              action: "tempPow", amount: n, label: "Synapse Burnout: +" + n + " potenza a una tua Unit" }];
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
  ,"MS01-108": function (p) { return [{ kind: "judySpend", p: p }]; }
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
        opts.sort(function (a, b) { return (CARDS[S.cards[b].n].power || 0) - (CARDS[S.cards[a].n].power || 0); });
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
      progs.slice(0, 2).forEach(function (id) {
        pl.hand = pl.hand.filter(function (x) { return x !== id; });
        pl.trash.push(id);
      });
      log(pname(p) + " scarta 2 Program per Maman Brigitte.");
      S.queue.unshift({ kind: "target", p: p,
        filter: { side: "rival", zone: "field" }, action: "bottom",
        label: "Maman Brigitte: bottom-deck una Unit rivale senza Gear" });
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
  if (inst && step.action === "attackReady") {
    inst.attackReady = true; log(cardOf(inst).name + " può attaccare Unit ready questo turno."); return;
  }
  if (inst && step.action === "spendCantReady") {
    inst.spent = true; inst.cantReadyUntil = S.players[step.p].turns + 1;
    inst.cantReadyOwner = step.p;
    log(cardOf(inst).name + " viene spent e non può tornare ready fino al prossimo turno di " + pname(step.p) + ".");
    onUnitSpent(cand.side, inst);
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
  pl.yorinobuDrew = false;
  pl.johnnyReadied = false;
  pl.appetite = false; pl.safetyOverride = false; pl.rebootOptics = false;
  pl.stealMinus = 0; pl.goSoloDiscount = 0;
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
    f.spent = false; f.lag = false; f.tempPow = 0; f.fightBonus = 0;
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
      var order = [12, 10, 8, 6, 4, 20];
      var die = order.filter(function (d) { return pl.fixer.indexOf(d) >= 0; })[0];
      gainGig(p, die);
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
    pl.gigs.length + "/7).", null, null, "gigs-" + p, !isBotSide(p),
    { die: die, value: value, side: p });
  S.phase = "main";
  checkOvertime();
}
function endTurn(p) {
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
      defeatUnit(p, f, "Cyberpsychosis");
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
  pl.field.forEach(function (f) { f.tempPow = 0; f.fightBonus = 0; });
  saveSim();
  if (!S.over) startTurn(opp(p));
}
function sellCard(p, uidCard) {
  var pl = S.players[p];
  var card = CARDS[S.cards[uidCard].n];
  if (pl.soldThisTurn) return "Hai già venduto una carta questo turno.";
  if ((card.keywords || []).indexOf("Sell") < 0) return "Questa carta non ha il tag Sell.";
  pl.hand = pl.hand.filter(function (x) { return x !== uidCard; });
  pl.eddies.push({ uid: uidCard, spent: false });
  pl.soldThisTurn = true;
  log(pname(p) + " vende " + card.name + " (Eddies: " + pl.eddies.length + ").");
  emitVis("sell", whoVerb(p, "Il bot vende ", "Vendi ") + card.name +
    " e guadagna 1 Eddie (ora " + pl.eddies.length + " Eddies).",
    uidCard, null, "eddies-" + p, !isBotSide(p));
  saveSim(); renderSim();
  return null;
}
function playCard(p, uidCard, equipTargetUid) {
  var pl = S.players[p];
  var card = CARDS[S.cards[uidCard].n];
  var cost = playCost(p, card);
  if (availableEddies(p) < cost) return "Eddies insufficienti (costo " + cost + ").";
  if (card.type === "Gear" && !equipTargetUid) return "Scegli a chi equipaggiare.";
  payCost(p, cost);
  pl.hand = pl.hand.filter(function (x) { return x !== uidCard; });
  if (card.type === "Unit") {
    var inst = { uid: uidCard, n: card.n, spent: false,
                 lag: (card.keywords || []).indexOf("Adrenaline") < 0 &&
                      !(card.n === "MS01-083" && S.players[opp(p)].gigs.length > pl.gigs.length) &&
                      card.n !== "MS01-088",
                 gear: [], tempPow: 0,
                 canAttackUnitsLag: card.n === "MS01-088" };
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
    log(pname(p) + " equipaggia " + card.name + " a " + CARDS[host.n].name + ".");
    emitVis("equip", whoVerb(p, "Il bot equipaggia ", "Equipaggi ") + card.name + " a " +
      CARDS[host.n].name + ".", uidCard, equipTargetUid, null, !isBotSide(p));
  } else if (card.type === "Program") {
    log(pname(p) + " gioca " + card.name + " (" + cost + " €$).");
    emitVis("program", whoVerb(p, "Il bot gioca il Program ", "Giochi il Program ") +
      card.name + " (" + cost + " €$).", uidCard, null, null, !isBotSide(p));
    trashCard(p, uidCard);
    resolveEffectText(programText(card), p, uidCard, card);
  }
  saveSim(); renderSim();
  return null;
}
function callLegend(p, free) {
  var pl = S.players[p];
  if (pl.calledThisTurn) return "Hai già chiamato una Legend questo turno.";
  var faceDown = pl.legends.filter(function (l) { return !l.faceUp && !l.removed && !l.inField; });
  if (!faceDown.length) return "Nessuna Legend coperta da chiamare.";
  if (!free) {
    if (availableEddies(p) < 1) return "Serve 1 €$ per chiamare una Legend.";
    payCost(p, 1);
  }
  var leg = faceDown[rnd(faceDown.length)];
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
function goSolo(p, legendUid) {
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
  if (availableEddies(p) < cost) return "Eddies insufficienti per Go Solo (" + cost + " €$).";
  payCost(p, cost);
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
function spendAbility(p, uidCard) {
  var pl = S.players[p];
  var inst = findField(p, uidCard);
  var leg = pl.legends.filter(function (l) { return l.uid === uidCard; })[0];
  var card = CARDS[S.cards[uidCard].n];
  var text = triggerSegment(card, "Spend");
  if (!text) return "Nessuna abilità Spend.";
  var costMatch = (card.effect || "").match(/(\d+) €\$, \{Spend\}/);
  var cost = costMatch ? +costMatch[1] : 0;
  if (inst) {
    if (inst.spent) return "Carta già spent.";
    if (availableEddies(p) < cost) return "Eddies insufficienti.";
    payCost(p, cost);
    inst.spent = true;
    onUnitSpent(p, inst);
  } else if (leg) {
    if (leg.spent || leg.removed || leg.inField) return "Legend già spent.";
    if (!leg.faceUp) return "Legend coperta.";
    if (availableEddies(p) < cost) return "Eddies insufficienti.";
    payCost(p, cost);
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
  if (inst.spent) return false;
  if (cardOf(inst).n === "MS01-076") return false; // Corpo Security
  if (inst.cantAttackUntil != null && inst.cantAttackOwner != null &&
      S.players[inst.cantAttackOwner].turns < inst.cantAttackUntil) return false;
  if (inst.lag && !inst.canAttackUnitsLag) return false;
  return true;
}
function declareAttack(p, attackerUid, targetUid) {
  // targetUid null = Gig area rivale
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
  if (S.pending) { S.attack.waitingEffect = true; saveSim(); renderSim(); return null; }
  reactionWindow();
  saveSim(); renderSim();
  return null;
}
function reactionWindow() {
  var atk = S.attack;
  if (!atk) return;
  var defender = opp(atk.p);
  if (S.players[defender].isBot) {
    if (typeof window !== "undefined" && !VIS.skipping) {
      VIS.reactionStage = 0;
      scheduleBot();
    } else {
      botReact(defender);
      resolveAttack();
    }
  } else {
    S.pending = { type: "reaction", p: defender };
  }
}
function resolveAttack() {
  var atk = S.attack;
  if (!atk) return;
  var _logStart = S.log.length;
  var _atkUid = atk.attackerUid, _tgtUid = atk.blockedBy || atk.targetUid;
  S.attack = null;
  var p = atk.p, d = opp(p);
  var attacker = findField(p, atk.attackerUid);
  if (!attacker) { log("L'attaccante non è più in campo: attacco annullato."); afterAttack(p); return; }
  var targetUid = atk.blockedBy || atk.targetUid;
  if (targetUid) {
    var target = findField(d, targetUid);
    if (!target) { log("Il bersaglio non è più in campo."); afterAttack(p); return; }
    target.foughtThisTurn = true;
    var aPow = powerOf(p, attacker, { attacking: true, vsLegend: !!target.isLegend });
    var tPow = powerOf(d, target, { vsLegend: !!attacker.isLegend });
    // Johnny Silverhand vince contro CORPO
    var johnnyWins = attacker.n === "MS01-011" && /CORPO/i.test(cardOf(target).traits || "");
    var targetJohnnyWins = target.n === "MS01-011" && /CORPO/i.test(cardOf(attacker).traits || "");
    log("Combattimento: " + cardOf(attacker).name + " " + aPow + "⚔ vs " +
        cardOf(target).name + " " + tPow + "⚔.");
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
    var margin = aPow - tPow;
    if (targetDies) defeatUnit(d, target, "combattimento");
    if (attackerDies && findField(p, attacker.uid)) defeatUnit(p, attacker, "combattimento");
    if (!attackerDies && findField(p, attacker.uid)) {
      if (attacker.n === "MS01-011" && !S.players[p].johnnyReadied) {
        S.players[p].johnnyReadied = true;
        attacker.spent = false;
        log("Johnny Silverhand vince e torna ready.");
      }
      if ((attacker.gear || []).some(function (g) { return S.cards[g].n === "MS01-026"; })) {
        drawCards(p, 1); log("Satori: " + pname(p) + " pesca 1.");
      }
      if (S.players[p].appetite && margin >= 3) {
        S.players[p].appetite = false;
        log("Appetite for Destruction: furto extra.");
        stealGigs(p, 1, attacker);
      }
    }
    if (target.n === "MS01-079" && targetDies && !attackerDies && findField(p, attacker.uid)) {
      log("Maelstrom Zealots: l'attaccante viene sconfitto.");
      defeatUnit(p, attacker, "Maelstrom Zealots");
    }
  } else {
    var pow = powerOf(p, attacker, { attacking: true });
    var count = pow === 0 ? 0 : 1 + Math.floor(pow / 10);
    count = Math.max(0, count - (S.players[d].stealMinus || 0));
    if (count === 0) log(cardOf(attacker).name + " non ruba Gig (potenza " + pow + ").");
    else stealGigs(p, count, attacker);
  }
  var _lines = S.log.slice(_logStart);
  if (_lines.length) {
    var ev = emitVis("resolve", "Esito attacco: " + _lines[_lines.length - 1],
      _atkUid, _tgtUid, _tgtUid ? null : "gigs-" + d);
    ev.lines = _lines.slice(0, -1);
  }
  afterAttack(p);
}
function afterAttack(p) {
  saveSim(); renderSim();
  if (S.over) return;
  if (S.players[p].isBot && S.turn === p && !S.pending && !VIS.playing) scheduleBot();
}

/* ---------- Bot euristico (a passi, con eventi visivi) ---------- */
/* Una singola reazione del bot (Quick oppure Blocker). Ritorna true se ha agito. */
function botReactStep(d) {
  var atk = S.attack;
  if (!atk) return false;
  var attacker = findField(atk.p, atk.attackerUid);
  if (!attacker) return false;
  var pl = S.players[d];
  var aPow = powerOf(atk.p, attacker, { attacking: true });
  var stealing = !atk.targetUid;
  if (!atk._botQuickDone) {
    atk._botQuickDone = true;
    var quicks = pl.hand.filter(function (id) {
      var c = CARDS[S.cards[id].n];
      return (c.keywords || []).indexOf("Quick") >= 0 && availableEddies(d) >= playCost(d, c);
    });
    for (var i = 0; i < quicks.length; i++) {
      var qc = CARDS[S.cards[quicks[i]].n];
      var use = false;
      if (qc.n === "MS01-132" && stealing && aPow <= 10) use = true; // Floor It
      if (qc.n === "MS01-103" && stealing) use = true; // Take Control
      if (qc.n === "MS01-031") use = false; // Detonate: tienila
      if (qc.n === "MS01-136" && atk.targetUid) use = true; // Reboot Optics
      if (qc.n === "MS01-069" && atk.targetUid) use = true; // Safety Override
      if (use) {
        log("Bot reagisce con " + qc.name + ".");
        playCard(d, quicks[i]); // emette l'evento visivo Quick/Program
        return true;
      }
    }
  }
  if (!findField(atk.p, atk.attackerUid)) return false;
  if (!atk.blockedBy) {
    var blockers = pl.field.filter(function (f) { return !f.spent && hasKeyword(f, "Blocker"); });
    if (blockers.length && stealing) {
      var critical = S.players[atk.p].gigs.length >= 5 || pl.gigs.length <= 3;
      var best = blockers.slice().sort(function (a, b) {
        return powerOf(d, b) - powerOf(d, a);
      })[0];
      if (critical || powerOf(d, best) > aPow) {
        best.spent = true;
        atk.blockedBy = best.uid;
        log("Bot blocca con " + cardOf(best).name + ".");
        emitVis("block", "Il bot blocca l'attacco con " + cardOf(best).name +
          " (" + powerOf(d, best) + "⚔).", best.uid, atk.attackerUid);
        if (best.n === "MS01-013") { // La Llorona
          var idx = 0;
          pl.gigs.forEach(function (g, j) { if (g.value < pl.gigs[idx].value) idx = j; });
          if (pl.gigs.length) adjustGig(d, idx, 3, d);
        }
        onUnitSpent(d, best);
        return true;
      }
    }
  }
  return false;
}
function botReact(d) {
  var guard = 0;
  while (guard++ < 4 && botReactStep(d)) { /* tutte le reazioni, headless */ }
}
/* Macchina a fasi del turno bot: ogni chiamata esegue UNA azione visibile.
   Ritorna: "more" | "pending" | "done" | "over". */
function botStepOnce() {
  if (!S || S.over) return "over";
  if (S.pending) return "pending";
  var p = S.turn;
  if (!S.players[p].isBot) return "done";
  var pl = S.players[p];
  if (!BOTSEQ) BOTSEQ = { phase: 0, playGuard: 0, atkGuard: 0 };
  var evBefore = VIS.events.length;
  VIS.capturing = true; VIS.logBuffer = [];
  var acted = false, finished = false;
  while (!acted && !finished && !S.over && !S.pending) {
    var phase = BOTSEQ.phase;
    if (phase === 0) { // Vendita
      BOTSEQ.phase = 1;
      if (!pl.soldThisTurn) {
        var sellable = pl.hand.filter(function (id) {
          return (CARDS[S.cards[id].n].keywords || []).indexOf("Sell") >= 0;
        });
        if (sellable.length && (pl.eddies.length < 6 || pl.hand.length > 6)) {
          sellable.sort(function (a, b) {
            var ca = CARDS[S.cards[a].n], cb = CARDS[S.cards[b].n];
            var score = function (c) {
              return (c.type === "Program" ? 3 : 0) + (c.cost || 0) -
                     ((c.keywords || []).indexOf("Quick") >= 0 ? 4 : 0);
            };
            return score(cb) - score(ca);
          });
          sellCard(p, sellable[0]); acted = true;
        }
      }
    } else if (phase === 1) { // Call Legend
      BOTSEQ.phase = 2;
      if (!pl.calledThisTurn &&
          pl.legends.some(function (l) { return !l.faceUp && !l.removed; }) &&
          availableEddies(p) >= 3) {
        callLegend(p, false); acted = true;
      }
    } else if (phase === 2) { // Gioca carte in curva (una per passo)
      if (BOTSEQ.playGuard++ >= 12) { BOTSEQ.phase = 3; continue; }
      var playable = pl.hand.filter(function (id) {
        var c = CARDS[S.cards[id].n];
        if (availableEddies(p) < playCost(p, c)) return false;
        if (c.type === "Gear") return pl.field.length > 0;
        if (c.type === "Program") return botProgramWorth(p, c);
        return c.type === "Unit";
      });
      if (!playable.length) { BOTSEQ.phase = 3; continue; }
      playable.sort(function (a, b) {
        var ca = CARDS[S.cards[a].n], cb = CARDS[S.cards[b].n];
        var rank = function (c) { return (c.type === "Unit" ? 100 : c.type === "Gear" ? 50 : 10) + (c.cost || 0); };
        return rank(cb) - rank(ca);
      });
      var pick = playable[0];
      var pc = CARDS[S.cards[pick].n];
      if (pc.type === "Gear") {
        var host = pl.field.slice().sort(function (a, b) { return powerOf(p, b) - powerOf(p, a); })[0];
        playCard(p, pick, host.uid);
      } else {
        playCard(p, pick);
      }
      acted = true;
    } else if (phase === 3) { // Go Solo
      BOTSEQ.phase = 4;
      var solo = pl.legends.filter(function (l) {
        var c = CARDS[l.n];
        return !l.removed && !l.inField && (c.keywords || []).indexOf("Go Solo") >= 0 &&
               availableEddies(p) >= (c.cost || 99) && (c.power || 0) >= 6;
      })[0];
      if (solo && pl.turns >= 3) { goSolo(p, solo.uid); acted = true; }
    } else if (phase === 4) { // Abilità Spend utili (Padre)
      BOTSEQ.phase = 5;
      var padre = pl.legends.filter(function (l) {
        return l.n === "MS01-074" && l.faceUp && !l.spent && !l.removed;
      })[0];
      if (padre && pl.gigs.length >= 2) { spendAbility(p, padre.uid); acted = true; }
    } else if (phase === 5) { // Attacchi (uno per passo)
      if (BOTSEQ.atkGuard++ >= 10) { BOTSEQ.phase = 6; continue; }
      var attackers = pl.field.filter(function (f) { return canAttack(p, f); });
      if (!attackers.length) { BOTSEQ.phase = 6; continue; }
      attackers.sort(function (a, b) {
        return powerOf(p, b, { attacking: true }) - powerOf(p, a, { attacking: true });
      });
      var atk = attackers[0];
      var aPow = powerOf(p, atk, { attacking: true });
      var rv = S.players[opp(p)];
      var prey = rv.field.filter(function (f) {
        return f.spent && powerOf(opp(p), f) < aPow;
      }).sort(function (a, b) { return powerOf(opp(p), b) - powerOf(opp(p), a); })[0];
      var blockersReady = rv.field.some(function (f) { return !f.spent && hasKeyword(f, "Blocker"); });
      if (atk.lag && atk.canAttackUnitsLag) {
        if (prey) { declareAttack(p, atk.uid, prey.uid); acted = true; }
        else BOTSEQ.phase = 6;
      } else if (prey && (powerOf(opp(p), prey) >= 6 || rv.gigs.length === 0 ||
                          (blockersReady && pl.gigs.length < 5))) {
        declareAttack(p, atk.uid, prey.uid); acted = true;
      } else if (rv.gigs.length > 0 && aPow > 0) {
        declareAttack(p, atk.uid, null); acted = true;
      } else if (prey) {
        declareAttack(p, atk.uid, prey.uid); acted = true;
      } else BOTSEQ.phase = 6;
    } else { // Fine turno
      finished = true;
      log("Bot passa il turno.");
      emitVis("pass", "Il bot passa il turno. Tocca a te!", null, null, "side-0");
      BOTSEQ = null;
      endTurn(p);
      acted = true;
    }
  }
  VIS.capturing = false;
  /* Nessuna azione di nascosto: se il passo ha agito senza evento
     esplicito, crea un evento dal registro. Le righe di log del passo
     (effetti, sconfitte, furti) vanno nel banner come dettaglio. */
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
    VIS.current = VIS.queue.shift();
    renderSim();
    animateEvent(VIS.current, null);
    VIS.timer = setTimeout(botPlaybackTick,
      VIS.current.human ? 480 : visDelay());
    return;
  }
  if (!S.players[S.turn].isBot && !VIS.reactionStage) {
    VIS.playing = false; VIS.current = null; renderSim(); return;
  }
  if (S.over) { VIS.playing = false; VIS.current = null; renderSim(); return; }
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
      VIS.current = VIS.queue.shift() || VIS.current;
      renderSim();
      animateEvent(VIS.current, beforeR);
      VIS.timer = setTimeout(botPlaybackTick, visDelay());
      return;
    }
    VIS.reactionStage = null;
    var beforeRes = captureRects();
    resolveAttack(); // emette evento esito
    VIS.current = VIS.queue.shift() || VIS.current;
    if (S.pending) { VIS.playing = false; renderSim(); animateEvent(VIS.current, beforeRes); return; }
    renderSim();
    animateEvent(VIS.current, beforeRes);
    VIS.timer = setTimeout(botPlaybackTick, visDelay());
    return;
  }
  if (!S.players[S.turn].isBot) { VIS.playing = false; renderSim(); return; }
  var beforeStep = captureRects();
  var r = botStepOnce();
  VIS.current = VIS.queue.shift() || VIS.current;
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
      if (!S.pending) VIS.current = null;
      renderSim();
    }, visDelay());
  }
}
function botPlaybackPause() {
  VIS.paused = !VIS.paused;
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
  VIS.queue = []; VIS.current = null; VIS.playing = false; VIS.skipping = false;
  saveSim(); renderSim();
}
function botProgramWorth(p, c) {
  var rv = S.players[opp(p)];
  switch (c.n) {
    case "MS01-029": case "MS01-030": case "MS01-105":
      return rv.field.some(function (f) { return powerOf(opp(p), f) >= 4; });
    case "MS01-097": case "MS01-100":
      return rv.field.some(function (f) { return !f.spent; });
    case "MS01-098": return rv.field.length >= 2;
    case "MS01-133": case "MS01-140": return rv.field.length > 0;
    case "MS01-131": return rv.field.some(function (f) { return !f.spent && powerOf(opp(p), f) >= 5; });
    case "MS01-132": case "MS01-103": case "MS01-031": case "MS01-136":
    case "MS01-069": case "MS01-102": case "MS01-067":
      return false; // Quick: tienili per le reazioni
    case "MS01-104":
      return S.players[p].trash.some(function (id) {
        var tc = CARDS[S.cards[id].n];
        return tc.type === "Unit" && (tc.cost || 0) <= 3;
      });
    case "MS01-068": return rv.field.length > 0 && S.players[p].field.length > 0;
    case "MS01-028": case "MS01-032":
      return S.players[p].field.some(function (f) { return canAttack(p, f); });
    default: return true;
  }
}
function botMulligan(p) {
  var pl = S.players[p];
  var sellable = pl.hand.filter(function (id) {
    return (CARDS[S.cards[id].n].keywords || []).indexOf("Sell") >= 0;
  }).length;
  var cheap = pl.hand.filter(function (id) {
    var c = CARDS[S.cards[id].n];
    return c.type === "Unit" && (c.cost || 9) <= 3;
  }).length;
  return sellable === 0 || cheap === 0;
}
function doMulligan(p) {
  var pl = S.players[p];
  pl.deck = shuffle(pl.deck.concat(pl.hand));
  pl.hand = [];
  for (var i = 0; i < 6; i++) pl.hand.push(pl.deck.pop());
  log(pname(p) + " fa mulligan.");
  emitVis("mulligan", whoVerb(p, "Il bot fa mulligan", "Fai mulligan") +
    ": rimescola e pesca 6 nuove carte.", null, null, "hand-" + p, !isBotSide(p));
}

/* ---------- Preset mazzi top tier (ricostruiti da meta.json) ---------- */
function archetypeDeck(arch) {
  // Lista legale ricostruita: copie = round(avg) cappate a 3, ordinate per
  // inclusione; riempie fino a 40, taglia oltre 44 mantenendo le più giocate.
  var entries = arch.main.map(function (x) {
    return { n: x.n, qty: Math.max(1, Math.min(3, Math.round(x.avg))), pct: x.pct };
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
  var legends = [], main = [];
  (deck.cards || []).forEach(function (e) {
    if (!CARDS[e.cardNumber]) return;
    if (e.zone === "legend") legends.push(e.cardNumber);
    else if (e.zone === "main") main.push({ n: e.cardNumber, qty: e.quantity });
  });
  return { name: deck.name, legends: legends, main: main, reconstructed: false };
}
function parseDecklist(text) {
  var legends = [], main = [], zone = "main";
  text.split("\n").forEach(function (line) {
    var t = line.trim();
    if (!t) return;
    if (/^legends/i.test(t)) { zone = "legend"; return; }
    if (/^main/i.test(t)) { zone = "main"; return; }
    if (/^side/i.test(t)) { zone = "side"; return; }
    var m = t.match(/^(\d+)\s*x?\s+(.+?)(?:\s*\(([A-Z0-9-]+)\))?$/i);
    if (!m) return;
    var qty = +m[1], name = m[2].trim(), code = m[3];
    var card = code && CARDS[code] ? CARDS[code] :
      Object.keys(CARDS).map(function (k) { return CARDS[k]; })
        .filter(function (c) { return c.name.toLowerCase() === name.toLowerCase(); })[0];
    if (!card) return;
    if (zone === "legend" || card.type === "Legend") legends.push(card.n);
    else if (zone === "main") main.push({ n: card.n, qty: qty });
  });
  return { name: "Mazzo importato", legends: legends.slice(0, 3), main: main, reconstructed: false };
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
"#view-sim .sim-side.you .sim-gigcount{border-color:var(--cp-green);color:var(--cp-green)}",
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
".sim-dieroll.you .die{border-color:#8dff2e;text-shadow:0 0 18px rgba(141,255,46,.9);box-shadow:0 22px 50px rgba(0,0,0,.75),0 0 34px rgba(141,255,46,.5)}",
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
    (c.cost != null ? " · costo " + c.cost + " €$" : "") +
    (pow != null ? " · potenza " + pow : "") +
    (c.ram != null ? " · RAM " + c.ram : "") +
    ((c.keywords || []).length ? "\n" + escHtml(c.keywords.join(", ")) : "") +
    (c.effect ? "\n\n" + escHtml(c.effect) : "") + "</div>";
}
function tileHtml(p, inst, opts) {
  opts = opts || {};
  var c = cardOf(inst);
  var img = cardImgUrl(c);
  var pow = (c.type === "Unit" || inst.isLegend) ? powerOf(p, inst) : c.power;
  return '<button type="button" class="sim-card' + (opts.big ? " big" : "") +
    (img ? "" : " noimg") + (inst.spent ? " spent" : "") +
    (inst.lag ? " lag" : "") + (uiSel === inst.uid ? " sel" : "") +
    (VIS.current && VIS.current.uid === inst.uid ? " vis-src" : "") +
    (VIS.current && VIS.current.targetUid === inst.uid ? " vis-tgt" : "") +
    '" data-sim-card="' + inst.uid + '" data-sim-side="' + p + '">' +
    (c.cost != null ? '<span class="cost">' + c.cost + "</span>" : "") +
    (inst.spent ? '<span class="spenttag">SPENT</span>' : "") +
    (img ? '<img src="' + img + '" alt="' + escHtml(c.name) + '" loading="eager" onerror="this.parentNode.classList.add(\'noimg\');this.remove()">' : "") +
    '<div class="nm">' + escHtml(c.name) + "</div>" +
    '<div class="meta">' + c.type + " · " + c.color +
    (c.cost != null ? " · " + c.cost + " €$" : "") +
    (pow != null ? " · " + pow + "⚔" : "") +
    (inst.spent ? " · spent" : "") + (inst.lag ? " · Lag" : "") + "</div>" +
    cardTextHtml(c, pow) +
    ((inst.gear || []).length ? '<div class="meta gearmeta">⚙ ' + inst.gear.map(function (g) {
      return escHtml(CARDS[S.cards[g].n].name.split(":")[0]);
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
    (c.cost != null ? " · costo " + c.cost + " €$" : "") +
    (c.power != null ? " · potenza " + c.power : "") +
    (c.ram != null ? " · RAM " + c.ram : "") + "</p>" +
    ((c.keywords || []).length ? "<p>" + escHtml(c.keywords.join(", ")) + "</p>" : "") +
    (c.effect ? "<p style='white-space:pre-wrap'>" + escHtml(c.effect) + "</p>" : "") +
    '<p class="sim-zoom-hint">Tocca ovunque per chiudere</p>' +
    '<div class="sim-actions"><button class="btn primary" data-sim-act="close-zoom">✕ Chiudi</button></div></div></div>';
}
function closeZoom() {
  var z = document.getElementById("simZoom");
  if (z) z.remove();
  return !!z;
}
function legendTileHtml(p, leg) {
  var c = CARDS[leg.n];
  if (leg.removed) return "";
  if (!leg.faceUp && !leg.inField) {
    return '<button type="button" class="sim-card facedown' + (leg.spent ? " spent" : "") +
      (VIS.current && VIS.current.uid === leg.uid ? " vis-src" : "") +
      '" data-sim-legend="' + leg.uid + '" data-sim-side="' + p + '">' +
      '<span class="backlogo">CYBERPUNK</span>' +
      (leg.spent ? '<span class="spenttag">SPENT</span>' : "") +
      '<div class="nm">Legend coperta</div><div class="meta">' +
      (leg.spent ? "spent" : "ready") + "</div></button>";
  }
  var inst = findField(p, leg.uid) || { uid: leg.uid, n: leg.n, spent: leg.spent, gear: leg.gear || [] };
  return tileHtml(p, inst);
}
function gigsHtml(p) {
  var pl = S.players[p];
  return pl.gigs.map(function (g) {
    return '<span class="sim-gig">' + g.value + "<small>d" + g.die + "</small></span>";
  }).join(" ") || '<span class="muted">nessun Gig</span>';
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
        pl.hand.map(function () { return '<span class="sim-back"></span>'; }).join("") + "</div>" : "") +
      '<div class="sim-legends">' +
        pl.legends.map(function (l) { return legendTileHtml(p, l); }).join("") + "</div>" +
      '<div class="sim-dice">' + fixerDiceHtml(p) + "</div>" +
    "</div>" +
    '<div class="sim-fieldzone" data-zone="field-' + p + '">' +
      '<div class="sim-gigbar"><span class="sim-gigcount">' + pl.gigs.length + "/7<small>Gig</small></span>" +
      '<div class="sim-row' + (VIS.current && VIS.current.zone === "gigs-" + p ? " vis-zone" : "") +
      '" data-zone="gigs-' + p + '">' + gigsHtml(p) + "</div></div>" +
      '<div class="sim-fieldrow">' +
      (pl.field.map(function (f) { return tileHtml(p, f); }).join("") ||
       '<span class="muted">nessuna Unit in campo</span>') + "</div>" +
    "</div>" +
    '<div class="sim-rail">' +
      '<div class="sim-stat' + (VIS.current && VIS.current.zone === "eddies-" + p ? " vis-zone" : "") +
      '" data-zone="eddies-' + p + '"><b>' + availableEddies(p) + " / " + eddiesMax + "</b>Eddies</div>" +
      '<div class="sim-stat" data-zone="deck-' + p + '"><b>' + pl.deck.length + "</b>Deck</div>" +
      '<button type="button" class="sim-stat" data-zone="trash-' + p +
      '" data-sim-act="trash" data-v="' + p + '" aria-label="Vedi Trash ' +
      (p === 0 ? "tuo" : "avversario") + ' (' + pl.trash.length + ' carte)"><b>' +
      pl.trash.length + "</b>Trash \u{1F441}</button>" +
      '<div class="sim-stat" data-zone="handcount-' + p + '"><b>' + pl.hand.length + "</b>Mano</div>" +
    "</div>";
  if (p === 0) {
    html += '<div class="sim-handwrap"><div class="sim-label">La tua mano — tocca una carta per azioni / zoom</div>' +
      '<div class="sim-fan" data-zone="hand-0">' + pl.hand.map(function (id) {
        return tileHtml(0, { uid: id, n: S.cards[id].n, gear: [] });
      }).join("") + "</div></div>";
  }
  return html + "</div>";
}
function trashHtml(p) {
  var pl = S.players[p];
  var title = p === 0 ? "Il tuo Trash" : "Trash avversario";
  var cards = pl.trash.slice().reverse().map(function (id) {
    return tileHtml(p, { uid: id, n: S.cards[id].n, gear: [] }, { big: true });
  }).join("");
  return '<div class="sim-modal" id="simTrash" role="dialog" aria-modal="true" aria-label="' + title + '">' +
    '<button type="button" class="sim-zoom-x" data-sim-act="trash-close" aria-label="Chiudi Trash">\u2715</button>' +
    '<div class="box"><h3>' + title + " \u00b7 " + pl.trash.length +
    (pl.trash.length === 1 ? " carta" : " carte") + "</h3>" +
    "<p>Solo consultazione: tocca una carta per ingrandirla. Tocca \u2715 o lo sfondo per chiudere.</p>" +
    (pl.trash.length ? '<div class="sim-trash-grid">' + cards + "</div>"
                     : "<p>Il Trash \u00e8 vuoto.</p>") +
    '<div class="sim-actions"><button class="btn primary" data-sim-act="trash-close">\u2715 Chiudi</button></div>' +
    "</div></div>";
}
function firstRollHtml(pend) {
  var r = S.firstRoll || { you: 0, bot: 0, winner: 0 };
  var die = function (who, val, label) {
    return '<div class="who-roll ' + who + '"><div class="die rolling' +
      ((who === "you" ? r.winner === 0 : r.winner === 1) ? " winner" : "") +
      '" data-roll-die="' + val + '">' + val + "</div><span>" + label + "</span></div>";
  };
  var inner = "<h3>Tiro iniziale \u00b7 d20</h3>" +
    "<p>Entrambi lanciate un d20: chi ottiene il valore pi\u00f9 alto sceglie chi inizia. " +
    "Chi inizia ha <b>2 Legends spent</b> nel primo turno, l'altro 0 spent.</p>" +
    '<div class="sim-firstroll">' + die("you", r.you, "Tu \u00b7 " + r.you) +
    die("bot", r.bot, "Bot \u00b7 " + r.bot) + "</div>";
  if (pend.type === "firstChoice") {
    inner += "<p><b>Hai vinto il tiro (" + r.you + " a " + r.bot + "): scegli chi inizia.</b></p>" +
      '<div class="sim-actions">' +
      '<button class="btn primary" data-sim-act="first-choice" data-v="0">Inizi tu (2 Legends spent)</button>' +
      '<button class="btn" data-sim-act="first-choice" data-v="1">Inizia il bot (sue 2 Legends spent)</button></div>';
  } else {
    var choice = S.botFirstChoice;
    inner += "<p><b>Il bot ha vinto il tiro (" + r.bot + " a " + r.you + ") e decide: " +
      (choice === 1 ? "inizia il bot (sue 2 Legends spent)." : "inizi tu (2 Legends spent).") + "</b></p>" +
      '<div class="sim-actions"><button class="btn primary" data-sim-act="first-bot-ok">Continua</button></div>';
  }
  return inner;
}
function pendingHtml() {
  var pend = S.pending;
  if (!pend) return "";
  var inner = "";
  if (pend.type === "firstChoice" || pend.type === "firstBotChoice") {
    inner = firstRollHtml(pend);
  } else if (pend.type === "mulligan") {
    inner = "<h3>Mano iniziale — guarda le tue 6 carte</h3><p>Tocca una carta per ingrandirla e leggere l'effetto. Poi decidi: tieni la mano o fai un mulligan (rimescola e pesca 6 nuove).</p>" +
      '<div class="sim-hand">' + S.players[0].hand.map(function (id) {
        return tileHtml(0, { uid: id, n: S.cards[id].n, gear: [] }, { big: true });
      }).join("") + "</div>" +
       '<p class="sim-label">Opening hand · setup</p>' +
      '<div class="sim-actions"><button class="btn primary" data-sim-act="keep">KEEP · Tieni</button>' +
      '<button class="btn" data-sim-act="mulligan">MULLIGAN</button></div>';
  } else if (pend.type === "gigChoice") {
    inner = "<h3>Scegli il Gig da guadagnare</h3><p>Il d20 viene sempre per ultimo.</p>" +
      '<div class="sim-actions">' + S.players[0].fixer.filter(function (d) {
        return d !== 20 || S.players[0].fixer.length === 1;
      }).map(function (d) {
        return '<button class="btn primary" data-sim-act="gig" data-die="' + d + '">d' + d + "</button>";
      }).join("") + "</div>";
  } else if (pend.type === "target") {
    inner = "<h3>Scegli un bersaglio</h3><p>" + escHtml(pend.step.label || "") + "</p>" +
      '<div class="sim-actions">' + pend.options.map(function (o, i) {
        return '<button class="btn" data-sim-act="target" data-i="' + i + '">' + escHtml(o.label) + "</button>";
      }).join("") + "</div>";
  } else if (pend.type === "choice") {
    inner = "<h3>" + escHtml(pend.step.label) + "</h3>" +
      '<div class="sim-actions">' + pend.step.options.map(function (o, i) {
        return '<button class="btn primary" data-sim-act="choice" data-i="' + i + '">' + escHtml(o.label) + "</button>";
      }).join("") + "</div>";
  } else if (pend.type === "pickCard") {
    inner = "<h3>" + escHtml(pend.label) + "</h3>" +
      '<div class="sim-actions">' + pend.options.map(function (o) {
        return '<button class="btn" data-sim-act="pick" data-uid="' + o.uid + '">' + escHtml(o.label) + "</button>";
      }).join("") +
      (pend.action === "playFromTrash" ? '<button class="btn" data-sim-act="pick-none">Nessuna</button>' : "") +
      "</div>";
  } else if (pend.type === "manual") {
    inner = "<h3>Effetto da risolvere a mano</h3><p><b>" + escHtml(pend.step.cardName) +
      "</b>: " + escHtml(pend.step.text) + "</p>" +
      "<p>Usa gli strumenti manuali qui sotto, poi conferma.</p>" + manualToolsHtml() +
      '<div class="sim-actions"><button class="btn primary" data-sim-act="manual-done">Effetto risolto</button></div>';
  } else if (pend.type === "reaction") {
    inner = reactionHtml();
  } else if (pend.type === "gigAdjust") {
    inner = "<h3>" + escHtml(pend.step.label) + "</h3><p>Scegli il Gig e la variazione.</p>" +
      S.players[0].gigs.map(function (g, i) {
        return '<div class="sim-actions"><span class="sim-gig">' + g.value + "<small>d" + g.die + "</small></span>" +
          [-pend.step.amount, -1, 0, 1, pend.step.amount].filter(function (v, j, a) {
            return a.indexOf(v) === j;
          }).map(function (v) {
            return '<button class="btn" data-sim-act="gigadj" data-i="' + i + '" data-v="' + v + '">' +
              (v > 0 ? "+" + v : v) + "</button>";
          }).join("") + "</div>";
      }).join("");
  } else if (pend.type === "setGigValue") {
    inner = "<h3>Imposta il valore di un Gig</h3><p>Scegli Gig e nuovo valore (max = faccia del dado).</p>" +
      S.players[0].gigs.map(function (g, i) {
        var vals = [];
        S.players.forEach(function (pl) { pl.gigs.forEach(function (h) { if (h.value <= g.die) vals.push(h.value); }); });
        vals = vals.filter(function (v, j, a) { return a.indexOf(v) === j; }).sort(function (a, b) { return a - b; });
        return '<div class="sim-actions"><span class="sim-gig">' + g.value + "<small>d" + g.die + "</small></span>" +
          vals.map(function (v) {
            return '<button class="btn" data-sim-act="setgig" data-i="' + i + '" data-v="' + v + '">→ ' + v + "</button>";
          }).join("") + "</div>";
      }).join("");
  } else if (pend.type === "swapGigs") {
    inner = "<h3>Scambia un Gig</h3><p>Scegli il tuo Gig da cedere e quello rivale da prendere.</p>" +
      '<div class="sim-label">Tuoi</div><div class="sim-actions">' +
      S.players[0].gigs.map(function (g, i) {
        return '<button class="btn" data-sim-act="swap-mine" data-i="' + i + '">d' + g.die + " = " + g.value + "</button>";
      }).join("") + '</div><div class="sim-label">Rivali</div><div class="sim-actions">' +
      S.players[1].gigs.map(function (g, i) {
        return '<button class="btn" data-sim-act="swap-theirs" data-i="' + i + '">d' + g.die + " = " + g.value + "</button>";
      }).join("") + "</div>";
  }
  return '<div class="sim-modal"><div class="box">' + inner + "</div></div>";
}
function reactionHtml() {
  var atk = S.attack;
  var attacker = findField(atk.p, atk.attackerUid);
  var pl = S.players[0];
  var html = "<h3>Il bot attacca!</h3><p>" + escHtml(cardOf(attacker).name) + " (" +
    powerOf(atk.p, attacker, { attacking: true }) + "⚔) attacca " +
    (atk.targetUid ? escHtml(cardOf(findField(0, atk.targetUid)).name) : "i tuoi Gig") +
    ". Puoi reagire:</p>";
  var blockers = pl.field.filter(function (f) { return !f.spent && hasKeyword(f, "Blocker"); });
  if (blockers.length) {
    html += '<div class="sim-label">Blocker</div><div class="sim-actions">' +
      blockers.map(function (f) {
        return '<button class="btn" data-sim-act="block" data-uid="' + f.uid + '">Blocca con ' +
          escHtml(cardOf(f).name) + " (" + powerOf(0, f) + "⚔)</button>";
      }).join("") + "</div>";
  }
  var quicks = pl.hand.filter(function (id) {
    var c = CARDS[S.cards[id].n];
    return (c.keywords || []).indexOf("Quick") >= 0 && availableEddies(0) >= playCost(0, c);
  });
  if (quicks.length) {
    html += '<div class="sim-label">Quick</div><div class="sim-actions">' +
      quicks.map(function (id) {
        var c = CARDS[S.cards[id].n];
        return '<button class="btn" data-sim-act="quick" data-uid="' + id + '">' +
          escHtml(c.name) + " (" + playCost(0, c) + " €$)</button>";
      }).join("") + "</div>";
  }
  var overwatch = pl.field.filter(function (f) {
    return !f.spent && (f.gear || []).some(function (g) { return S.cards[g].n === "MS01-093"; });
  });
  if (overwatch.length && availableEddies(0) >= 1 && pl.hand.length) {
    html += '<div class="sim-actions"><button class="btn" data-sim-act="overwatch" data-uid="' +
      overwatch[0].uid + '">Overwatch: spend, scarta 1, sconfiggi Unit spent rivale</button></div>';
  }
  if (!pl.calledThisTurn && pl.legends.some(function (l) { return !l.faceUp && !l.removed; }) &&
      availableEddies(0) >= 1) {
    html += '<div class="sim-actions"><button class="btn" data-sim-act="call-react">Chiama una Legend (1 €$)</button></div>';
  }
  html += '<div class="sim-actions"><button class="btn primary" data-sim-act="no-react">Nessuna reazione</button></div>';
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

function deckOptionsHtml(selected) {
  var html = "";
  var saved = (typeof DB !== "undefined" && DB.decks) || [];
  if (saved.length) {
    html += '<optgroup label="I tuoi mazzi salvati">' + saved.map(function (d, i) {
      return '<option value="saved:' + i + '">' + escHtml(d.name) + "</option>";
    }).join("") + "</optgroup>";
  }
  html += '<optgroup label="Preset top tier (liste ricostruite da statistiche meta)">' +
    META_ARCH.map(function (arch, i) {
      var spec = archetypeDeck(arch);
      return '<option value="arch:' + i + '">' + escHtml(spec.name) + " · " +
        arch.share.toString().replace(".", ",") + "% meta · WR " +
        arch.winRate.toString().replace(".", ",") + "% · " + arch.lists + " liste</option>";
    }).join("") + "</optgroup>";
  return html;
}
function resolveDeckChoice(value) {
  if (!value) return null;
  var parts = value.split(":");
  if (parts[0] === "saved") return savedDeckSpec(DB.decks[+parts[1]]);
  if (parts[0] === "arch") return archetypeDeck(META_ARCH[+parts[1]]);
  return null;
}
function setupHtml() {
  var saved = loadSim();
  return '<div class="panel"><h3>Simulatore offline contro IA</h3>' +
    "<p>Partita completa contro un bot euristico, <b>senza internet</b> dopo la prima apertura. " +
    "Regole core automatizzate (Gig, Eddies, Call, Go Solo, attacchi, Blocker, Quick, overtime) e " +
    "effetti automatizzati per le carte degli archetipi GGR/RRG e dei principali mazzi meta; " +
    "gli effetti rari non automatizzati vengono segnalati e risolti con gli strumenti manuali. " +
    "Le liste top tier sono <b>ricostruite dalle statistiche pubbliche</b> (core + carte più giocate), " +
    "non decklist ufficiali.</p>" +
    '<label>Il tuo mazzo</label><select id="simYouDeck">' + deckOptionsHtml() + "</select>" +
    '<label>Mazzo del bot (top tier)</label><select id="simBotDeck">' + deckOptionsHtml() + "</select>" +
    '<label>Chi inizia</label><select id="simFirst">' +
    '<option value="random" selected>Casuale (tiro d20, chi vince sceglie)</option><option value="0">Io</option><option value="1">Bot</option></select>' +
    '<details><summary>Oppure incolla una decklist</summary>' +
    '<textarea id="simImport" rows="8" placeholder="Legends&#10;1x Jackie Welles: Mama\'s Favorite (MS01-073)&#10;...&#10;&#10;Main (40)&#10;3x ..."></textarea>' +
    '<label><input type="checkbox" id="simImportUse"> Usa la decklist incollata come tuo mazzo</label></details>' +
    '<div class="sim-actions">' +
    '<button class="btn primary" data-sim-act="start">Inizia partita</button>' +
    (saved && !saved.over ? '<button class="btn" data-sim-act="resume">Riprendi partita salvata</button>' : "") +
     '<button class="btn" data-sim-act="prepare">Prepara per offline (verifica immagini incorporate)</button>' +
    '<button class="btn" data-sim-act="verify-offline">Verifica offline</button>' +
    "</div>" +
     '<div class="sim-progress" id="simPrepareBar" style="display:none"><i></i></div>' +
    '<div id="simPrepareStatus" class="small" role="status"></div>' +
    '<p class="small muted">Le immagini base di tutte le 153 carte sono incorporate nell’app (niente full/alt art): ' +
    "apri una volta con internet per aggiornare, tocca «Prepara per offline» per la conferma 153/153, " +
    "poi prova in modalità aereo. La partita in corso si salva sul dispositivo e si riprende dopo la chiusura.</p></div>";
}
function visBannerHtml() {
  var ev = VIS.current;
  var speed = visSpeedName();
  var controls = '<div class="sim-controls"><span class="lbl">Mosse avversario</span>' +
    ["lenta", "normale", "veloce"].map(function (v) {
      return '<button class="btn' + (speed === v ? " on" : "") +
        '" data-sim-act="vis-speed" data-v="' + v + '">' + v + "</button>";
    }).join("") +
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
function boardHtml() {
  var humanTurn = S.turn === 0 && !S.over && !S.pending;
  var html = '<div class="sim-stage">' + visBannerHtml() +
    '<div class="sim-board">' + sideHtml(1) + sideHtml(0) + "</div>";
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
  html += '<div class="sim-actionbar">' +
    '<span class="matchup"><b>' + escHtml(S.youDeckName) + "</b> vs <b>" +
    escHtml(S.botDeckName) + "</b>" +
    (S.over ? " · <b>Finita: " + (S.winner === 0 ? "hai vinto! 🏆" : "ha vinto il bot") + "</b>" : "") +
    "</span>" +
    (humanTurn ? '<button class="btn" data-sim-act="call">Chiama Legend (1 €$)</button>' +
      '<button class="btn primary" data-sim-act="end-turn">Fine turno ▸</button>' : "") +
    '<button class="btn" data-sim-act="drawer" data-v="tools" aria-label="Strumenti manuali" title="Strumenti manuali">⚙</button>' +
    '<button class="btn" data-sim-act="drawer" data-v="log" aria-label="Registro" title="Registro">☰</button>' +
    '<button class="btn" data-sim-act="jackie">Jackie: ' +
      (S.players[0].jackieProtect === false ? "OFF" : "ON") + "</button>" +
    '<button class="btn" data-sim-act="new">Nuova partita</button>' +
    "</div></div>";
  html += pendingHtml();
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
  el.innerHTML = img + '<div class="flyback"><span>CYBERPUNK</span></div>';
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
  var k = back ? 0.62 : 0.5;
  el.animate([
    { transform: "translate(0,0) scale(1)" },
    { transform: "translate(" + dx * k + "px," + dy * k + "px) scale(1.14) rotate(" +
        (dx >= 0 ? 4 : -4) + "deg)", offset: 0.45 },
    { transform: "translate(" + dx * k * 0.92 + "px," + dy * k * 0.92 + "px) scale(1.1)", offset: 0.6 },
    { transform: "translate(0,0) scale(1)" }
  ], { duration: Math.min(1000, Math.max(420, visDelay() * 0.75)),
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
function animateEvent(ev, before) {
  if (!ev || typeof document === "undefined" || visReducedMotion()) return;
  before = before || { uid: {}, zone: {}, spent: {} };
  var card = ev.uid && S.cards[ev.uid] ? CARDS[S.cards[ev.uid].n] : null;
  var img = card ? cardImgUrl(card) : null;
  var now = rectNowUid(ev.uid);
  var tgt = rectNowUid(ev.targetUid) || rectNowZone(ev.zone);
  var side = ev.human ? 0 : 1;
  var handBot = before.zone["hand-" + side] ||
    (rectNowZone("hand-" + side) || {}).rect;
  /* Legends/Eddies appena spent per pagare: rotazione visibile */
  document.querySelectorAll("[data-sim-legend].spent,[data-sim-card].spent").forEach(function (el) {
    var id = el.dataset.simLegend || el.dataset.simCard;
    if (id && !before.spent[id] && before.uid[id]) {
      el.animate([{ transform: "rotate(0deg) scale(1)" },
                  { transform: "rotate(90deg) scale(.82)", offset: 0.7 },
                  { transform: "rotate(90deg) scale(.74)" }],
                 { duration: 520, easing: "ease-out" });
    }
  });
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
    case "attack": case "attack-you":
      if (now && tgt) lungeEl(now.el, tgt.rect, false);
      if (tgt && tgt.el && tgt.el.classList.contains("sim-card")) {
        var tEl = tgt.el;
        setTimeout(function () {
          tEl.animate([{ transform: "translateX(0)" }, { transform: "translateX(-7px)", offset: 0.3 },
                       { transform: "translateX(6px)", offset: 0.6 }, { transform: "translateX(0)" }],
                      { duration: 380, easing: "ease-in-out" });
        }, Math.min(520, visDelay() * 0.42));
      }
      break;
    case "block":
      if (now && tgt) lungeEl(now.el, tgt.rect, true);
      break;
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
function updateSimViewport() {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  var vv = window.visualViewport;
  var h = Math.round((vv && vv.height) || window.innerHeight || 0);
  var w = Math.round((vv && vv.width) || window.innerWidth || 0);
  if (h > 0) document.documentElement.style.setProperty("--sim-vh", h + "px");
  if (w > 0) document.documentElement.style.setProperty("--sim-vw", w + "px");
}
function renderSim() {
  if (typeof document === "undefined") return;
  var el = document.getElementById("simRoot");
  if (!el) return;
  updateSimViewport();
  document.documentElement.classList.toggle("sim-playing", !!S);
  if (document.body) document.body.classList.toggle("sim-playing", !!S);
  if (S && typeof window !== "undefined" && window.scrollY) window.scrollTo(0, 0);
  el.innerHTML = S ? boardHtml() : setupHtml();
  if (S && S.pending && (S.pending.type === "firstChoice" ||
      S.pending.type === "firstBotChoice") && !visReducedMotion()) {
    el.querySelectorAll("[data-roll-die]").forEach(function (dieEl) {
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
  if (S.attack && S.attack.waitingEffect && !S.pending) {
    S.attack.waitingEffect = false;
    reactionWindow();
    renderSim();
    return;
  }
  if (!S.pending) {
    processQueue();
    if (S.turn === 1 && !S.pending && !S.over) scheduleBot();
  }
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
        var canHit = f.spent || inst.attackReady ||
          (inst.n === "MS01-021" && streetCred(0) > streetCred(1) && hasKeyword(f, "Blocker"));
        if (canHit) actions.push({ label: "Attacca " + cardOf(f).name + " (" + powerOf(1, f) + "⚔)",
                                    act: "attack-unit", target: f.uid });
      });
    }
    if ((inst && !inst.spent) || (leg && leg.faceUp && !leg.spent && !leg.inField)) {
      if (triggerSegment(card, "Spend")) actions.push({ label: "Attiva abilità {Spend}", act: "spend-ability" });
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
    (card.cost != null ? " · costo " + card.cost + " €$" : "") +
    (card.power != null ? " · potenza " + card.power : "") +
    (card.ram != null ? " · RAM " + card.ram : "") + "</p>" +
    (card.effect ? "<p style='white-space:pre-wrap'>" + escHtml(card.effect) + "</p>" : "") +
    '<div class="sim-actions">' + actions.map(function (a, i) {
      return '<button class="btn primary" data-sim-act="card-action" data-i="' + i + '">' +
        escHtml(a.label) + "</button>";
    }).join("") +
    '<button class="btn" data-sim-act="close-menu">Chiudi</button></div>';
  uiSel = uidCard;
  S.menuActions = actions;
  S.menuUid = uidCard;
  var el = document.getElementById("simRoot");
  renderSim();
  el.insertAdjacentHTML("beforeend",
    '<div class="sim-modal" id="simMenu"><div class="box">' +
    '<button type="button" class="sim-zoom-x" data-sim-act="close-menu" aria-label="Chiudi">✕</button>' +
    html + "</div></div>");
}
function handleSimClick(ev) {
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
        VIS.current = mine[i];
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
  if (cardEl && S) {
    var uidCard = cardEl.dataset.simCard || cardEl.dataset.simLegend;
    var known = S.cards[uidCard] && CARDS[S.cards[uidCard].n];
    if (!known) return;
    if (S.pending || cardEl.dataset.simSide !== "0" ||
        (ev.target.closest && ev.target.closest("#simTrash"))) {
      var root = document.getElementById("simRoot");
      var old = document.getElementById("simZoom"); if (old) old.remove();
      root.insertAdjacentHTML("beforeend", zoomCardHtml(uidCard));
    } else cardActionMenu(0, uidCard);
  }
}
function handleAction(act, el) {
  var err = null;
  if (act === "start") {
    var you = document.getElementById("simImportUse").checked
      ? parseDecklist(document.getElementById("simImport").value)
      : resolveDeckChoice(document.getElementById("simYouDeck").value);
    var bot = resolveDeckChoice(document.getElementById("simBotDeck").value);
    if (!you || you.legends.length !== 3 || you.main.reduce(function (s, e) { return s + e.qty; }, 0) < 30) {
      alert("Mazzo non valido: servono 3 Legends e almeno 30 carte main (40-50 per le partite ufficiali).");
      return;
    }
    if (!bot) { alert("Scegli il mazzo del bot."); return; }
    var firstVal = document.getElementById("simFirst").value;
    newGame(you, bot, firstVal === "random" ? {} : { first: +firstVal });
    renderSim();
    return;
  }
  if (act === "resume") { S = loadSim(); renderSim(); afterPending(); return; }
  if (act === "new") { S = null; uiSel = null; uiDrawer = null; renderSim(); return; }
  if (act === "prepare") { prepareOffline(); return; }
  if (act === "vis-speed") {
    try { localStorage.setItem("cyberpunk-tcg-sim-speed", el.dataset.v); } catch (e) {}
    renderSim(); return;
  }
  if (act === "vis-pause") { botPlaybackPause(); return; }
  if (act === "vis-step") { botPlaybackStep(); return; }
  if (act === "vis-skip") { botPlaybackSkip(); return; }
  if (act === "verify-offline") { verifyOffline(); return; }
  if (act === "close-zoom") { closeZoom(); return; }
  if (act === "drawer") { uiDrawer = el.dataset.v || null; renderSim(); return; }
  if (!S) return;
  if (act === "trash") { uiDrawer = "trash" + el.dataset.v; renderSim(); return; }
  if (act === "trash-close") { uiDrawer = null; renderSim(); return; }
  if (act === "first-choice") { chooseFirstPlayer(+el.dataset.v); renderSim(); return; }
  if (act === "first-bot-ok") { chooseFirstPlayer(S.botFirstChoice); renderSim(); return; }
  if (act === "keep" || act === "mulligan") {
    if (act === "mulligan") doMulligan(0);
    if (botMulligan(1)) doMulligan(1);
    S.pending = null;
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
    S.pending = null;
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
      } else if (pend3.action === "playFreeUnit") {
        playFreeUnit(0, id);
      } else if (pend3.action === "overwatchDiscard") {
        var discardedCost = CARDS[S.cards[id].n].cost || 0;
        S.players[0].hand = S.players[0].hand.filter(function (x) { return x !== id; });
        S.players[0].trash.push(id);
        payCost(0, 1);
        var host = findField(0, pend3.hostUid);
        if (host) { host.spent = true; onUnitSpent(0, host); }
        log("Overwatch: scarti " + CARDS[S.cards[id].n].name + ".");
        S.queue.unshift({ kind: "target", p: 0,
          filter: { side: "rival", zone: "field", spentOnly: true, maxCost: discardedCost },
          action: "defeat", label: "Overwatch: sconfiggi Unit spent rivale costo ≤" + discardedCost });
      } else if (pend3.action === "discard") {
        S.players[0].hand = S.players[0].hand.filter(function (x) { return x !== id; });
        S.players[0].trash.push(id);
        log("Scarti " + CARDS[S.cards[id].n].name + ".");
      }
    }
    afterPending();
    return;
  }
  if (act === "manual-done") { S.pending = null; afterPending(); return; }
  if (act === "gigadj") {
    var step = S.pending.step;
    S.pending = null;
    adjustGig(0, +el.dataset.i, +el.dataset.v, 0);
    if (step && step.label && /Trust No One/.test(step.label)) { /* draw gestito in coda */ }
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
  if (act === "block") {
    var blocker = findField(0, el.dataset.uid);
    blocker.spent = true;
    S.attack.blockedBy = blocker.uid;
    log("Blocchi con " + cardOf(blocker).name + ".");
    emitVis("block", "Blocchi l'attacco con " + cardOf(blocker).name +
      " (" + powerOf(0, blocker) + "⚔).", blocker.uid, S.attack.attackerUid, null, true);
    if (blocker.n === "MS01-013" && S.players[0].gigs.length) {
      S.pending = { type: "gigAdjust", p: 0,
        step: { label: "La Llorona: aumenta un Gig fino a 3", amount: 3, mode: "increase" } };
      S.attack.waitingEffect = true;
      renderSim();
      return;
    }
    onUnitSpent(0, blocker);
    S.pending = null;
    resolveAttack();
    return;
  }
  if (act === "quick") {
    err = playCard(0, el.dataset.uid);
    if (err) { alert(err); return; }
    if (!S.pending) renderSim(); // resta nella finestra di reazione
    else { S.attack.waitingEffect = true; renderSim(); }
    return;
  }
  if (act === "overwatch") {
    var host = findField(0, el.dataset.uid);
    var discardable = S.players[0].hand.slice();
    if (!host || !discardable.length) return;
    S.pending = { type: "pickCard", p: 0, label: "Overwatch: scarta 1 carta",
      options: discardable.map(function (id) {
        return { uid: id, label: CARDS[S.cards[id].n].name + " (costo " + (CARDS[S.cards[id].n].cost || 0) + ")" };
      }), action: "overwatchDiscard", hostUid: host.uid };
    S.attack.waitingEffect = true;
    renderSim();
    return;
  }
  if (act === "call-react") {
    err = callLegend(0, false);
    if (err) alert(err);
    if (!S.pending) { S.pending = { type: "reaction", p: 0 }; renderSim(); }
    else { S.attack.waitingEffect = true; renderSim(); }
    return;
  }
  if (act === "no-react") {
    S.pending = null;
    resolveAttack();
    return;
  }
  if (act === "end-turn") { endTurn(0); return; }
  if (act === "call") { err = callLegend(0, false); if (err) alert(err); return; }
  if (act === "jackie") {
    S.players[0].jackieProtect = S.players[0].jackieProtect === false ? true : false;
    saveSim(); renderSim(); return;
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
    else if (action.act === "go-solo") err = goSolo(0, uidCard);
    if (err) alert(err);
    renderSim();
    return;
  }
  if (act.indexOf("tool-") === 0) { manualTool(act); return; }
}
function manualTool(act) {
  var wasManual = S.pending && S.pending.type === "manual";
  var manualStep = wasManual ? S.pending.step : null;
  function reopen() {
    if (wasManual) S.pending = { type: "manual", p: 0, step: manualStep };
  }
  if (act === "tool-draw") { drawCards(0, 1); log("Strumento manuale: pesci 1."); reopen(); renderSim(); return; }
  if (act === "tool-steal") { stealGigs(0, 1, null); reopen(); renderSim(); return; }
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
var SIM_CACHE = "cyberpunk-tcg-v10";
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
function initSim() {
  if (typeof document === "undefined") return;
  var style = document.createElement("style");
  style.textContent = SIM_CSS;
  document.head.appendChild(style);
  var catalog = (typeof activeCatalog === "function") ? activeCatalog() : BAKED_CATALOG;
  catalog.cards.forEach(function (c) { CARDS[c.n] = c; });
  var root = document.getElementById("simRoot");
  if (root) root.addEventListener("click", handleSimClick);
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
    getVis: function () { return VIS; }, visBannerHtml: visBannerHtml,
    playCard: playCard, sellCard: sellCard, callLegend: callLegend,
    goSolo: goSolo, spendAbility: spendAbility, declareAttack: declareAttack,
    gainGig: gainGig, chooseFirstPlayer: chooseFirstPlayer,
    applyFirstPlayer: applyFirstPlayer, botChooseFirst: botChooseFirst,
    trashHtml: trashHtml, firstRollHtml: firstRollHtml,
    setDrawer: function (d) { uiDrawer = d; },
    archetypeDeck: archetypeDeck, parseDecklist: parseDecklist,
    getState: function () { return S; },
    setState: function (s) { S = s; },
    parseEffectText: parseEffectText, programText: programText,
    triggerSegment: triggerSegment, SPECIFIC: SPECIFIC,
    powerOf: powerOf, streetCred: streetCred, tileHtml: tileHtml, cardTextHtml: cardTextHtml, pendingHtml: pendingHtml, boardHtml: boardHtml, sideHtml: sideHtml, zoomCardHtml: zoomCardHtml, SIM_CSS: SIM_CSS, availableEddies: availableEddies, SIM_CACHE: SIM_CACHE, cardImgUrl: cardImgUrl, embeddedImageStatus: embeddedImageStatus
  };
}
})();
